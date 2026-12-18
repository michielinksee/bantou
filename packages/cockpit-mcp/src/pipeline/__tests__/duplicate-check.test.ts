import { describe, it, expect } from 'vitest';
import { findDuplicates, duplicateSearchWindow } from '../duplicate-check.js';

const target = { date: '2026-05-15', amount: 2800, memo: 'タクシー 日本交通' };

describe('findDuplicates', () => {
  it('matches on date + amount + memo prefix', () => {
    const matches = findDuplicates(target, [
      { id: 1, issue_date: '2026-05-15', amount: 2800, memo: 'タクシー 日本交通' },
      { id: 2, issue_date: '2026-05-14', amount: 2800, memo: 'タクシー 日本交通' },
      { id: 3, issue_date: '2026-05-15', amount: 2801, memo: 'タクシー 日本交通' },
      { id: 4, issue_date: '2026-05-15', amount: 2800, memo: '別の摘要' },
    ]);
    expect(matches.map(m => m.id)).toEqual([1]);
  });

  it('reads the memo from details[0].description', () => {
    const matches = findDuplicates(target, [
      { id: 9, issue_date: '2026-05-15', amount: 2800, details: [{ description: 'タクシー 日本交通' }] },
    ]);
    expect(matches).toHaveLength(1);
  });

  it('returns nothing for an empty list and ignores junk entries', () => {
    expect(findDuplicates(target, [])).toEqual([]);
    expect(findDuplicates(target, [null as any, { issue_date: '2026-05-15', amount: 'x' as any }])).toEqual([]);
  });
});

describe('duplicateSearchWindow', () => {
  it('spans 7 days either side, across a month boundary', () => {
    expect(duplicateSearchWindow('2026-05-03')).toEqual({ start: '2026-04-26', end: '2026-05-10' });
  });
});
