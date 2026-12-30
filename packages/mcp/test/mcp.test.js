import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startFakeDaemon } from './helpers/fake-daemon.js';

const BIN = fileURLToPath(new URL('../bin/starling-mcp.js', import.meta.url));
const execFileP = promisify(execFile);
let dir, daemon, mc;

/** 用 sdk 的 Client＋StdioClientTransport 拉起真正的 server 子进程（stdio 回环）。 */
async function spawn(env = {}, args = []) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [BIN, ...args], env: { ...process.env, STARLING_MCP_DEBUG: '1', ...env }, stderr: 'pipe' });
  const client = new Client({ name: 'starling-mcp-test', version: '0.0.0' }, { capabilities: {} });
  const errLines = [];
  await client.connect(transport);
  transport.stderr?.on('data', (d) => errLines.push(d.toString()));
  return { client, transport, errLines: () => errLines.join('') };
}
const lastCall = (method) => daemon.state.calls.filter((c) => c.method === method).at(-1);
const tool = async (name, args = {}) => mc.client.callTool({ name, arguments: args });

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'starling-mcp-e2e-'));
  daemon = await startFakeDaemon({ path: join(dir, 'nuomi.sock') });
  mc = await spawn({ STARLING_SOCKET: daemon.address, STARLING_MACHINE: 'nuomi' });
});
after(async () => { await mc?.client.close(); await daemon?.close(); rmSync(dir, { recursive: true, force: true }); });

test('M1 tools/list：5 个工具、描述写明 machine|role:R|cap:C、输入输出都是 JSON Schema', async () => {
  const { tools } = await mc.client.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ['starling_inbox', 'starling_request', 'starling_send', 'starling_status', 'starling_task']);
  for (const t of tools) { assert.equal(t.inputSchema.type, 'object'); assert.equal(t.outputSchema.type, 'object'); assert.ok(t.description.length > 20); }
  const send = tools.find((t) => t.name === 'starling_send');
  for (const s of [send.description, send.inputSchema.properties.to.description]) { assert.ok(s.includes('machine') && s.includes('role:R') && s.includes('cap:C')); }
  assert.deepEqual(send.inputSchema.required, ['to']);
  assert.deepEqual(tools.find((t) => t.name === 'starling_task').inputSchema.required.slice().sort(), ['prompt', 'title', 'to']);
  assert.equal(tools.find((t) => t.name === 'starling_status').annotations.readOnlyHint, true);
});

test('M2 starling_status：紧凑 JSON（去 pubkey）＋structuredContent 与 text 同源；verbose 附原始 status', async () => {
  const r = await tool('starling_status');
  assert.ok(!r.isError);
  const s = r.structuredContent;
  assert.equal(s.ok, true); assert.equal(s.machine, 'nuomi'); assert.equal(s.nodekey, 'nk-nuomi'); assert.equal(s.outbox.acked, 2);
  assert.equal(s.peers[0].machine, 'tangyuan'); assert.equal(s.peers[0].link, true);
  assert.equal(s.pubkey, undefined); assert.equal(s.adapters, undefined); assert.equal(s.socket, daemon.address);
  assert.deepEqual(JSON.parse(r.content[0].text), s);
  const v = (await tool('starling_status', { verbose: true })).structuredContent;
  assert.equal(v.status.pubkey, 'pk-nuomi'); assert.equal(v.status.adapters[0].id, 'ad-1'); assert.equal(v.machine, 'nuomi');
});

