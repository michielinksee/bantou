import { describe, it, expect } from 'vitest';
import { NightlyPipeline } from '../nightly-pipeline.js';
import { KeywordClassifier } from '../../classifier/keyword-classifier.js';
import { TwoStageClassifier } from '../../classifier/two-stage-classifier.js';
import { ExclusionChecker } from '../../exclusion/exclusion-checker.js';
import type { NightlyCompanyInput } from '../../freee/types.js';

// 番頭は freee に直接つながない。取引は渡された物だけを仕分ける。
function makePipeline(config = {}) {
  const classifier = new TwoStageClassifier(new KeywordClassifier(), null);
  return new NightlyPipeline(classifier, new ExclusionChecker(), config);
}

// 月次決算期間（月初 1〜5 日）を避けた日付
const DATE = '2026-05-15';

describe('NightlyPipeline (deals passed in)', () => {
  it('classifies deals it is given without any freee connection', async () => {
    const input: NightlyCompanyInput[] = [{
      company_id: 1,
      company_name: 'テスト商事',
      deals: [
        { id: 101, issue_date: DATE, amount: 2800, memo: 'タクシー 日本交通' },
        { id: 102, issue_date: DATE, amount: 50000, memo: 'セブン銀行ATM 出金' },
      ],
    }];
    const result = await makePipeline().run(input);

    expect(result.ok).toBe(true);
    expect(result.dry_run).toBe(true);
    expect(result.total_companies).toBe(1);
    expect(result.total_deals).toBe(2);
    expect(result.aggregate.auto_registered).toBe(1);
    expect(result.aggregate.excluded).toBe(1);
    expect(result.companies[0].company_name).toBe('テスト商事');
    expect(result.companies[0].sample[0].deal_id).toBe(101);
    expect(result.companies[0].sample[0].category_name_ja).toBe('旅費交通費');
  });

  it('reads the memo from details[0].description like the freee deals API returns it', async () => {
    const result = await makePipeline().run([{
      company_id: 1,
      deals: [{ id: 1, issue_date: DATE, amount: 2800, details: [{ description: 'タクシー 日本交通' }] }],
    }]);
    expect(result.companies[0].sample[0].memo).toBe('タクシー 日本交通');
    expect(result.companies[0].sample[0].classified).toBe(true);
  });

  it('sends a partner missing from known_partners to human_review', async () => {
    const deals = [{ id: 1, issue_date: DATE, amount: 2800, memo: 'タクシー 日本交通', partner_name: '日本交通' }];

    const unknown = await makePipeline().run([{ company_id: 1, deals, known_partners: ['別の会社'] }]);
    expect(unknown.companies[0].partner_check).toBe('checked');
    expect(unknown.companies[0].sample[0].routing.action).toBe('human_review');
    expect(unknown.companies[0].sample[0].routing.flags).toContain('new_partner');

    const known = await makePipeline().run([{ company_id: 1, deals, known_partners: ['日本交通'] }]);
    expect(known.companies[0].sample[0].routing.action).toBe('auto_register');
  });

  it('skips the new-partner check when known_partners is omitted, and says so', async () => {
    const result = await makePipeline().run([{
      company_id: 1,
      deals: [{ id: 1, issue_date: DATE, amount: 2800, memo: 'タクシー 日本交通', partner_name: '日本交通' }],
    }]);
    expect(result.companies[0].partner_check).toBe('skipped');
    expect(result.companies[0].sample[0].routing.flags).not.toContain('new_partner');
    expect(result.slack_summary).toContain('新規取引先の判定: 1 社は取引先マスタ未指定のため未実施');
  });

  it('keeps going when one company or one deal is malformed', async () => {
    const result = await makePipeline().run([
      { company_id: 1, deals: 'not-an-array' as any },
      {
        company_id: 2,
        deals: [
          { id: 1, issue_date: 'yesterday', amount: 100, memo: 'x' },
          { id: 2, issue_date: DATE, amount: 2800, memo: 'タクシー 日本交通' },
        ],
      },
    ]);
    expect(result.total_companies).toBe(2);
    expect(result.companies[0].ok).toBe(false);
    expect(result.companies[0].error).toContain('deals must be an array');
    expect(result.companies[1].summary.errors).toBe(1);
    expect(result.companies[1].summary.auto_registered).toBe(1);
    expect(result.ok).toBe(false);
  });

  it('narrows to company_ids when given', async () => {
    const input: NightlyCompanyInput[] = [
      { company_id: 1, deals: [] },
      { company_id: 2, deals: [] },
    ];
    const result = await makePipeline({ company_ids: [2] }).run(input);
    expect(result.total_companies).toBe(1);
    expect(result.companies[0].company_id).toBe(2);
  });

  it('never claims to have written to freee', async () => {
    const result = await makePipeline().run([{ company_id: 1, deals: [] }]);
    expect(result.slack_summary).toContain('freee への書き込みは行っていません');
    expect(result.note).toContain('freee に書き込みません');
  });
});
