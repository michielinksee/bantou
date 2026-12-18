#!/usr/bin/env node
// @kansei-link/bantou — Pre-built accounting automation MCP server for Japanese tax firms.
//
// 番頭は freee に直接つながない（0.3.0〜）。freee の読み書きは freee 公式 MCP
// (https://mcp.freee.co.jp/mcp) に任せ、エージェントが取ってきた取引を
// 下の道具に渡す。番頭側でトークンは持たない。
//
// Tools:
//   - classify_transaction:    Stage 1 keyword + Stage 2 Claude API fallback
//   - check_exclusion:         Stage 0 = 7-rule exclusion filter
//   - import_csv:              Multi-platform CSV import (弥生/freee/MF/汎用) + classification pipeline
//   - generate_monthly_report: Monthly review report generation
//   - correct_classification:  税理士修正フィードバック (Memory caveat layer — 永続記憶)
//   - recall_memory:           過去パターン・修正履歴検索
//   - check_duplicate:         渡された既存取引との二重登録チェック
//   - nightly_run:             渡された取引の一括仕分け (Memory-enabled)

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { KeywordClassifier } from './classifier/keyword-classifier.js';
import { ClaudeClassifier } from './classifier/claude-classifier.js';
import { TwoStageClassifier } from './classifier/two-stage-classifier.js';
import { ExclusionChecker } from './exclusion/exclusion-checker.js';
import { NightlyPipeline } from './pipeline/nightly-pipeline.js';
import { ConfidenceRouter } from './pipeline/confidence-router.js';
import { findDuplicates, duplicateSearchWindow } from './pipeline/duplicate-check.js';
import { DealInput, NightlyCompanyInput } from './freee/types.js';
import { Transaction } from './classifier/types.js';
import { importCsv } from './adapters/index.js';
import { CsvSource, ColumnMapping } from './adapters/types.js';
import { generateMonthlyReport } from './reports/monthly-report.js';
import {
  CockpitMemory,
  DEFAULT_STORE_PATH,
  resolveMemoryStorePath,
} from './memory/cockpit-memory.js';
import { TaxRuleEngine } from './tax-rules/tax-rule-engine.js';

const SERVER_VERSION = '0.3.0';

// Lazy-init: load Stage 1 + Stage 2 at startup. Stage 2 optional (= requires ANTHROPIC_API_KEY).
const keywordClassifier = new KeywordClassifier();
const claudeApiKey = process.env.ANTHROPIC_API_KEY || '';
const claudeClassifier = claudeApiKey
  ? new ClaudeClassifier(claudeApiKey, keywordClassifier.getCategoriesMeta())
  : null;
const classifier = new TwoStageClassifier(keywordClassifier, claudeClassifier);
const exclusion = new ExclusionChecker();
const confidenceRouter = new ConfidenceRouter();
const memory = new CockpitMemory(resolveMemoryStorePath(
  process.env.COCKPIT_MEMORY_PATH,
  process.env.COCKPIT_LEGACY_MEMORY_PATH || DEFAULT_STORE_PATH,
));
const taxRuleEngine = new TaxRuleEngine();

const server = new Server(
  { name: '@kansei-link/bantou', version: SERVER_VERSION },
  {
    capabilities: {
      tools: {},
    },
  }
);

const DEAL_SCHEMA = {
  type: 'object',
  description: 'freee の取引 1 件（/api/1/deals の要素をそのまま渡してよい）',
  properties: {
    id: { type: ['number', 'string'] },
    issue_date: { type: 'string', description: 'YYYY-MM-DD' },
    amount: { type: 'number' },
    partner_name: { type: 'string' },
    memo: { type: 'string' },
    description: { type: 'string' },
    ref_number: { type: 'string' },
    details: { type: 'array', items: { type: 'object' } },
  },
  required: ['issue_date', 'amount'],
};