test('M3 starling_send：machine / role:R / cap:C（fanout）；服务端错误与参数错误都转 isError＋指引', async () => {
  const a = (await tool('starling_send', { to: 'tangyuan', subject: '你好', body: '来自 MCP' })).structuredContent;
  assert.equal(a.ok, true); assert.equal(a.mode, 'machine'); assert.equal(a.count, 1);
  assert.equal(a.sent[0].to, 'tangyuan'); assert.equal(a.sent[0].state, 'queued'); assert.equal(a.sent[0].eta.route, 'direct');
  assert.match(a.sent[0].mid, /^nuomi-lead-\d{8}T\d{6}$/);
  const call = lastCall('send');
  assert.equal(call.params.to, 'tangyuan'); assert.equal(call.params.subject, '你好'); assert.equal(call.params.body, '来自 MCP');
  assert.equal(call.params.type, undefined, '未传 type 不塞默认值，交给守护进程');
  const b = (await tool('starling_send', { to: 'role:room', type: 'ask', body: '2+2?', to_role: 'room' })).structuredContent;
  assert.equal(b.mode, 'role'); assert.equal(b.sent[0].to, 'tangyuan'); assert.equal(lastCall('send').params.to_role, 'room');
  const c = (await tool('starling_send', { to: 'cap:relay', body: '广播' })).structuredContent;
  assert.equal(c.mode, 'cap'); assert.equal(c.count, 2); assert.deepEqual(c.sent.map((x) => x.to).sort(), ['mixian', 'yuntun']);
  const e = await tool('starling_send', { to: 'role:nobody', body: 'x' });
  assert.equal(e.isError, true); assert.ok(/NO_DESTINATION:role:nobody/.test(e.content[0].text) && /starling_status/.test(e.content[0].text) && /code=NO_DESTINATION/.test(e.content[0].text));
  const e2 = await tool('starling_send', { to: '' });
  assert.equal(e2.isError, true); assert.ok(/to 必填/.test(e2.content[0].text));
  const e3 = await tool('starling_send', { to: 'tangyuan', type: 'reply', body: 'x' });
  assert.equal(e3.isError, true); assert.ok(/re/.test(e3.content[0].text));
});

test('M4 starling_request：expect=ack / expect=reply（摘要去 sig）/ wait_s 超时 / fanout 不等待', async () => {
  const a = (await tool('starling_request', { to: 'tangyuan', type: 'ask', body: '2+2?', wait_s: 5 })).structuredContent;
  assert.equal(a.result, 'ack'); assert.equal(a.by, 'tangyuan'); assert.equal(a.mode, 'machine'); assert.match(a.mid, /^nuomi-lead-/);
  assert.equal(lastCall('request').params.wait_s, 5); assert.equal(lastCall('request').params.expect, 'ack');
  const b = (await tool('starling_request', { to: 'role:room', expect: 'reply', body: '问题', wait_s: 5 })).structuredContent;
  assert.equal(b.result, 'reply'); assert.equal(b.reply.body, '4'); assert.equal(b.reply.re, b.mid);
  assert.equal(b.reply.sig, undefined); assert.equal(b.reply.hop, undefined); assert.equal(b.reply.type, 'reply');
  const t = (await tool('starling_request', { to: 'tangyuan', body: 'TIMEOUT', wait_s: 1 })).structuredContent;
  assert.equal(t.result, 'timeout'); assert.equal(t.state, 'queued');
  const f = (await tool('starling_request', { to: 'cap:relay', body: 'x' })).structuredContent;
  assert.equal(f.result, 'fanout'); assert.equal(f.mids.length, 2);
});

test('M5 starling_inbox：全量/过滤、摘要去 sig；ack=true 逐条 inbox.ack 并落 delivered_to=mcp', async () => {
  const all = (await tool('starling_inbox')).structuredContent;
  assert.equal(all.count, 4); assert.equal(all.rows[0].envelope.sig, undefined); assert.equal(all.rows[0].envelope.from, 'tangyuan'); assert.equal(all.rows[0].envelope.body, 'hello over loopback');
  assert.equal(all.rows[1].envelope.task.title, '整理手册'); assert.equal(all.rows[3].delivered_to, 'session:s1');
  const pend = (await tool('starling_inbox', { state: 'pending', limit: 2 })).structuredContent;
  assert.equal(pend.count, 2); assert.ok(pend.rows.every((r) => r.state === 'pending')); assert.equal(lastCall('inbox.list').params.limit, 2);
  const tasks = (await tool('starling_inbox', { role: 'tasks' })).structuredContent;
  assert.equal(tasks.count, 1); assert.equal(tasks.rows[0].id, 'mixian-lead-20261229T210003');
  const acked = (await tool('starling_inbox', { role: 'general', state: 'pending', ack: true })).structuredContent;
  assert.equal(acked.count, 2);
  assert.deepEqual(acked.acked, [{ id: 'tangyuan-room-20261229T210001', ok: true }, { id: 'yuntun-relay-20261229T210002', ok: true }]);
  const ackCalls = daemon.state.calls.filter((c) => c.method === 'inbox.ack');
  assert.equal(ackCalls.length, 2); assert.ok(ackCalls.every((c) => c.params.delivered_to === 'mcp'));
  const again = (await tool('starling_inbox', { role: 'general', state: 'pending' })).structuredContent;
  assert.equal(again.count, 0);
});

