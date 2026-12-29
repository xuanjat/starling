import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { cleanup, freePort, ident, peerEntry, startNode, waitFor, waitUntil, fakeAdapter, writePeers } from './harness.js';

let A, B, R, idA, idB, idR, pA, pB, pR;
before(async () => {
  idA = ident('nuomi'); idB = ident('tangyuan'); idR = ident('yuntun'); pA = await freePort(); pB = await freePort(); pR = await freePort();
  const addrR = ['tcp://127.0.0.1:' + pR];
  // A 只知道中继 R 的地址；B 的地址未知，但 B 的 relay=[R]
  writePeers(idA.home, { yuntun: peerEntry({ pubkey: idR.pubkey, addresses: addrR, caps: ['relay'] }), tangyuan: peerEntry({ pubkey: idB.pubkey, addresses: [], relay: ['yuntun'], roles: ['room'] }) });
  A = await startNode({ name: 'nuomi', port: pA, home: idA.home, relayClients: ['yuntun'] });
  // B 只知道 R；作为中继客户端常驻连接 R
  writePeers(idB.home, { yuntun: peerEntry({ pubkey: idR.pubkey, addresses: addrR, caps: ['relay'] }), nuomi: peerEntry({ pubkey: idA.pubkey, addresses: [], relay: ['yuntun'], roles: ['lead'] }) });
  B = await startNode({ name: 'tangyuan', role: 'room', port: pB, home: idB.home, relayClients: ['yuntun'] });
  // R 知道 A、B 的公钥（白名单），但不知道它们的地址
  writePeers(idR.home, { nuomi: peerEntry({ pubkey: idA.pubkey }), tangyuan: peerEntry({ pubkey: idB.pubkey }) });
  R = await startNode({ name: 'yuntun', role: 'relay', port: pR, home: idR.home, relay: true });
  await waitFor(A, 'link.up', 8000, (m) => m === 'yuntun');
  await waitFor(B, 'link.up', 8000, (m) => m === 'yuntun');
});
after(async () => { await A?.stop(); await B?.stop(); await R?.stop(); cleanup(); });

test('T7 中继：A→B 无直连地址，经 R 存储转发送达并回 ack', async () => {
  const adB = fakeAdapter('ad-b'); B.registerAdapter(adB);
  const r = A.send({ to: 'tangyuan', type: 'task', subject: 'T7 中继任务', task: { title: '整理房间', prompt: '请把 inbox 归档' } });
  const st = A.store.bundleGet(r.mid);
  const [env] = await waitFor(B, 'inbound', 15000, (e) => e.mid === r.mid);
  assert.equal(env.type, 'task');
  await waitUntil(() => A.store.bundleGet(r.mid)?.state === 'custody', 5000, 30, 'A custody by relay');
  assert.equal(A.store.bundleGet(r.mid).custody_by, 'yuntun');
  await waitUntil(() => R.store.bundleGet(r.mid)?.state === 'custody', 5000, 30, 'R custody');
  assert.equal(R.store.bundleGet(r.mid).state, 'custody', 'R 转发后持有 custody');
  assert.equal(adB.got[0]?.action, 'create_session', 'task 且无绑定 → 建会话动作');
  B.confirmDelivered(r.mid, 'session:new-1');
  await waitFor(A, 'ack', 10000, (mid) => mid === r.mid);
  assert.equal(A.store.bundleGet(r.mid).state, 'acked');
  await waitUntil(() => R.store.bundleGet(r.mid)?.state === 'done', 5000, 30, 'R copy done after ack witnessed');
  const ackRow = A.store.eventTail(50).some((e) => e.kind === 'inbox.ack');
  assert.ok(ackRow);
});

test('T7b 中继拒绝：非中继节点收到非本机信封 → NO_RELAY，发端退避而非丢失', async () => {
  const link = A.links.up('yuntun');
  // 伪造：A 直接向 R 发一条 from=A 但 to=nuomi（R 会转给自己）——改为：A 向 B 直连不存在，故用 B→A 路径检查 NO_RELAY：A 节点（非 relay）收到 to≠nuomi 的信封应拒绝
  const env = A.store.bundleList({ limit: 1 })[0]?.envelope;
  // 直接调用 A 的入站处理：通过 R 把 from=R 的伪造信封发给 A（R 非白名单内的 from? R 在白名单）——用 R 的签名身份构造 to=tangyuan 的信封交给 A
  const { makeEnvelope, signEnvelope } = await import('../../packages/core/src/envelope.js');
  const { MidAllocator } = await import('../../packages/core/src/envelope.js');
  const forged = signEnvelope(makeEnvelope({ from: 'yuntun', role: 'relay', to: 'tangyuan', to_role: 'general', type: 'note', subject: 'relay-probe', body: 'should be refused by nuomi' }, new MidAllocator('Asia/Shanghai')), R.identity);
  const linkRA = R.links.up('nuomi');
  assert.ok(linkRA, 'R→A link exists (A dialed R)');
  const resp = await new Promise((res) => { const orig = R.custodyWaiters; R.custodyWaiters.set(forged.mid, { resolve: res }); linkRA.send({ op: 'bundle', envelope: forged, via: 'direct', final_to: 'nuomi' }); setTimeout(() => res(null), 3000); });
  assert.equal(resp?.accepted, false); assert.equal(resp?.error, 'NO_RELAY');
  const ev = A.store.eventTail(20).find((e) => e.kind === 'reject' && e.detail.reason === 'NO_RELAY');
  assert.ok(ev, 'A 记录 reject 事件');
});

test('T8 决策器：role: 寻址选 last_seen 最新的同角色节点；unknown role 报 NO_DESTINATION', async () => {
  const r = A.send({ to: 'role:room', type: 'note', subject: 'T8 role 寻址', body: 'to the room role' });
  assert.equal(r.to, 'tangyuan');
  const [env] = await waitFor(B, 'inbound', 15000, (e) => e.mid === r.mid);
  assert.equal(env.to, 'tangyuan'); assert.equal(env.to_role, 'general');
  assert.throws(() => A.send({ to: 'role:nobody', type: 'note', body: 'x' }), /NO_DESTINATION/);
  B.confirmDelivered(env.mid, 'session:s-role');
});

test('T9 节点卡：card_sync 后双方 peers 表获得对端地址/能力', async () => {
  const { link } = { link: A.links.up('yuntun') };
  link.send({ op: 'card_sync', card: A.card() });
  await waitUntil(() => R.store.peerGet('nuomi')?.source === 'card', 5000, 50, 'R learns A card');
  const pc = R.store.peerGet('nuomi');
  assert.ok(pc.addresses.some((a) => a.endsWith(':' + pA)));
  assert.ok(pc.caps.includes('sessions'));
  const ev = R.store.eventTail(20).some((e) => e.kind === 'card.updated');
  assert.ok(ev);
});