const TOOLS = [
  {
    name: 'classify_transaction',
    description:
      'Two-stage classifier for Japanese tax accounting. Stage 1: keyword dictionary match (14 categories × ~50 keywords). Stage 2 (= deferred to Phase 1.B): Claude API fallback. Returns 勘定科目 + 税区分 + confidence.',
    inputSchema: {
      type: 'object',
      properties: {
        amount: { type: 'number', description: 'Transaction amount (JPY)' },
        memo: { type: 'string', description: '取引摘要' },
        date: { type: 'string', description: 'ISO 8601 date YYYY-MM-DD' },
        partner_name: { type: 'string', description: '取引先名 (optional)' },
      },
      required: ['amount', 'memo', 'date'],
    },
  },
  {
    name: 'check_exclusion',
    description:
      '7-rule exclusion check for Japanese accounting. Returns excluded:true if transaction should NOT be auto-journalized. Rules: 内容不明デビット / 借入金返済 / 社保税金 / 給与支払い / 投資 / ATM出金 / 公共料金.',
    inputSchema: {
      type: 'object',
      properties: {
        amount: { type: 'number' },
        memo: { type: 'string' },
        partner_name: { type: 'string' },
        employees: {
          type: 'array',
          items: { type: 'string' },
          description: 'Optional employee name list (= for salary_payment detection)',
        },
      },
      required: ['amount', 'memo'],
    },
  },
  {
    name: 'import_csv',
    description:
      'Import CSV from 弥生会計/freee/MoneyForward or generic format. Auto-detects source format from headers. Runs each transaction through the full classification pipeline (Stage 0 exclusion → Stage 1+2 classification → confidence routing). Returns categorized results + review queue + Markdown report. 弥生 users: export 仕訳日記帳 as UTF-8 CSV.',
    inputSchema: {
      type: 'object',
      properties: {
        csv_content: { type: 'string', description: 'Raw CSV text (UTF-8). Paste the full CSV content.' },
        source: {
          type: 'string',
          enum: ['yayoi', 'freee_export', 'mf_export', 'generic'],
          description: 'Force source format (default: auto-detect from headers)',
        },
        date_column: { type: 'string', description: 'Column name for date (generic CSV only)' },
        amount_column: { type: 'string', description: 'Column name for amount (generic CSV only)' },
        memo_column: { type: 'string', description: 'Column name for memo/description (generic CSV only)' },
        partner_column: { type: 'string', description: 'Column name for partner name (generic CSV only, optional)' },
        company_id: { type: 'number', description: '顧問先ID。会社限定の修正を適用する場合は必須' },
        include_csv_output: { type: 'boolean', default: true, description: 'Return the full classified CSV (set false for very large imports)' },
      },
      required: ['csv_content'],
    },
  },
  {
    name: 'generate_monthly_report',
    description:
      'Generate a monthly review report. Takes transaction data (fetched with the official freee MCP, or from a CSV import), classifies all transactions, detects anomalies, and produces a structured Markdown report with category breakdown, anomaly alerts, and review items. Designed for tax accountants to present to clients.',
    inputSchema: {
      type: 'object',
      properties: {
        company_name: { type: 'string', description: '会社名 / 顧問先名' },
        month: { type: 'string', description: 'Target month YYYY-MM (e.g. "2026-05")' },
        transactions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              amount: { type: 'number' },
              memo: { type: 'string' },
              date: { type: 'string' },
              partner_name: { type: 'string' },
            },
            required: ['amount', 'memo', 'date'],
          },
          description: 'Array of transactions to analyze (required). For freee, fetch the month\'s deals with the official freee MCP and pass them here.',
        },
        compare_transactions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              amount: { type: 'number' },
              memo: { type: 'string' },
              date: { type: 'string' },
              partner_name: { type: 'string' },
            },
            required: ['amount', 'memo', 'date'],
          },
          description: 'Previous period transactions for comparison (optional)',
        },
        compare_label: { type: 'string', description: 'Comparison label (e.g. "前月", "前年同月")', default: '前月' },
        format: { type: 'string', enum: ['markdown', 'json'], default: 'markdown' },
      },
      required: ['month', 'transactions'],
    },
  },
  {
    name: 'check_duplicate',
    description:
      'Check if a transaction already exists among deals you pass in (= by date + amount + memo prefix). Bantou does not connect to freee: fetch the deals around the date (±7 days) with the official freee MCP (GET /api/1/deals) and pass them as existing_deals. Use BEFORE registering to prevent double-posting.',
    inputSchema: {
      type: 'object',
      properties: {
        date: { type: 'string', description: 'YYYY-MM-DD' },
        amount: { type: 'number' },
        memo: { type: 'string' },
        existing_deals: {
          type: 'array',
          description: 'Deals already in the books, fetched with the official freee MCP for date ±7 days',
          items: DEAL_SCHEMA,
        },
      },
      required: ['date', 'amount', 'memo', 'existing_deals'],
    },
  },
  {
    name: 'correct_classification',
    description:
      '税理士修正フィードバック。誤分類を記録し、同パターンの取引が今後来たら修正後の勘定科目を自動適用。Linksee Memory caveat layer と同等（= 永続記憶、二度と同じ誤りをしない）。修正は全社共通 or 特定会社のみに適用可能。',
    inputSchema: {
      type: 'object',
      properties: {
        memo_pattern: { type: 'string', description: 'この修正が適用される摘要パターン（例: "スターバックス 渋谷"）' },
        partner_name: { type: 'string', description: '取引先名（optional — memo_pattern だけでもOK）' },
        from_category_id: { type: 'string', description: '誤分類だった勘定科目ID（optional）' },
        from_category_name_ja: { type: 'string', description: '誤分類だった勘定科目名（optional）' },
        to_category_id: { type: 'string', description: '正しい勘定科目ID' },
        to_category_name_ja: { type: 'string', description: '正しい勘定科目名' },
        to_freee_account_code: { type: 'number', description: '正しいfreee勘定科目コード（省略時は辞書から補完）' },
        to_tax_code: { type: 'number', description: '正しい税区分コード（省略時は辞書から補完）' },
        reason: { type: 'string', description: '修正理由（例: "1人利用・5,000円以下は会議費"）' },
        company_id: { type: 'number', description: '特定会社のみに適用（省略 = 全社共通）' },
      },
      required: ['memo_pattern', 'to_category_id', 'to_category_name_ja', 'reason'],
    },
  },
  {
    name: 'recall_memory',
    description:
      '過去の分類パターン・修正履歴を検索。取引の摘要/取引先から過去パターンを参照し、分類結果の根拠を確認。Memory stats（pattern hit率等）の確認にも使用。',
    inputSchema: {
      type: 'object',
      properties: {
        memo: { type: 'string', description: '取引摘要（パターン検索用）' },
        partner_name: { type: 'string', description: '取引先名（optional）' },
        amount: { type: 'number', description: '金額（±5% 範囲でマッチ）' },
        show_stats: { type: 'boolean', description: 'Memory 全体統計を表示', default: false },
        show_corrections: { type: 'boolean', description: '全修正履歴を表示', default: false },
      },
    },
  },
  {
    name: 'nightly_run',
    description:
      'Nightly batch pipeline over deals you pass in. Bantou does not connect to freee: list the companies and fetch each company\'s deals (and optionally partner names) with the official freee MCP, then pass them here. Pipeline per company: Stage 0 exclusion → memory recall → Stage 1+2 classify → confidence routing (high=auto, medium=auto+log, low=human_review) → aggregate summary. Read-only: nothing is written to freee.',
    inputSchema: {
      type: 'object',
      properties: {
        companies: {
          type: 'array',
          description: 'One entry per 顧問先',
          items: {
            type: 'object',
            properties: {
              company_id: { type: 'number', description: 'freee 事業所 ID' },
              company_name: { type: 'string' },
              deals: {
                type: 'array',
                description: 'Deals fetched with the official freee MCP (GET /api/1/deals)',
                items: DEAL_SCHEMA,
              },
              known_partners: {
                type: 'array',
                items: { type: 'string' },
                description: 'Partner names from GET /api/1/partners. When given, deals with a partner not in the list go to human_review. When omitted, the new-partner check is skipped.',
              },
            },
            required: ['company_id', 'deals'],
          },
        },
        company_ids: { type: 'array', items: { type: 'number' }, description: 'Optional: process only these company IDs out of companies' },
      },
      required: ['companies'],
    },
  },
];

