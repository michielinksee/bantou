---
description: 全顧問先の夜間バッチ処理を実行
---

# /bantou:nightly

Trigger the nightly batch processing run for all connected client
companies.

## Usage

```
/bantou:nightly
```

No arguments required. Processes all companies the freee MCP sign-in
can access.

## What happens

1. **Enumerate companies** — lists the 事業所 through the official
   freee MCP
2. **Fetch transactions** — for each company, fetches the period's
   deals (and partner names) through the official freee MCP
3. **Classify** — passes them to Bantou's `nightly_run`:
   - Stage 0: Exclusion filter
   - Memory recall, then Stage 1 keyword matching
   - Stage 2: AI classification (fallback)
4. **Route by confidence** — high: `auto_register` / medium:
   `auto_register_with_log` / low: `human_review`
5. **Generate summary** — shows the batch summary and review queue

Follow the `nightly-batch` skill for the exact steps.

## Output

A summary is displayed after processing:

```
Cockpit nightly run 完了 (02:14 JST):
- 全 12 社 / 計 847 件 処理
- 自動 register: 720 件 (high: 612, medium+log: 108)
- 確認待ち: 64 件 (low + exclusion + 高額 + 新規取引先)
- 除外: 63 件 (Stage 0 exclusion)
- エラー: 0 件
- freee への書き込みは行っていません（登録は確認のうえ freee 公式 MCP で）
```

Items in the review queue are listed with details for morning review.

## Prerequisites

- The official freee MCP (`https://mcp.freee.co.jp/mcp`) is connected
  and signed in. Bantou itself needs no freee token.
- For non-freee clients, use `/bantou:import` instead

## Notes

- Bantou never writes to freee; registration is a separate, confirmed
  step through the official freee MCP
- If a company fails, processing continues for the remaining companies
