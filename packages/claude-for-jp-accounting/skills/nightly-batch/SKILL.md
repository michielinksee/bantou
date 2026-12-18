---
description: freee 公式 MCP で全顧問先の取引を取り、番頭で一括仕分け。信頼度別に自動分類/要確認を振り分け
---

# Nightly Batch

Batch-process all client companies overnight. The agent fetches each
company's transactions with the **official freee MCP**, hands them to
Bantou's `nightly_run`, and gets back a summary for morning review.

Bantou does not connect to freee and holds no freee token. All freee
reads (and any later writes) go through the official freee MCP
(`https://mcp.freee.co.jp/mcp`), which handles login and token refresh.

## When to use

Invoke this skill when:

- The firm wants to automate daily transaction processing
- Setting up scheduled overnight runs via Anthropic Routines
- Manually triggering a batch run for all or selected clients

## Steps

### 1. List the companies (official freee MCP)

Call the freee MCP to list the 事業所 the signed-in user can access
(`GET /api/1/companies`). If the freee MCP is not signed in, stop and
ask the user to sign in — do not ask them for a token.

### 2. Fetch each company's transactions (official freee MCP)

For each company:

- `GET /api/1/deals` with `company_id`, `start_issue_date`,
  `end_issue_date` for the period to process. Page with `offset` until
  all deals are fetched (`limit` max 100 per call).
- `GET /api/1/partners` with `company_id` to get the 取引先 names
  (optional, but needed for the new-partner check).

The deals response carries `partner_id`, not the partner's name. Map
`partner_id` to the name from the partners list and add it to each deal
as `partner_name` before passing the deals on.

### 3. Hand them to Bantou

Call `nightly_run` once with everything:

```json
{
  "companies": [
    {
      "company_id": 1234567,
      "company_name": "株式会社サンプル",
      "deals": [ /* deals from step 2, as returned by freee */ ],
      "known_partners": ["取引先A", "取引先B"]
    }
  ]
}
```

For a large firm, call `nightly_run` once per company (or per few
companies) to keep each call small; add the summaries up afterwards.

`nightly_run` runs, per deal:

1. **Exclusion filter** — Stage 0 (7 rules). Excluded items are logged,
   not classified.
2. **Memory recall** — past corrections and patterns are applied first.
3. **Keyword + AI classification** — Stage 1 keywords, then Stage 2 AI
   for what is left (needs `ANTHROPIC_API_KEY`).
4. **Confidence routing**:

| Confidence | Action | Review needed |
|---|---|---|
| **High** | `auto_register` | No |
| **Medium** | `auto_register_with_log` | Morning review |
| **Low** | `human_review` | Yes |

Deals over ¥1,000,000, deals in the monthly-close period (1st–5th), and
deals whose partner is not in `known_partners` always go to
`human_review`. If `known_partners` is omitted, the new-partner check is
skipped and the result says `partner_check: "skipped"`.

### 4. Report

Show `slack_summary`, then the `review_queue` of each company.

## Important notes

- **Bantou never writes to freee.** `auto_register` means "safe to
  register", not "registered". Registering a journal entry in freee is
  a separate step through the official freee MCP, done only after the
  accountant has confirmed.
- A malformed company or deal does not stop the run; it is reported in
  that company's `error` / `summary.errors`.
- Transaction data passes through the agent, so large batches use more
  of the agent's context. Narrow the date range rather than fetching a
  whole year at once.

## Scheduling with Anthropic Routines

Typical configuration:

- **Schedule**: 02:00 JST daily (weekdays only)
- **Notification**: Summary posted to the firm's Slack or email

The freee MCP must stay signed in for scheduled runs.

## MCP tools used

- Official freee MCP — list companies, fetch deals and partners
- `nightly_run` (Bantou) — classify and route the deals passed in
