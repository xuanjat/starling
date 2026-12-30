import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, freePort, ident, peerEntry, startNode, waitFor, waitUntil, fakeAdapter, writePeers } from './harness.js';

// T14（D-043）兜底中继：目的地无地址、无人指名中继 → 自动用已连上且节点卡声明 relay 的对端。
// T15（D-042）限流 deferred 的信件在 deferredRetryS 后自动二次分发。
let A, B, R, idA, idB, idR;
before(async () => {
  idA = ident('tangyuan'); idB = ident('fantuan'); idR = ident('nuomi');
  const pA = await freePort(), pB = await freePort(), pR = await freePort();
  const addrR = ['tcp://127.0.0.1:' + pR];
  // A：只知道中继 R（声明 relay），不知道 fantuan 地址，peers 里没有 relay 字段，也没有 relayClients；靠 persistentPeers 与 R 常连
  writePeers(idA.home, { nuomi: peerEntry({ pubkey: idR.pubkey, addresses: addrR, caps: ['relay'], roles: ['lead'] }), fantuan: peerEntry({ pubkey: idB.pubkey, addresses: [], roles: ['provider'] }) });
  A = await startNode({ name: 'tangyuan', role: 'diplomat', port: pA, home: idA.home, cfg: { persistentPeers: ['nuomi'] } });
  writePeers(idB.home, { nuomi: peerEntry({ pubkey: idR.pubkey, addresses: addrR, caps: ['relay'], roles: ['lead'] }), tangyuan: peerEntry({ pubkey: idA.pubkey, addresses: [], relay: ['nuomi'], roles: ['diplomat'] }) });
  B = await startNode({ name: 'fantuan', role: 'provider', port: pB, home: idB.home, relayClients: ['nuomi'] });
  writePeers(idR.home, { tangyuan: peerEntry({ pubkey: idA.pubkey }), fantuan: peerEntry({ pubkey: idB.pubkey }) });
  R = await startNode({ name: 'nuomi', role: 'lead', port: pR, home: idR.home, relay: true });
  await waitFor(A, 'link.up', 8000, (m) => m === 'nuomi');
  await waitFor(B, 'link.up', 8000, (m) => m === 'nuomi');
});
after(async () => { await A?.stop(); await B?.stop(); await R?.stop(); cleanup(); });

test('T14 兜底中继：无 relay 字段、无 relayClients 时经已连上的 relay 对端送达', async () => {
  const adB = fakeAdapter('ad-b'); B.registerAdapter(adB);
  const r = A.send({ to: 'fantuan', type: 'note', subject: 'T14 兜底中继', body: 'no explicit relay' });
  // route 在 drain 时才写入（send 后立即读为 null），故以 custody_by 与事件断言
  const [env] = await waitFor(B, 'inbound', 15000, (e) => e.mid === r.mid);
  assert.equal(env.subject, 'T14 兜底中继');
  await waitUntil(() => A.store.bundleGet(r.mid)?.state === 'custody', 5000, 30, 'A custody by fallback relay');
  assert.equal(A.store.bundleGet(r.mid).custody_by, 'nuomi');
  assert.equal(A.store.bundleGet(r.mid).route, 'relay');
  assert.ok(A.store.eventTail(30).some((e) => e.kind === 'route.fallback_relay' && e.detail?.to === 'fantuan' && e.detail?.relay === 'nuomi'), '记 route.fallback_relay 事件');
  B.confirmDelivered(r.mid, 'session:t14');
  await waitUntil(() => A.store.bundleGet(r.mid)?.state === 'acked', 8000, 30, 'ack 经中继回流');
});

test('T15 deferred 自动重试：限流挡下的第二条在 deferredRetryS 后二次分发', async () => {
  const adA = fakeAdapter('ad-a'); A.registerAdapter(adA);
  A.bind({ role: 't15', adapter: adA, sessionId: 's-t15', push: true });
  const sendTwo = () => { B.send({ to: 'tangyuan', type: 'note', to_role: 't15', subject: 'T15 a', body: 'a' }); B.send({ to: 'tangyuan', type: 'note', to_role: 't15', subject: 'T15 b', body: 'b' }); };
  // 临时把 A 的限流压到 1 条/分钟，retry 窗口 0 s
  const savedRate = A.cfg.limits.ratePerMinute, savedRetry = A.cfg.limits.deferredRetryS;
  A.cfg.limits.ratePerMinute = 1; A.cfg.limits.deferredRetryS = 0; A.rate.clear();
  sendTwo();
  await waitUntil(() => adA.got.length === 1, 8000, 30, '第一条被推送');
  await waitUntil(() => A.store.inboxList({ state: 'deferred', role: 't15' }).length === 1, 8000, 30, '第二条被限流挡下');
  await sleepMs(50);
  A.cfg.limits.ratePerMinute = savedRate; A.rate.clear(); // 模拟 60 s 限流窗口已过去（retry 本身仍受同一限流约束，否则会无限打转）
  await A.sweep(); // 巡检把 deferred 回到 pending 再分发
  await waitUntil(() => adA.got.length === 2, 5000, 30, '第二条二次分发');
  assert.ok(A.store.eventTail(20).some((e) => e.kind === 'dispatch.retry'), '记 dispatch.retry 事件');
  assert.equal(A.store.inboxList({ state: 'deferred', role: 't15' }).length, 0);
  A.cfg.limits.deferredRetryS = savedRetry;
});
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
