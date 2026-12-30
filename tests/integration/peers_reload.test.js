import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, freePort, ident, peerEntry, startNode, waitFor, waitUntil, writePeers } from './harness.js';

// T13（D-045）：接收方白名单在运行中补入发送方 pubkey，无需重启即可收件。
// 复现 2026-12-30 饭团拒收汤圆两封中继信（UNKNOWN_PEER）——守护进程启动早于 peers --add。
let A, B, idA, idB, portA;
before(async () => {
  idA = ident('fantuan', {}); idB = ident('tangyuan'); portA = await freePort();
  writePeers(idB.home, { fantuan: peerEntry({ pubkey: idA.pubkey, addresses: ['tcp://127.0.0.1:' + portA], roles: ['provider'] }) });
  A = await startNode({ name: 'fantuan', role: 'provider', port: portA, home: idA.home });
  B = await startNode({ name: 'tangyuan', role: 'diplomat', port: await freePort(), home: idB.home });
});
after(async () => { await A?.stop(); await B?.stop(); cleanup(); });

test('T13 peers.json 热加载：未知对端被拒 → 补白名单后 10 s 内自动收件，不重启', async () => {
  const r = B.send({ to: 'fantuan', type: 'note', subject: 'T13 热加载', body: 'before whitelist' });
  assert.equal(r.state, 'queued');
  await waitUntil(() => B.store.bundleGet(r.mid)?.attempts >= 1, 8000, 50, 'B 至少失败一次');
  assert.equal(B.store.bundleGet(r.mid).last_error, 'HANDSHAKE_REJECTED:UNKNOWN_PEER', '握手层被拒（A 白名单无 tangyuan）');
  const startedAt = A.started;
  writePeers(idA.home, { tangyuan: peerEntry({ pubkey: idB.pubkey, addresses: [], roles: ['diplomat'], caps: ['sessions.deliver'] }) });
  await waitUntil(() => A.cfg.peers.tangyuan?.pubkey === idB.pubkey, 15_000, 100, 'A 热加载 peers.json');
  await waitFor(A, 'inbound', 45_000, (env) => env.mid === r.mid); // B 按退避重试（5 s→15 s→1 min）
  assert.equal(A.started, startedAt, 'A 未重启');
  assert.equal(A.store.inboxGet(r.mid).state, 'pending');
  assert.equal(A.cfg.peers.tangyuan.pubkey, idB.pubkey, 'cfg.peers 已被热替换');
  assert.ok(A.store.eventTail(20).some((e) => e.kind === 'peers.reload'), '记 peers.reload 事件');
  await waitUntil(() => ['custody', 'acked'].includes(B.store.bundleGet(r.mid)?.state), 5000, 30, 'B 得到 custody');
  // 第二封：新对端已在表内，直接送达
  const r2 = B.send({ to: 'fantuan', type: 'note', subject: 'T13 第二封', body: 'after whitelist' });
  await waitFor(A, 'inbound', 8000, (env) => env.mid === r2.mid);
  assert.equal(A.store.inboxGet(r2.mid).state, 'pending');
});