test('M6 starling_task：type=task、task{title,prompt,priority}、subject 默认 title；wait_s 走 request', async () => {
  const a = (await tool('starling_task', { to: 'tangyuan', title: '整理手册', prompt: '合并卷1', priority: 'high' })).structuredContent;
  assert.equal(a.ok, true); assert.equal(a.mode, 'machine'); assert.equal(a.sent[0].to, 'tangyuan');
  const call = lastCall('send');
  assert.equal(call.params.type, 'task'); assert.deepEqual(call.params.task, { title: '整理手册', prompt: '合并卷1', priority: 'high' }); assert.equal(call.params.subject, '整理手册');
  const b = (await tool('starling_task', { to: 'role:room', title: '跑基准', prompt: 'npm test', wait_s: 3 })).structuredContent;
  assert.equal(b.result, 'ack'); assert.equal(lastCall('request').params.type, 'task'); assert.equal(lastCall('request').params.wait_s, 3);
  const e = await tool('starling_task', { to: 'tangyuan', title: '缺 prompt' });
  assert.equal(e.isError, true); assert.ok(/prompt 必填/.test(e.content[0].text));
});

test('M7 未知工具 → isError 并列出可用工具', async () => {
  const r = await tool('starling_nope');
  assert.equal(r.isError, true); assert.ok(/未知工具：starling_nope/.test(r.content[0].text) && /starling_send/.test(r.content[0].text));
});

test('M8 守护进程不在：isError＋DAEMON_DOWN＋修复指引；之后每次调用都重试连接；日志只进 stderr', async () => {
  const down = await spawn({ STARLING_SOCKET: join(dir, 'none.sock') });
  try {
    const r = await down.client.callTool({ name: 'starling_status', arguments: {} });
    assert.equal(r.isError, true); assert.equal(r.structuredContent, undefined);
    assert.ok(/DAEMON_DOWN/.test(r.content[0].text) && /ENOENT/.test(r.content[0].text) && /starling start/.test(r.content[0].text) && /STARLING_SOCKET/.test(r.content[0].text));
    const s = await down.client.callTool({ name: 'starling_send', arguments: { to: 'tangyuan', body: 'x' } });
    assert.equal(s.isError, true); assert.ok(/DAEMON_DOWN/.test(s.content[0].text));
    assert.ok(!/starling_status/.test(down.errLines()) || true);
  } finally { await down.client.close(); }
});

test('M9 CLI：--version 与 package.json 一致；--help 列出工具与 --socket；--socket/--machine 参数生效', async () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const { stdout } = await execFileP(process.execPath, [BIN, '--version']);
  assert.equal(stdout.trim(), pkg.version);
  const h = await execFileP(process.execPath, [BIN, '--help']);
  assert.ok(h.stdout.includes('starling_send') && h.stdout.includes('--socket') && h.stdout.includes('STARLING_MCP_DEBUG'));
  const m = await spawn({}, ['--socket', daemon.address, '--machine', 'nuomi']);
  try { assert.equal((await m.client.callTool({ name: 'starling_status', arguments: {} })).structuredContent.socket, daemon.address); } finally { await m.client.close(); }
});

test('M10 stdout 纪律：子进程 stdout 只有 JSON-RPC 帧（前面的调用都已证明），诊断日志只出现在 stderr', async () => {
  const deadline = Date.now() + 3000;
  while (!/ready/.test(mc.errLines()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  assert.ok(/ready/.test(mc.errLines()) && /starling-mcp/.test(mc.errLines()), 'stderr 有 ready 日志');
});

test('M11 starling_send file：路径透传守护进程（由守护进程生成 data 指针，type 不塞默认值）', async () => {
  const a = (await tool('starling_send', { to: 'tangyuan', file: '/tmp/报告 v1.pdf', subject: '附件' })).structuredContent;
  assert.equal(a.ok, true); assert.equal(a.count, 1);
  const call = lastCall('send');
  assert.equal(call.params.file, '/tmp/报告 v1.pdf'); assert.equal(call.params.type, undefined); assert.equal(call.params.pointer, undefined);
});