// ============================================================
// Handlers
// ============================================================

async function handleClassifyTransaction(args: any): Promise<string> {
  const tx: Transaction = {
    amount: args.amount,
    memo: args.memo,
    date: args.date,
    partner_name: args.partner_name,
  };
  const result = await classifier.classify(tx);
  return JSON.stringify({ ok: true, ...result }, null, 2);
}

function handleCheckExclusion(args: any): string {
  const tx: Transaction = {
    amount: args.amount,
    memo: args.memo,
    date: args.date || '',
    partner_name: args.partner_name,
  };
  const result = exclusion.check(tx, args.employees);
  return JSON.stringify({ ok: true, ...result }, null, 2);
}

async function handleImportCsv(args: any): Promise<string> {
  const csvContent = String(args.csv_content || '');
  if (!csvContent.trim()) {
    return JSON.stringify({ ok: false, error: 'csv_content is empty' }, null, 2);
  }

  const mapping: ColumnMapping | undefined =
    args.date_column && args.amount_column && args.memo_column
      ? {
          date: args.date_column,
          amount: args.amount_column,
          memo: args.memo_column,
          partner_name: args.partner_column,
        }
      : undefined;

  const result = await importCsv(csvContent, classifier, exclusion, confidenceRouter, {
    source: args.source as CsvSource | undefined,
    mapping,
    company_id: args.company_id,
    memory,
    taxRuleEngine,
  });

  // Trim per-transaction details for response size management.
  // Keep summary + review items + markdown report.
  return JSON.stringify({
    ok: result.ok,
    source: result.source,
    source_label: result.source_label,
    total_rows: result.total_rows,
    parsed_count: result.parsed_count,
    skipped_count: result.skipped_count,
    warnings: result.warnings.slice(0, 20),
    summary: result.summary,
    review_queue: result.human_review.slice(0, 30).map(ct => ({
      row: ct.row_number,
      date: ct.transaction.date,
      amount: ct.transaction.amount,
      memo: ct.transaction.memo,
      category: ct.category_name_ja,
      freee_account_code: ct.freee_account_code,
      tax_code: ct.tax_code,
      confidence: ct.confidence,
      flags: ct.routing_flags,
      reasons: ct.routing_reasons,
    })),
    excluded_sample: result.excluded.slice(0, 10).map(ct => ({
      row: ct.row_number,
      memo: ct.transaction.memo,
      rule: ct.exclusion_rule,
    })),
    auto_sample: result.auto_register.slice(0, 10).map(ct => ({
      row: ct.row_number,
      memo: ct.transaction.memo,
      category: ct.category_name_ja,
      freee_account_code: ct.freee_account_code,
      tax_code: ct.tax_code,
      confidence: ct.confidence,
    })),
    markdown_report: result.markdown_report,
    csv_output: args.include_csv_output === false ? undefined : result.csv_output,
    csv_output_preview: result.csv_output?.split('\n').slice(0, 5).join('\n'),
  }, null, 2);
}

