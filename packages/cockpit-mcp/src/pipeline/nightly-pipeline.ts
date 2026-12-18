// Nightly batch pipeline orchestrator.
//
// 番頭は freee に直接つながない。エージェントが freee 公式 MCP
// (https://mcp.freee.co.jp/mcp) で各顧問先の取引を取り、その一覧を
// ここへ渡す。パイプラインは渡された取引を仕分けるだけで、外部への
// 通信も freee への書き込みもしない。
//
//   エージェント: 公式 MCP で事業所一覧 → 事業所ごとに取引と取引先を取得
//   番頭:        exclusion → memory recall → classify → confidence route → 集計
//
// Key design decisions:
//
//   1. One company failure doesn't kill the run. Error is captured in
//      CompanyBatchResult, pipeline continues.
//
//   2. Memo extraction fallback chain — freee /deals list API quirk:
//      memo || description || details[0].description || ref_number || ''
//
//   3. Partner detection — when known_partners is passed, a deal whose
//      partner_name is not in the list → human_review. When it is omitted
//      the check is skipped and reported as partner_check: 'skipped'.
//
//   4. Read-only — the result says what WOULD be registered. Writing back
//      to freee is the agent's job (via the official MCP), after review.

import { DealInput, NightlyCompanyInput, extractDealMemo } from '../freee/types.js';
import { TwoStageClassifier } from '../classifier/two-stage-classifier.js';
import { TwoStageResult } from '../classifier/two-stage-classifier.js';
import { ExclusionChecker } from '../exclusion/exclusion-checker.js';
import { Transaction } from '../classifier/types.js';
import { ConfidenceRouter, RoutingContext } from './confidence-router.js';
import { CockpitMemory } from '../memory/cockpit-memory.js';
import {
  NightlyRunResult,
  CompanyBatchResult,
  ProcessedTransaction,
} from './types.js';

// ============================================================
// Configuration
// ============================================================

export interface NightlyPipelineConfig {
  /** Override: only process these company IDs out of the ones passed in */
  company_ids?: number[];
}

// ============================================================
// Pipeline
// ============================================================

export class NightlyPipeline {
  private classifier: TwoStageClassifier;
  private exclusion: ExclusionChecker;
  private router: ConfidenceRouter;
  private memory: CockpitMemory | null;
  private config: NightlyPipelineConfig;

  constructor(
    classifier: TwoStageClassifier,
    exclusion: ExclusionChecker,
    config: Partial<NightlyPipelineConfig> = {},
    memory?: CockpitMemory,
  ) {
    this.classifier = classifier;
    this.exclusion = exclusion;
    this.router = new ConfidenceRouter();
    this.memory = memory || null;
    this.config = { ...config };
  }

