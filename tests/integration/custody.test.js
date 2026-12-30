import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { cleanup, freePort, ident, peerEntry, startNode, waitFor, waitUntil, writePeers } from './harness.js';

// T13：目的地本人已 custody 的信封，custody 超时后不得重发（D-022；只有中继/房间代持才改路）
let A, B, idA, idB, portA, portB;
before(async () => {
  idA = ident('nuomi'); idB = ident('tangyuan'); portA = await freePort(); portB = await freePort();
  writePeers(idA.home, { tangyuan: peerEntry({ pubkey: idB.pubkey, addresses: ['tcp://127.0.0.1:' + portB], roles: ['room'] }) });
  writePeers(idB.home, { nuomi: peerEntry({ pubkey: idA.pubkey, addresses: ['tcp://127.0.0.1:' + portA], roles: ['lead'] }) });
  A = await startNode({ name: 'nuomi', role: 'lead', port: portA, home: idA.home, cfg: { custodyTimeoutS: 1 } });
  B = await startNode({ name: 'tangyuan', role: 'room', port: portB, home: idB.home });
});
after(async () => { await A?.stop(); await B?.stop(); cleanup(); });

test('T13 直达 custody 不因超时重发；custody.timeout 事件不出现', async () => {
  const sent = await A.send({ to: 'tangyuan', type: 'note', subject: 'T13', body: 'custody 留存' });
  await waitUntil(() => A.store.bundleGet(sent.mid)?.state === 'custody', 6000, 40, 'A custody');
  const row = A.store.bundleGet(sent.mid);
  assert.equal(row.custody_by, 'tangyuan');
  await new Promise((r) => setTimeout(r, 1300));
  await A.sweep();
  const after = A.store.bundleGet(sent.mid);
  assert.equal(after.state, 'custody', '目的地本人已持久收件，不应回到 queued');
  assert.equal(A.store.eventTail(50).some((e) => e.kind === 'custody.timeout' && e.detail?.mid === sent.mid), false);
  // 对端确认后 ack 回流 → acked
  B.confirmDelivered(sent.mid, 'session:s13');
  await waitUntil(() => A.store.bundleGet(sent.mid)?.state === 'acked', 6000, 40, 'A acked');
});

test('T13b CLI card 只构造节点不拨号：5s 内退出且不产生 link.up 事件', async () => {
  const run = promisify(execFile);
  const before = A.store.eventTail(200).filter((e) => e.kind === 'link.up').length;
  const { stdout } = await run(process.execPath, [new URL('../../packages/daemon/bin/starling.js', import.meta.url).pathname, 'card', '--machine', 'nuomi'], { env: { ...process.env, STARLING_HOME: idA.home }, timeout: 5000 });
  const card = JSON.parse(stdout);
  assert.equal(card.machine, 'nuomi');
  const after = A.store.eventTail(200).filter((e) => e.kind === 'link.up').length;
  assert.equal(after, before, 'card 子命令不得触发拨号');
});
