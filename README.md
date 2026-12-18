# 番頭 (Bantou)

[![bantou MCP Server](https://glama.ai/mcp/servers/michielinksee/bantou/badges/card.svg)](https://glama.ai/mcp/servers/michielinksee/bantou)

Monorepo for **@kansei-link/bantou** — an MCP server for Japanese accounting workflow automation (AI仕訳アシスタント).

## Packages

| Package | Description | Status |
|---------|-------------|--------|
| [`packages/cockpit-mcp`](./packages/cockpit-mcp/) | MCP server — two-stage classifier + TaxRuleEngine + correction memory | ✅ [npm](https://www.npmjs.com/package/@kansei-link/bantou) |
| [`packages/claude-for-jp-accounting`](./packages/claude-for-jp-accounting/) | Claude Code plugin — skills, commands, and MCP config | ✅ |
| `packages/cockpit-dashboard` | Web dashboard (coming soon) | 🚧 |

## Quick Start

MCP server (any MCP client):

```json
{
  "mcpServers": {
    "bantou": { "command": "npx", "args": ["-y", "@kansei-link/bantou@latest"] }
  }
}
```

Claude Code plugin:

```
/plugin marketplace add michielinksee/bantou
/plugin install bantou@bantou-marketplace
```

See [`packages/cockpit-mcp/README.md`](./packages/cockpit-mcp/README.md) for setup and configuration.

## freee

Bantou does not connect to freee directly (0.3.0+). freee reads and writes go through the **official freee MCP** (`https://mcp.freee.co.jp/mcp`): sign in there, and the agent passes the fetched transactions to Bantou. No freee token to paste, nothing to expire.

## Data

The `data/` directory contains classification rules used by the MCP server:

- `keyword-dict/` — Keyword dictionary for 19-category classification
- `exclusion-rules/` — Patterns to exclude non-classifiable transactions
- `tax-rules/` — Consumption tax rates, withholding rules, invoice system config

## License

MIT — see [LICENSE](./LICENSE) for details.

Copyright (c) 2026 Synapse Arrows PTE. LTD.
