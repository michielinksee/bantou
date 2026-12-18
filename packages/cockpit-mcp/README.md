# 番頭 (Bantou) — @kansei-link/bantou

MCP (Model Context Protocol) server for Japanese tax accountant workflow automation.

税理士業務の自動化を実現する MCP サーバー。仕訳分類・消費税判定・インボイス制度チェック・CSV取込を一気通貫で処理します。

## Installation

Add to your MCP client config (e.g. `claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "bantou": {
      "command": "npx",
      "args": ["-y", "@kansei-link/bantou@latest"],
      "env": {
        "ANTHROPIC_API_KEY": "sk-ant-... (optional, enables Stage 2 AI classification)"
      }
    }
  }
}
```

For freee, also add the official freee MCP (`https://mcp.freee.co.jp/mcp`) and sign in. Bantou itself needs no freee token — see [freee との接続](#freee-との接続030).

Claude Code users can install the plugin (skills + commands + both MCP servers):

```
/plugin marketplace add michielinksee/bantou
/plugin install bantou@bantou-marketplace
```

## Tools

| Tool | What it does |
|---|---|
| `classify_transaction` | 勘定科目・税区分を判定（キーワード辞書 → AI） |
| `check_exclusion` | 自動仕訳してはいけない取引を 7 つのルールで除外 |
| `import_csv` | 弥生 / freee / MF / 汎用 CSV を取り込んで一括分類 |
| `generate_monthly_report` | 月次レビュー用のレポートを作成 |
| `correct_classification` | 税理士の修正を記憶し、次回から自動で適用 |
| `recall_memory` | 過去の分類パターンと修正履歴を検索 |
| `check_duplicate` | 渡された既存取引と突き合わせて二重登録を検出 |
| `nightly_run` | 渡された全顧問先の取引を一括で仕分け（読み取りのみ） |

## Key Features

- **Two-stage classifier** -- Stage 1: keyword matching across 19 categories with 500+ keywords; Stage 2: Claude AI fallback for ambiguous entries
- **TaxRuleEngine** -- Consumption tax with 8%/10% reduced rate logic, overseas SaaS and ad platform detection, withholding tax calculation, asset tier classification, and invoice system (インボイス制度) checker with transitional period handling
- **CSV adapters** -- Auto-detect and parse Yayoi (弥生), freee, and generic CSV formats
- **Persistent memory** -- Linksee Memory integration that learns from corrections and recalls learned patterns
- **Confidence routing** -- Automatic routing to `auto_register`, `auto_register_with_log`, or `human_review` based on confidence scores and business rules
- **216 tests** -- Comprehensive test suite including end-to-end integration tests

## Architecture

The classification pipeline processes each transaction through sequential stages:

```
CSV Input
  |
  v
[CSV Adapter] -- Auto-detect format (Yayoi / freee / generic)
  |
  v
[Normalizer] -- Text normalization, full-width/half-width conversion
  |
  v
[Stage 1: Keyword Classifier] -- 19 categories, 500+ keyword rules
  |  (high confidence)         |  (low confidence)
  v                            v
[TaxRuleEngine]        [Stage 2: Claude AI Classifier]
  |                            |
  v                            v
[TaxRuleEngine]         [TaxRuleEngine]
  |                            |
  v                            v
[Confidence Router] -- auto_register / auto_register_with_log / human_review
  |
  v
[Memory Store] -- Persist corrections, recall patterns (Linksee Memory)
```

### TaxRuleEngine Details

- **Consumption tax**: Standard 10%, reduced rate 8% (food/beverages, newspapers)
- **Overseas detection**: SaaS platforms (AWS, Azure, GCP, etc.), advertising (Google Ads, Meta Ads, etc.) -- reverse charge applicable
- **Withholding tax**: Professional fees, royalties, and other specified payments
- **Asset classification**: Expense / depreciable asset / lump-sum depreciable asset / small-value asset based on acquisition cost tiers
- **Invoice checker**: Registration number validation, transitional credit periods (2023-10 through 2029-09)

## freee との接続（0.3.0〜）

番頭は freee に直接つなぎません。freee の読み書きは **freee 公式 MCP**
（`https://mcp.freee.co.jp/mcp`）に任せます。番頭側に freee のトークンを
入れる必要はなく、期限切れで止まることもありません。

1. お使いの AI ツールに freee 公式 MCP を追加してログインする
2. エージェントが公式 MCP で取引（`GET /api/1/deals`）を取る
3. その取引を番頭の `nightly_run` / `check_duplicate` / `generate_monthly_report` に渡す

番頭は渡された取引を仕分けるだけで、freee への書き込みはしません。

### 0.2.x からの変更

- 廃止: `list_freee_deals` / `list_freee_companies` / `freee_doctor` / `upsert_partner` / `reconcile_cross_saas`（公式 MCP を使ってください）
- `nightly_run`: `companies: [{ company_id, company_name, deals, known_partners? }]` を受け取る形に変更
- `check_duplicate`: 比べる相手を `existing_deals` で渡す形に変更
- `generate_monthly_report`: `use_freee` を廃止。`transactions` が必須
- 環境変数 `FREEE_ACCESS_TOKEN` / `FREEE_COMPANY_ID` と `~/.claude/secrets/freee-cockpit-dev.json` は読まなくなりました

## Configuration

### Environment Variables

| Variable | Description | Default |
|---|---|---|
| `ANTHROPIC_API_KEY` | Enables Stage 2 AI classification. Without it, only the keyword dictionary is used | (unset) |
| `CLAUDE_MODEL` | Model used for Stage 2 | `claude-haiku-4-5` |
| `COCKPIT_MEMORY_PATH` | Where corrections and learned patterns are stored | `~/.cockpit-mcp/memory.json` |
| `COCKPIT_DATA_DIR` | Path to data directory containing keyword dictionaries and tax rules | bundled `data/` |

### Data Files

The `data/` directory contains:

- `keyword-dict/jp-tax-baseline-v1.json` -- Keyword dictionary for Stage 1 classification (19 categories, 500+ rules)
- `tax-rules/jp-tax-rules-v1.json` -- Consumption tax rates, overseas SaaS/ad platforms, withholding rules, asset tiers, invoice system config
- `exclusion-rules/jp-tax-baseline-v1.json` -- Patterns to exclude non-classifiable transactions (ATM, salary, transfers, etc.)

## Development

```bash
# Run in development mode
npm run dev

# Run tests
npm test

# Build
npm run build
```

## License

MIT -- see [LICENSE](./LICENSE) for details.

Copyright (c) 2026 Synapse Arrows PTE. LTD.