  /**
   * Run the nightly batch over deals the agent already fetched.
   *
   * Pipeline:
   *   1. Take the companies passed in (optionally narrowed by company_ids)
   *   2. For each company, for each deal: exclusion → memory → classify → route
   *   3. Aggregate all company results
   *   4. Generate Batch summary (Slack-ready format)
   */
  async run(input: NightlyCompanyInput[]): Promise<NightlyRunResult> {
    const startedAt = new Date().toISOString();

    // ── Step 1: Determine target companies ──────────────────────

    const only = this.config.company_ids && this.config.company_ids.length > 0
      ? new Set(this.config.company_ids)
      : null;
    const companies = only ? input.filter(c => only.has(c.company_id)) : input;

    // ── Step 2: Process companies ───────────────────────────────

    const companyResults: CompanyBatchResult[] = [];

    for (const company of companies) {
      try {
        companyResults.push(await this.processCompany(company));
      } catch (err: any) {
        // Entire company processing failed — capture error, continue
        companyResults.push({
          company_id: company.company_id,
          company_name: company.company_name || `Company ${company.company_id}`,
          total_deals: 0,
          processing_time_ms: 0,
          ok: false,
          error: err?.message || String(err),
          partner_check: 'skipped',
          summary: emptySummary(),
          confidence_breakdown: { high: 0, medium: 0, low: 0, none: 0 },
          review_queue: [],
          sample: [],
        });
      }
    }

    // ── Step 3: Aggregate ──────────────────────────────────────

    const aggregate = aggregateResults(companyResults);
    const totalDeals = companyResults.reduce((sum, c) => sum + c.total_deals, 0);
    const finishedAt = new Date().toISOString();

    // ── Step 4: Build Slack-ready summary ──────────────────────

    const memoryStats = this.memory?.getStats() || null;
    const slackSummary = buildSlackSummary(
      companyResults, aggregate, startedAt, finishedAt, memoryStats
    );

    // ── Assemble final result ──────────────────────────────────

    const s1 = this.classifier.getStage1();
    const s2 = this.classifier.getStage2();

    return {
      ok: companyResults.some(c => c.ok), // OK if at least one company succeeded
      dry_run: true,
      started_at: startedAt,
      finished_at: finishedAt,
      total_companies: companies.length,
      total_deals: totalDeals,
      aggregate,
      companies: companyResults,
      classifier: {
        stage1_version: s1.getVersion(),
        stage1_keywords: s1.getKeywordsCount(),
        stage1_categories: s1.getCategoriesCount(),
        stage2_enabled: this.classifier.hasStage2(),
        stage2_model: s2?.getModel() || null,
      },
      exclusion_version: this.exclusion.getVersion(),
      slack_summary: slackSummary,
      note: '番頭は freee に書き込みません。auto_register は「登録してよい」という判定です。登録は確認のうえ freee 公式 MCP で行ってください。',
    };
  }

  // ============================================================
  // Per-company processing
  // ============================================================

  private async processCompany(company: NightlyCompanyInput): Promise<CompanyBatchResult> {
    const t0 = Date.now();
    const companyId = company.company_id;

    if (!Number.isFinite(companyId)) {
      throw new Error('company_id is required for each company');
    }
    if (!Array.isArray(company.deals)) {
      throw new Error(`company ${companyId}: deals must be an array`);
    }
    const deals = company.deals;

    // 取引先マスタが渡されたときだけ、新規取引先の判定をする
    const knownPartners: Set<string> | null = Array.isArray(company.known_partners)
      ? new Set(company.known_partners)
      : null;

    // Process each deal through the pipeline
    const processed: ProcessedTransaction[] = [];
    const summary = emptySummary();
    const confidence = { high: 0, medium: 0, low: 0, none: 0 };

    for (let i = 0; i < deals.length; i++) {
      const deal = deals[i];
      try {
        const pt = await this.processDeal(deal, i, companyId, knownPartners);
        processed.push(pt);

        // Update summary counters
        if (pt.excluded) {
          summary.excluded++;
        } else if (!pt.classified) {
          summary.unclassified++;
        } else {
          if (pt.stage === 1) summary.classified_stage1++;
          else if (pt.stage === 2) summary.classified_stage2++;
        }

        // Confidence counter (including excluded = 'none')
        const conf = pt.confidence || 'none';
        if (conf in confidence) confidence[conf as keyof typeof confidence]++;

        // Routing action counter
        switch (pt.routing.action) {
          case 'auto_register':
            summary.auto_registered++;
            break;
          case 'auto_register_with_log':
            summary.auto_registered_with_log++;
            break;
          case 'human_review':
            summary.human_review++;
            break;
        }
      } catch (err: any) {
        summary.errors++;
        processed.push(
          makeErrorTransaction(deal, i, companyId, err?.message || String(err))
        );
      }
    }

    // Build review queue: all items that need human attention
    const reviewQueue = processed.filter(
      p => p.routing.action === 'human_review'
        || p.routing.action === 'auto_register_with_log'
    );

    // Sample: first 5 transactions for summary display
    const sample = processed.slice(0, 5);

    // Save memory after processing each company (batch-level persistence)
    if (this.memory) {
      this.memory.save();
    }

    return {
      company_id: companyId,
      company_name: company.company_name || `Company ${companyId}`,
      total_deals: deals.length,
      processing_time_ms: Date.now() - t0,
      ok: summary.errors === 0,
      partner_check: knownPartners ? 'checked' : 'skipped',
      summary,
      confidence_breakdown: confidence,
      review_queue: reviewQueue,
      sample,
    };
  }

