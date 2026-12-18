// 二重登録の判定。
//
// 番頭は freee に直接つながないので、比べる相手（既存の取引）は
// エージェントが freee 公式 MCP で取って渡す。ここは渡された一覧と
// 突き合わせるだけの純粋な関数。

import { DealInput, extractDealMemo } from '../freee/types.js';

export interface DuplicateTarget {
  date: string; // YYYY-MM-DD
  amount: number;
  memo: string;
}

export interface DuplicateMatch {
  id: number | string | null;
  date: string;
  amount: number;
  memo: string;
}

const MEMO_PREFIX_LENGTH = 40;

/**
 * 日付・金額（1 円未満の差は同じ扱い）・摘要の先頭 40 文字が一致する取引を返す。
 */
export function findDuplicates(target: DuplicateTarget, existing: DealInput[]): DuplicateMatch[] {
  const memoPrefix = String(target.memo || '').slice(0, MEMO_PREFIX_LENGTH);
  const matches: DuplicateMatch[] = [];
  for (const deal of existing) {
    if (!deal || typeof deal !== 'object') continue;
    if (deal.issue_date !== target.date) continue;
    if (typeof deal.amount !== 'number' || Math.abs(deal.amount - target.amount) >= 1) continue;
    const memo = extractDealMemo(deal);
    if (memo.slice(0, MEMO_PREFIX_LENGTH) !== memoPrefix) continue;
    matches.push({ id: deal.id ?? null, date: deal.issue_date, amount: deal.amount, memo });
  }
  return matches;
}

/** 突き合わせに必要な取引の期間（前後 7 日）。エージェントが freee から取る範囲の目安。 */
export function duplicateSearchWindow(date: string): { start: string; end: string } {
  const t = new Date(`${date}T00:00:00Z`).getTime();
  const day = 86400 * 1000;
  return {
    start: new Date(t - 7 * day).toISOString().slice(0, 10),
    end: new Date(t + 7 * day).toISOString().slice(0, 10),
  };
}
