import assert from 'node:assert/strict';
import { existsSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const serverPath = resolve(process.env.BANTOU_SERVER_PATH || 'dist/index.js');
const memoryPath = resolve(process.env.BANTOU_SMOKE_MEMORY_PATH || 'tmp/smoke-memory.json');
if (existsSync(memoryPath)) rmSync(memoryPath, { force: true });

const client = new Client({ name: 'bantou-smoke', version: '1.0.0' });
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [serverPath],
  env: {
    ...process.env,
    ANTHROPIC_API_KEY: '',
    COCKPIT_MEMORY_PATH: memoryPath,
    COCKPIT_LEGACY_MEMORY_PATH: `${memoryPath}.legacy-missing`,
  },
  stderr: 'pipe',
});

async function call(name, args) {
  const response = await client.callTool({ name, arguments: args });
  const text = response.content.find((item) => item.type === 'text')?.text;
  const parsed = JSON.parse(text || '{}');
  assert.equal(parsed.ok, true, `${name} failed: ${text}`);
  return parsed;
}

async function rawCall(name, args) {
  const response = await client.callTool({ name, arguments: args });
  const text = response.content.find((item) => item.type === 'text')?.text;
  return JSON.parse(text || '{}');
}

try {
  await client.connect(transport);
  const tools = await client.listTools();
  assert.equal(tools.tools.length, 13);

  const csv = '取引日,勘定科目,税区分,金額,備考\n2026-08-01,,課対仕入10%,680,スターバックス 渋谷店\n';
  const first = await call('import_csv', { csv_content: csv, source: 'freee_export' });
  assert.equal(first.summary.classification_rate, '100.0%');
  assert.match(first.csv_output, /税区分コード/);
  assert.match(first.csv_output, /要確認理由/);

  const mismatch = await rawCall('correct_classification', {
    memo_pattern: '不一致テスト',
    to_category_id: 'meeting_meal',
    to_category_name_ja: '交際費',
    reason: '拒否されるべき入力',
  });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.error, /Category mismatch/);

  const correction = await call('correct_classification', {
    memo_pattern: 'スターバックス 渋谷店',
    from_category_id: 'meeting_meal',
    from_category_name_ja: '会議費',
    to_category_id: 'entertainment',
    to_category_name_ja: '交際費',
    reason: '顧客同席の接待',
  });
  assert.equal(correction.to, '交際費');

  const recalled = await call('recall_memory', {
    memo: 'スターバックス 渋谷店',
    amount: 680,
    show_corrections: true,
  });
  assert.equal(typeof recalled.recall.correction.to_freee_account_code, 'number');
  assert.equal(recalled.recall.correction.to_tax_code, 2);

  const second = await call('import_csv', { csv_content: csv, source: 'freee_export' });
  assert.match(
    second.csv_output,
    new RegExp(`交際費,${recalled.recall.correction.to_freee_account_code},2,high`),
  );
  assert.equal(existsSync(memoryPath), true);

  process.stdout.write(JSON.stringify({
    ok: true,
    tool_count: tools.tools.length,
    classification_rate: second.summary.classification_rate,
    correction: recalled.recall.correction.to_category_name_ja,
    freee_account_code: recalled.recall.correction.to_freee_account_code,
    tax_code: recalled.recall.correction.to_tax_code,
    memory_path: memoryPath,
  }, null, 2));
} finally {
  await client.close().catch(() => {});
  if (existsSync(memoryPath)) rmSync(memoryPath, { force: true });
}