  // ============================================================
  // Per-deal processing
  // ============================================================

  private async processDeal(
    raw: DealInput,
    index: number,
    companyId: number,
    knownPartners: Set<string> | null,
  ): Promise<ProcessedTransaction> {
    if (!raw || typeof raw !== 'object') {
      throw new Error('deal must be an object');
    }
    if (typeof raw.amount !== 'number' || !Number.isFinite(raw.amount)) {
      throw new Error('deal.amount must be a number');
    }
    if (typeof raw.issue_date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.issue_date)) {
      throw new Error('deal.issue_date must be YYYY-MM-DD');
    }

    // Extract memo (freee API quirk: details[0].description is the real memo)
    const memo = extractDealMemo(raw);
    const deal = {
      id: raw.id ?? index,
      amount: raw.amount,
      issue_date: raw.issue_date,
      partner_name: raw.partner_name || undefined,
    };

    const tx: Transaction = {
      amount: deal.amount,
      memo,
      date: deal.issue_date,
      partner_name: deal.partner_name,
      company_id: companyId,
    };

    // 取引先マスタが渡されていて、そこに無い取引先だけを新規として扱う
    const isNewPartner = Boolean(
      knownPartners
      && deal.partner_name && deal.partner_name.trim() !== ''
      && !knownPartners.has(deal.partner_name)
    );

    // ── Stage 0: Exclusion check ──

    const exc = this.exclusion.check(tx);

    if (exc.excluded) {
      const routing = this.router.route(exc, null, {
        amount: deal.amount,
        partner_name: deal.partner_name,
        is_new_partner: false,
        date: deal.issue_date,
      });
      return {
        deal_id: deal.id,
        company_id: companyId,
        issue_date: deal.issue_date,
        amount: deal.amount,
        memo,
        partner_name: deal.partner_name,
        excluded: true,
        exclusion_rule: exc.rule_id,
        exclusion_reason: exc.reason,
        classified: false,
        confidence: 'none',
        routing,
      };
    }

    // ── Memory recall: check past patterns before classification ──
    //
    // Rule: "過去パターン一致 → AI 処理 OK"
    // If memory finds a correction or pattern, skip classification entirely.