async function handleGenerateMonthlyReport(args: any): Promise<string> {
  const month = String(args.month || '');
  if (!month.match(/^\d{4}-\d{2}$/)) {
    return JSON.stringify({ ok: false, error: 'month must be YYYY-MM format' }, null, 2);
  }

  const transactions: Transaction[] = Array.isArray(args.transactions) ? args.transactions : [];

  if (transactions.length === 0) {
    return JSON.stringify({
      ok: false,
      error: 'No transactions provided. Pass a transactions array. For freee, fetch the month\'s deals with the official freee MCP first.',
    }, null, 2);
  }

  const compareTransactions: Transaction[] = args.compare_transactions || [];

  const result = await generateMonthlyReport(
    transactions,
    classifier,
    exclusion,
    confidenceRouter,
    {
      company_name: args.company_name,
      month,
      compare_transactions: compareTransactions.length > 0 ? compareTransactions : undefined,
      compare_label: args.compare_label || '前月',
      format: args.format || 'markdown',
    },
  );

  // Return structured result with markdown
  return JSON.stringify({
    ok: result.ok,
    company_name: result.company_name,
    month: result.month,
    total_transactions: result.total_transactions,
    total_expense: result.total_expense,
    classification_rate: result.classification_rate,
    auto_register_rate: result.auto_register_rate,
    anomaly_count: result.anomalies.length,
    anomalies: result.anomalies,
    review_count: result.review_items.length,
    category_summary: result.categories.map(c => ({
      category: c.category_name_ja,
      count: c.count,
      total: c.total_amount,
    })),
    markdown: result.markdown,
  }, null, 2);
}

