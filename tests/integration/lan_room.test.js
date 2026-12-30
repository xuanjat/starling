import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { cleanup, ident, peerEntry, startNode, waitUntil, waitFor, freePort, writePeers } from './harness.js';

const nodes = [];
after(async () => { for (const n of nodes.reverse()) await n?.stop(); cleanup(); });

// T11 LAN 发现：对端地址未知，仅凭多播信标（签名）补全地址后直连送达
test('T11 LAN 发现：信标签名→peers 表补地址→直连送达', async () => {
  const base = mkdtempSync(join(tmpdir(), 'starling-lan-'));
  const A = ident('nuomi'), B = ident('tangyuan');
  writePeers(A.home, { tangyuan: peerEntry({ pubkey: B.pubkey, roles: ['lead'] }) }); writePeers(B.home, { nuomi: peerEntry({ pubkey: A.pubkey, roles: ['lead'] }) });
  const pa = await freePort(), pb = await freePort();
  const discovery = { enabled: true, intervalS: 1, interfaces: ['lo'], mcastIf: '127.0.0.1' };
  const b = await startNode({ name: 'tangyuan', port: pb, home: B.home, discovery }); nodes.push(b);
  const a = await startNode({ name: 'nuomi', port: pa, home: A.home, discovery }); nodes.push(a);
  {
    await waitFor(a, 'lan.beacon', 6000, (i) => i.machine === 'tangyuan');
    const peer = a.store.peerGet('tangyuan');
    assert.equal(peer.addresses[0], 'tcp://127.0.0.1:' + pb, '信标补全的地址应为对端实际端口');
    const r = a.send({ to: 'tangyuan', type: 'note', subject: 'LAN 发现后直连', body: 'hello over LAN' });
    await waitUntil(() => b.store.inboxList({ limit: 10 }).some((x) => x.envelope.subject === 'LAN 发现后直连'), 6000, 50, 'B 收到');
    assert.equal(a.store.bundleGet(r.mid).state, 'custody');
  }
});

// T11b 主动扫描兜底（多播被防火墙拦时）：只配一个单机条目，握手探测→补地址→直连送达
test('T11b LAN 扫描：握手探测补地址→直连送达', async () => {
  const A = ident('nuomi'), B = ident('tangyuan');
  writePeers(A.home, { tangyuan: peerEntry({ pubkey: B.pubkey, roles: ['lead'] }) }); writePeers(B.home, { nuomi: peerEntry({ pubkey: A.pubkey, roles: ['lead'] }) });
  const pa = await freePort(), pb = await freePort();
  const b = await startNode({ name: 'tangyuan', port: pb, home: B.home }); nodes.push(b);
  const a = await startNode({ name: 'nuomi', port: pa, home: A.home, discovery: { enabled: false, scan: ['127.0.0.1'], scanPort: pb, scanIntervalS: 3600 } }); nodes.push(a);
  await waitFor(a, 'lan.beacon', 8000, (i) => i.machine === 'tangyuan');
  const peer = a.store.peerGet('tangyuan');
  assert.equal(peer.addresses[0], 'tcp://127.0.0.1:' + pb);
  const r = a.send({ to: 'tangyuan', type: 'note', subject: '扫描后直连', body: 'hello' });
  await waitUntil(() => b.store.inboxList({ limit: 10 }).some((x) => x.envelope.subject === '扫描后直连'), 6000, 50, 'B 收到');
  assert.equal(a.store.bundleGet(r.mid).state, 'custody');
});

// T-room 房间镜像兜底：双方互不知地址，仅共享一个同步文件夹；ask 经文件夹送达，ack 经同一文件夹回程
test('T-room 房间镜像兜底：无地址→落盘同步夹→对端扫描入箱→ack 回程→acked', async () => {
  const base = mkdtempSync(join(tmpdir(), 'starling-room-'));
  const shared = join(base, 'sync');
  const A = ident('nuomi'), B = ident('tangyuan');
  writePeers(A.home, { tangyuan: peerEntry({ pubkey: B.pubkey, roles: ['lead'] }) }); writePeers(B.home, { nuomi: peerEntry({ pubkey: A.pubkey, roles: ['lead'] }) });
  const pa = await freePort(), pb = await freePort();
  const room = { mirrorDir: shared };
  const b = await startNode({ name: 'tangyuan', port: pb, home: B.home, room }); nodes.push(b);
  const a = await startNode({ name: 'nuomi', port: pa, home: A.home, room }); nodes.push(a);
  {
    const r = a.send({ to: 'tangyuan', type: 'ask', subject: '慢速链路', body: '经同步文件夹' });
    await waitUntil(() => a.store.bundleGet(r.mid)?.state === 'custody', 4000, 30, 'A 落盘');
    assert.ok(existsSync(join(shared, 'tangyuan', 'inbox', r.mid + '.json')), '对端收件目录应有机器记录');
    assert.ok(existsSync(join(shared, 'tangyuan', 'inbox', r.mid + '.md')), '应有 人读 .md');
    await b.sweep();
    const row = b.store.inboxList({ limit: 10 }).find((x) => x.envelope.mid === r.mid);
    assert.ok(row, 'B 扫描后应入箱');
    assert.equal(row.envelope.subject, '慢速链路');
    assert.deepEqual(readdirSync(join(shared, 'tangyuan', 'done')), [r.mid + '.json'], '已处理记录移入 done');
    assert.ok(b.confirmDelivered(r.mid, 'session:s1'), 'B 确认');
    await waitUntil(() => b.store.bundleList({ state: 'done', limit: 10 }).some((x) => x.type === 'ack' && x.envelope.re === r.mid), 4000, 30, 'B 的 ack 经房间落盘（ack 类型 custody 即终态 done）');
    assert.ok(existsSync(join(shared, 'nuomi', 'inbox')), 'ack 应写入发方目录');
    await a.sweep();
    await waitUntil(() => a.store.bundleGet(r.mid)?.state === 'acked', 4000, 30, 'A 收到回程 ack');
    assert.equal(a.store.bundleGet(r.mid).ack_by, 'tangyuan');
  }
});