    if (this.memory) {
      const recall = this.memory.recallPattern(tx);

      if (recall.found && recall.source === 'correction' && recall.correction) {
        // Correction hit — use corrected category, always high confidence
        const routing = this.router.route(
          { excluded: false },
          {
            classified: true,
            category_id: recall.correction.to_category_id,
            category_name_ja: recall.correction.to_category_name_ja,
            freee_account_code: recall.correction.to_freee_account_code,
            tax_code: recall.correction.to_tax_code,
            confidence: 'high',
            match_reason: recall.reason,
            classifier_version: 'memory-correction',
          },
          { amount: deal.amount, partner_name: deal.partner_name, is_new_partner: isNewPartner, date: deal.issue_date },
        );

        return {
          deal_id: deal.id,
          company_id: companyId,
          issue_date: deal.issue_date,
          amount: deal.amount,
          memo,
          partner_name: deal.partner_name,
          excluded: false,
          classified: true,
          category_id: recall.correction.to_category_id,
          category_name_ja: recall.correction.to_category_name_ja,
          confidence: 'high',
          memory_source: 'correction',
          memory_pattern_key: recall.correction.partner_key,
          routing,
        };
      }

      if (recall.found && recall.source === 'pattern' && recall.pattern) {
        // Pattern hit — use remembered classification
        const routing = this.router.route(
          { excluded: false },
          {
            classified: true,
            category_id: recall.pattern.category_id,
            category_name_ja: recall.pattern.category_name_ja,
            freee_account_code: recall.pattern.freee_account_code,
            tax_code: recall.pattern.tax_code,
            confidence: recall.confidence,
            match_reason: recall.reason,
            classifier_version: 'memory-pattern',
          },
          { amount: deal.amount, partner_name: deal.partner_name, is_new_partner: isNewPartner, date: deal.issue_date },
        );

        // Update pattern match count
        recall.pattern.match_count++;
        recall.pattern.last_seen = new Date().toISOString().slice(0, 10);

        return {
          deal_id: deal.id,
          company_id: companyId,
          issue_date: deal.issue_date,
          amount: deal.amount,
          memo,
          partner_name: deal.partner_name,
          excluded: false,
          classified: true,
          category_id: recall.pattern.category_id,
          category_name_ja: recall.pattern.category_name_ja,
          confidence: recall.confidence,
          memory_source: 'pattern',
          memory_pattern_key: recall.pattern.partner_key,
          memory_match_count: recall.pattern.match_count,
          routing,
        };
      }
    }

    // ── Stage 1 + 2: Two-stage classification (memory miss) ──

    const cls: TwoStageResult = await this.classifier.classify(tx);

    // ── Confidence routing ──

    const routingContext: RoutingContext = {
      amount: deal.amount,
      partner_name: deal.partner_name,
      is_new_partner: isNewPartner,
      date: deal.issue_date,
    };

    const routing = this.router.route({ excluded: false }, cls, routingContext);

    // ── Remember classification for future recall ──
    //
    // Only remember successful classifications (auto_register / auto_register_with_log).
    // Don't remember human_review items — those need human judgment first.

    if (this.memory && cls.classified && (routing.action === 'auto_register' || routing.action === 'auto_register_with_log')) {
      this.memory.rememberClassification(
        tx,
        cls.category_id!,
        cls.category_name_ja!,
        cls.confidence,
        cls.stage === 1 ? 'keyword' : 'claude',
        cls.freee_account_code,
        typeof cls.tax_code === 'number' ? cls.tax_code : undefined,
      );
    }

    return {
      deal_id: deal.id,
      company_id: companyId,
      issue_date: deal.issue_date,
      amount: deal.amount,
      memo,
      partner_name: deal.partner_name,
      excluded: false,
      classified: cls.classified,
      stage: cls.stage === 'unclassified' ? undefined : cls.stage as 1 | 2,
      category_id: cls.category_id,
      category_name_ja: cls.category_name_ja,
      confidence: cls.confidence,
      matched_keyword: cls.matched_keyword,
      routing,
    };
  }
}

// ============================================================
// Pure helper functions (no state)
// ============================================================

function emptySummary() {
  return {
    auto_registered: 0,
    auto_registered_with_log: 0,
    human_review: 0,
    excluded: 0,
    classified_stage1: 0,
    classified_stage2: 0,
    unclassified: 0,
    errors: 0,
  };
}

function aggregateResults(companies: CompanyBatchResult[]) {
  const agg = emptySummary();
  for (const c of companies) {
    agg.auto_registered += c.summary.auto_registered;
    agg.auto_registered_with_log += c.summary.auto_registered_with_log;
    agg.human_review += c.summary.human_review;
    agg.excluded += c.summary.excluded;
    agg.classified_stage1 += c.summary.classified_stage1;
    agg.classified_stage2 += c.summary.classified_stage2;
    agg.unclassified += c.summary.unclassified;
    agg.errors += c.summary.errors;
  }
  return agg;
}

