// 真实守护进程上的 MCP 适配器 e2e：spawn starling-mcp（stdio）→ listTools → starling_status → starling_send 到 a30 → 等 custody → starling_inbox
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
// sdk 装在 packages/mcp 内，ESM 按脚本位置解析不到 → 用 createRequire 从 packages/mcp 解析再动态 import
const req = createRequire(join(here0(), '..', '..', 'packages', 'mcp', 'package.json'));
const { Client } = await import(pathToFileURL(req.resolve('@modelcontextprotocol/sdk/client/index.js')).href);
const { StdioClientTransport } = await import(pathToFileURL(req.resolve('@modelcontextprotocol/sdk/client/stdio.js')).href);
function here0() { return dirname(fileURLToPath(import.meta.url)); }
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const here = here0();
const bin = join(here, '..', '..', 'packages', 'mcp', 'bin', 'starling-mcp.js');
const cli = join(here, '..', '..', 'packages', 'daemon', 'bin', 'starling.js');
const t0 = Date.now();
const log = (...a) => console.log(`[${String(Date.now() - t0).padStart(5)}ms]`, ...a);
const assert = (c, m) => { if (!c) { console.error('FAIL:', m); process.exit(1); } log('ok  ', m); };
const transport = new StdioClientTransport({ command: process.execPath, args: [bin] });
const client = new Client({ name: 'starling-e2e', version: '0.0.1' });
await client.connect(transport);
const { tools } = await client.listTools();
const names = tools.map((t) => t.name).sort();
assert(JSON.stringify(names) === JSON.stringify(['starling_inbox', 'starling_request', 'starling_send', 'starling_status', 'starling_task']), 'listTools = 5 starling_* 工具: ' + names.join(','));
const st = await client.callTool({ name: 'starling_status', arguments: {} });
const s = st.structuredContent;
assert(st.isError !== true && s.ok === true && s.machine === 'nuomi', 'starling_status.machine=' + s.machine + ' role=' + s.role + ' peers=' + (s.peers || []).map((p) => p.machine + (p.link ? '(' + p.link + ')' : '')).join(','));
const stamp = new Date().toISOString().slice(11, 19);
const snd = await client.callTool({ name: 'starling_send', arguments: { to: 'a30', type: 'note', subject: 'MCP e2e ' + stamp, body: '来自任意 MCP 客户端的跨 harness 测试消息（' + stamp + '）' } });
const sc = snd.structuredContent;
assert(sc.ok && sc.count === 1 && sc.sent[0].to === 'a30' && sc.sent[0].state === 'queued', 'starling_send → queued mid=' + sc.sent[0].mid);
const mid = sc.sent[0].mid;
// 等 custody（a30 守护进程在跑，经 ssh 链路）
let state = 'queued';
for (let i = 0; i < 30 && !['custody', 'acked', 'done'].includes(state); i++) {
  await new Promise((r) => setTimeout(r, 1000));
  const q = spawnSync(process.execPath, [cli, 'queue', '--state', 'custody'], { encoding: 'utf8' });
  const txt = (q.stdout || '').replace(/\u001b\[[0-9;]*m/g, '');
  if (txt.includes(mid)) state = 'custody';
  const q2 = spawnSync(process.execPath, [cli, 'queue', '--state', 'acked'], { encoding: 'utf8' });
  if ((q2.stdout || '').includes(mid)) state = 'acked';
  const q3 = spawnSync(process.execPath, [cli, 'queue', '--state', 'done'], { encoding: 'utf8' });
  if ((q3.stdout || '').includes(mid)) state = 'done';
}
assert(state !== 'queued', 'a30 已接收（' + state + '）mid=' + mid);
const inb = await client.callTool({ name: 'starling_inbox', arguments: { state: 'delivered', limit: 3 } });
const ic = inb.structuredContent;
assert(ic.ok === true && Array.isArray(ic.rows), 'starling_inbox 返回 ' + ic.count + ' 行（state=delivered）');
await client.close();
console.log('MCP_REAL_PASS');