function handleCorrectClassification(args: any): string {
  const categories = keywordClassifier.getCategoriesMeta();
  const categoryById = categories.find(c => c.id === args.to_category_id);
  const categoryByName = categories.find(c => c.name_ja === args.to_category_name_ja);
  if (!categoryById) {
    throw new Error(`Unknown category id: ${args.to_category_id}`);
  }
  if (!categoryByName || categoryByName.id !== categoryById.id) {
    throw new Error(
      `Category mismatch: id "${args.to_category_id}" is ${categoryById.name_ja}, not "${args.to_category_name_ja}"`,
    );
  }
  if (args.to_freee_account_code !== undefined
    && args.to_freee_account_code !== categoryById.freee_account_code) {
    throw new Error(
      `freee account code mismatch for ${categoryById.name_ja}: expected ${categoryById.freee_account_code}`,
    );
  }
  if (args.to_tax_code !== undefined && args.to_tax_code !== categoryById.default_tax_code) {
    throw new Error(
      `tax code mismatch for ${categoryById.name_ja}: expected ${categoryById.default_tax_code}`,
    );
  }
  const record = memory.rememberCorrection({
    memo_pattern: args.memo_pattern,
    partner_name: args.partner_name,
    from_category_id: args.from_category_id,
    from_category_name_ja: args.from_category_name_ja,
    to_category_id: args.to_category_id,
    to_category_name_ja: args.to_category_name_ja,
    to_freee_account_code: categoryById.freee_account_code,
    to_tax_code: categoryById.default_tax_code,
    reason: args.reason,
    company_id: args.company_id,
  });
  memory.save();

  return JSON.stringify({
    ok: true,
    correction_id: record.id,
    partner_key: record.partner_key,
    memo_pattern: record.memo_pattern,
    from: record.from_category_name_ja || '(不明)',
    to: record.to_category_name_ja,
    reason: record.reason,
    scope: record.company_id ? `Company ${record.company_id} のみ` : '全社共通',
    note: 'この修正は今後の分類で自動適用されます（caveat layer = 永続記憶）',
    stats: memory.getStats(),
  }, null, 2);
}

function handleRecallMemory(args: any): string {
  const result: any = { ok: true };

  // Pattern recall
  if (args.memo || args.partner_name) {
    const tx = {
      amount: args.amount || 0,
      memo: args.memo || '',
      date: new Date().toISOString().slice(0, 10),
      partner_name: args.partner_name,
    };
    const recall = memory.recallPattern(tx);
    result.recall = recall;
  }

  // Stats
  if (args.show_stats) {
    result.stats = memory.getStats();
    result.total_patterns = memory.getPatternCount();
    result.total_corrections = memory.getCorrectionCount();
  }

  // Corrections list
  if (args.show_corrections) {
    result.corrections = memory.getCorrections();
  }

  return JSON.stringify(result, null, 2);
}