/**
 * Build Batch summary (Slack-ready format).
 *
 * Target format (practitioner-proven Slack notification):
 *   Cockpit nightly run 完了 (21:50 JST):
 *   - 全 60 社 / 計 750 件 処理
 *   - 自動 register: 712 件 (high/medium confidence)
 *   - 確認待ち: 38 件
 *   - エラー: 0 件
 *   - 処理時間: 50 分
 */
function buildSlackSummary(
  companies: CompanyBatchResult[],
  aggregate: ReturnType<typeof emptySummary>,
  startedAt: string,
  finishedAt: string,
  memoryStats?: { pattern_hits: number; correction_hits: number; cache_misses: number } | null,
): string {
  const totalDeals = companies.reduce((s, c) => s + c.total_deals, 0);
  const autoTotal = aggregate.auto_registered + aggregate.auto_registered_with_log;
  const elapsedMs = new Date(finishedAt).getTime() - new Date(startedAt).getTime();
  const elapsedSec = (elapsedMs / 1000).toFixed(1);
  const elapsedMin = (elapsedMs / 60000).toFixed(1);
  const elapsedDisplay = elapsedMs >= 60000 ? `${elapsedMin} 分` : `${elapsedSec} 秒`;

  // JST timestamp for display
  const finishedJST = new Date(new Date(finishedAt).getTime() + 9 * 3600 * 1000)
    .toISOString().slice(11, 16);

  const lines = [
    `Cockpit nightly run 完了 (${finishedJST} JST):`,
    `- 全 ${companies.length} 社 / 計 ${totalDeals} 件 処理`,
    `- 自動 register: ${autoTotal} 件 (high: ${aggregate.auto_registered}, medium+log: ${aggregate.auto_registered_with_log})`,
    `- 確認待ち: ${aggregate.human_review} 件 (low + exclusion + 高額 + 新規取引先)`,
    `- 除外: ${aggregate.excluded} 件 (Stage 0 exclusion)`,
    `- 分類: Stage 1 = ${aggregate.classified_stage1} 件, Stage 2 = ${aggregate.classified_stage2} 件, 未分類 = ${aggregate.unclassified} 件`,
    `- エラー: ${aggregate.errors} 件`,
    `- 処理時間: ${elapsedDisplay}`,
  ];

  // Memory stats (if available)
  if (memoryStats) {
    const memTotal = memoryStats.pattern_hits + memoryStats.correction_hits + memoryStats.cache_misses;
    if (memTotal > 0) {
      lines.push(`- Memory: pattern hit ${memoryStats.pattern_hits} / correction hit ${memoryStats.correction_hits} / miss ${memoryStats.cache_misses}`);
    }
  }

  lines.push('- freee への書き込みは行っていません（登録は確認のうえ freee 公式 MCP で）');

  const skipped = companies.filter(c => c.ok && c.partner_check === 'skipped').length;
  if (skipped > 0) {
    lines.push(`- 新規取引先の判定: ${skipped} 社は取引先マスタ未指定のため未実施`);
  }

  // Report failed companies
  const failed = companies.filter(c => !c.ok);
  if (failed.length > 0) {
    lines.push(
      `- 失敗: ${failed.map(c => `${c.company_name} (${c.error?.slice(0, 60) || 'unknown'})`).join(', ')}`
    );
  }

  return lines.join('\n');
}

function makeErrorTransaction(
  deal: DealInput,
  index: number,
  companyId: number,
  error: string,
): ProcessedTransaction {
  const d: Partial<DealInput> = deal && typeof deal === 'object' ? deal : {};
  return {
    deal_id: d.id ?? index,
    company_id: companyId,
    issue_date: typeof d.issue_date === 'string' ? d.issue_date : '',
    amount: typeof d.amount === 'number' ? d.amount : 0,
    memo: extractDealMemo(d as DealInput),
    partner_name: d.partner_name || undefined,
    excluded: false,
    classified: false,
    confidence: 'none',
    routing: {
      action: 'human_review',
      reasons: [`Pipeline error: ${error}`],
      flags: [],
    },
  };
}