function handleCheckDuplicate(args: any): string {
  const date = String(args.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    return JSON.stringify({ ok: false, error: 'date must be YYYY-MM-DD' }, null, 2);
  }
  if (typeof args.amount !== 'number' || !Number.isFinite(args.amount)) {
    return JSON.stringify({ ok: false, error: 'amount must be a number' }, null, 2);
  }
  const window = duplicateSearchWindow(date);
  if (!Array.isArray(args.existing_deals)) {
    return JSON.stringify({
      ok: false,
      error: 'existing_deals is required. Bantou does not connect to freee: fetch the deals with the official freee MCP and pass them here.',
      fetch_hint: {
        tool: 'official freee MCP',
        path: '/api/1/deals',
        start_issue_date: window.start,
        end_issue_date: window.end,
      },
    }, null, 2);
  }
  const existing = args.existing_deals as DealInput[];
  const matches = findDuplicates({ date, amount: args.amount, memo: String(args.memo || '') }, existing);
  return JSON.stringify({
    ok: true,
    duplicate_found: matches.length > 0,
    match_count: matches.length,
    matches: matches.map(m => ({ id: m.id, date: m.date, amount: m.amount })),
    compared_count: existing.length,
    expected_window: window,
  }, null, 2);
}

/**
 * Nightly batch over deals the agent fetched with the official freee MCP.
 *
 *   - Multi-company (one entry per 顧問先 in `companies`)
 *   - Confidence routing (high/medium/low → auto/auto+log/human)
 *   - Business rule guards (100万超/新規取引先/月次決算期間)
 *   - Batch summary (Slack-ready format)
 *   - Read-only: never writes to freee
 */
async function handleNightlyRun(args: any): Promise<string> {
  if (!Array.isArray(args?.companies) || args.companies.length === 0) {
    return JSON.stringify({
      ok: false,
      error: 'companies is required. Bantou does not connect to freee: list the companies and fetch each company\'s deals with the official freee MCP, then pass them as companies: [{ company_id, company_name, deals, known_partners? }].',
    }, null, 2);
  }
  const pipeline = new NightlyPipeline(classifier, exclusion, {
    company_ids: args.company_ids,
  }, memory);

  const result = await pipeline.run(args.companies as NightlyCompanyInput[]);
  return JSON.stringify(result, null, 2);
}

// ============================================================
// MCP wiring
// ============================================================

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;
  try {
    let text: string;
    switch (name) {
      case 'classify_transaction': text = await handleClassifyTransaction(args); break;
      case 'check_exclusion': text = handleCheckExclusion(args); break;
      case 'import_csv': text = await handleImportCsv(args); break;
      case 'generate_monthly_report': text = await handleGenerateMonthlyReport(args); break;
      case 'check_duplicate': text = handleCheckDuplicate(args); break;
      case 'correct_classification': text = handleCorrectClassification(args); break;
      case 'recall_memory': text = handleRecallMemory(args); break;
      case 'nightly_run': text = await handleNightlyRun(args); break;
      default: throw new Error(`Unknown tool: ${name}`);
    }
    return { content: [{ type: 'text', text }] };
  } catch (err: any) {
    return {
      content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err?.message ?? String(err) }) }],
      isError: true,
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
console.error(`[@kansei-link/bantou] MCP server ready on stdio (v${SERVER_VERSION})`);
console.error(`  Stage 1: ${keywordClassifier.getCategoriesCount()} categories, ${keywordClassifier.getKeywordsCount()} keywords (v${keywordClassifier.getVersion()})`);
console.error(`  Stage 2: ${claudeClassifier ? `enabled (${claudeClassifier.getModel()})` : 'disabled (set ANTHROPIC_API_KEY to enable)'}`);
console.error(`  Exclusion: ${exclusion.getRulesCount()} rules (v${exclusion.getVersion()})`);
console.error(`  Pipeline: Multi-company batch + confidence routing enabled (deals passed in; freee via the official freee MCP)`);
console.error(`  CSV Import: 弥生/freee/MF/generic auto-detect enabled`);
console.error(`  Reports: monthly review report generation enabled`);
console.error(`  Memory: ${memory.getPatternCount()} patterns, ${memory.getCorrectionCount()} corrections loaded`);
