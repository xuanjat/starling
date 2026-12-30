// experiments/run.mjs — Starling 实验套件。用法：node experiments/run.mjs loopback|wan|all
// 每个实验独立 try/catch，结果写 experiments/results/<name>.csv；行内数字均为本机实测。
import { loadOrCreateIdentity } from '../packages/core/src/identity.js';
import { BACKOFF_MS, chooseRoute, estimateEta, nextWindowMs, resolveDestination, withinWindow } from '../packages/core/src/router.js';
import { Link } from '../packages/daemon/src/link.js';
import { Discovery } from '../packages/daemon/src/discovery.js';
import { pair, freePort, ident, peerEntry, startNode, writePeers, waitFor, waitUntil, sleep, now, writeCsv, makeFile, stats, stopAll, cleanup, tempDir, rm } from './lib.mjs';
import { join } from 'node:path';
import { randomBytes, sign, verify, generateKeyPairSync, diffieHellman, hkdfSync, createCipheriv, createDecipheriv, createHash } from 'node:crypto';

const which = process.argv[2] || 'all';
const log = (...a) => console.error(new Date().toISOString().slice(11, 19), ...a);

async function e1_latency() {
  const { A, B } = await pair(); const dir = tempDir('starling-e1-'); const rows = [];
  try {
    const readyAt = new Map(); B.on('payload.ready', (ev) => readyAt.set(ev.mid, { at: now(), ev }));
    for (const bytes of [64, 512, 2048]) {
      const body = 'x'.repeat(bytes);
      for (let i = 0; i < 100; i++) {
        const t0 = now(); const r = A.send({ to: 'a30', type: 'note', subject: 'E1', body });
        await waitFor(A, 'custody', 5000, (m) => m === r.mid);
        rows.push({ kind: 'message', bytes, rep: i, e2e_ms: +(now() - t0).toFixed(3), pull_ms: '', sha_ok: '' });
      }
    }
    for (const bytes of [16384, 65536, 262144, 1048576, 4194304, 16777216]) {
      const f = makeFile(bytes, dir);
      for (let i = 0; i < 5; i++) {
        const t0 = now(); const r = await A.sendFile({ to: 'a30', file: f.path, subject: 'E1 file' });
        await waitUntil(() => readyAt.has(r.mid), 120000, 5, 'payload.ready ' + r.mid);
        const { at, ev } = readyAt.get(r.mid);
        rows.push({ kind: 'file', bytes, rep: i, e2e_ms: +(at - t0).toFixed(1), pull_ms: ev.ms, sha_ok: ev.sha256 === f.sha256 ? 1 : 0 });
      }
    }
    log('E1 latency rows', rows.length);
    return ['e1_latency_payload.csv', rows];
  } finally { await stopAll(A, B); rm(dir); }
}

async function e2_routes() {
  const rows = [];
  { // direct
    const { A, B } = await pair();
    try { for (let i = 0; i < 100; i++) { const t0 = now(); const r = A.send({ to: 'a30', type: 'note', subject: 'E2', body: 'x'.repeat(512) }); await waitFor(A, 'custody', 5000, (m) => m === r.mid); const tc = now(); rows.push({ route: 'direct', rep: i, custody_ms: +(tc - t0).toFixed(3), e2e_ack_ms: '' }); } }
    finally { await stopAll(A, B); }
  }
  { // relay (A 只知 R；B 只知 R；R 白名单知 A/B)
    const idA = ident('nuomi'); const idB = ident('tangyuan'); const idR = ident('yuntun'); const pA = await freePort(); const pB = await freePort(); const pR = await freePort();
    const addrR = ['tcp://127.0.0.1:' + pR];
    writePeers(idA.home, { yuntun: peerEntry({ pubkey: idR.pubkey, addresses: addrR, caps: ['relay'] }), tangyuan: peerEntry({ pubkey: idB.pubkey, addresses: [], relay: ['yuntun'], roles: ['room'] }) });
    const A = await startNode({ name: 'nuomi', port: pA, home: idA.home, relayClients: ['yuntun'] });
    writePeers(idB.home, { yuntun: peerEntry({ pubkey: idR.pubkey, addresses: addrR, caps: ['relay'] }), nuomi: peerEntry({ pubkey: idA.pubkey, addresses: [], relay: ['yuntun'], roles: ['lead'] }) });
    const B = await startNode({ name: 'tangyuan', role: 'room', port: pB, home: idB.home, relayClients: ['yuntun'] });
    writePeers(idR.home, { nuomi: peerEntry({ pubkey: idA.pubkey }), tangyuan: peerEntry({ pubkey: idB.pubkey }) });
    const R = await startNode({ name: 'yuntun', role: 'relay', port: pR, home: idR.home, relay: true });
    try {
      await waitFor(A, 'link.up', 8000, (m) => m === 'yuntun'); await waitFor(B, 'link.up', 8000, (m) => m === 'yuntun');
      const ackAt = new Map(); A.on('ack', (m) => ackAt.set(m, now())); // 先挂监听再发：custody 与 ack 可能同段到达（H-250）
      B.on('inbound', (env) => { try { B.confirmDelivered(env.mid, 'session:x'); } catch {} });
      for (let i = 0; i < 100; i++) { const t0 = now(); const r = A.send({ to: 'tangyuan', type: 'note', subject: 'E2', body: 'x'.repeat(512) }); await waitFor(A, 'custody', 10000, (m) => m === r.mid); const tc = now(); await waitUntil(() => ackAt.has(r.mid), 10000, 2, 'ack ' + r.mid); rows.push({ route: 'relay', rep: i, custody_ms: +(tc - t0).toFixed(3), e2e_ack_ms: +(ackAt.get(r.mid) - t0).toFixed(3) }); }
    } finally { await stopAll(A, B, R); }
  }
  { // direct with ack (for e2e_ack comparison)
    const { A, B } = await pair();
    try { const ackAt = new Map(); A.on('ack', (m) => ackAt.set(m, now())); B.on('inbound', (env) => { try { B.confirmDelivered(env.mid, 'session:x'); } catch {} }); for (let i = 0; i < 100; i++) { const t0 = now(); const r = A.send({ to: 'a30', type: 'note', subject: 'E2', body: 'x'.repeat(512) }); await waitFor(A, 'custody', 5000, (m) => m === r.mid); const tc = now(); await waitUntil(() => ackAt.has(r.mid), 5000, 2, 'ack ' + r.mid); rows.push({ route: 'direct+ack', rep: i, custody_ms: +(tc - t0).toFixed(3), e2e_ack_ms: +(ackAt.get(r.mid) - t0).toFixed(3) }); } }
    finally { await stopAll(A, B); }
  }
  { // room fallback：B 地址不可达（闭端口），attempts≥3 后改走房间镜像；再由 B sweep 取件
    const dir = tempDir('starling-e2-room-');
    const idA = ident('nuomi'); const idB = ident('a30'); const pA = await freePort(); const pB = await freePort(); const pClosed = await freePort();
    writePeers(idA.home, { a30: peerEntry({ pubkey: idB.pubkey, addresses: ['tcp://127.0.0.1:' + pClosed], roles: ['compute'] }) });
    writePeers(idB.home, { nuomi: peerEntry({ pubkey: idA.pubkey, addresses: ['tcp://127.0.0.1:' + pA], roles: ['lead'] }) });
    const A = await startNode({ name: 'nuomi', port: pA, home: idA.home, room: { mirrorDir: dir } });
    const B = await startNode({ name: 'a30', role: 'compute', port: pB, home: idB.home, room: { mirrorDir: dir } });
    try {
      const sent = []; const t0w = Date.now(); // 房间路径时延用墙钟：room.put 事件 ts 是 Date.now()（events 表），不能与 hrtime 混算
      for (let i = 0; i < 20; i++) sent.push(A.send({ to: 'a30', type: 'note', subject: 'E2 room', body: 'x'.repeat(512) }));
      const tCustody = new Map();
      await waitUntil(() => sent.every((s) => A.store.bundleGet(s.mid)?.state === 'custody'), 60000, 100, 'all room custody');
      for (const s of sent) { const ev = A.store.eventTail(200).filter((e) => e.kind === 'room.put' && e.detail?.mid === s.mid).at(-1); tCustody.set(s.mid, ev ? ev.ts - t0w : NaN); }
      const t1 = now(); await B.sweep(); const sweepMs = +(now() - t1).toFixed(1);
      await waitUntil(() => B.store.inboxCounts().pending + (B.store.inboxCounts().delivered || 0) >= 20, 5000, 50, 'B inbox 20');
      const tDeliver = Date.now() - t0w; // 发送→接收方收件箱可见（含 3 次退避后才改走房间的等待）
      sent.forEach((s, i) => rows.push({ route: 'room', rep: i, custody_ms: +(tCustody.get(s.mid)).toFixed(0), e2e_ack_ms: tDeliver, sweep_ms: sweepMs }));
    } finally { await stopAll(A, B); rm(dir); }
  }
  log('E2 routes rows', rows.length);
  return ['e2_routes.csv', rows];
}

async function e3_offline() {
  const rows = [];
  for (const mode of ['backoff-only', 'link-triggered']) for (const outageS of [5, 15, 30, 60]) {
    const idA = ident('nuomi'); const idB = ident('a30'); const pA = await freePort(); const pB = await freePort();
    writePeers(idA.home, { a30: peerEntry({ pubkey: idB.pubkey, addresses: ['tcp://127.0.0.1:' + pB], roles: ['compute'] }) });
    writePeers(idB.home, { nuomi: peerEntry({ pubkey: idA.pubkey, addresses: ['tcp://127.0.0.1:' + pA], roles: ['lead'] }) });
    const A = await startNode({ name: 'nuomi', port: pA, home: idA.home });
    const bOpts = mode === 'link-triggered' ? { cfg: { persistentPeers: ['nuomi'] } } : {};
    let B = await startNode({ name: 'a30', role: 'compute', port: pB, home: idB.home, ...bOpts });
    const warm = A.send({ to: 'a30', type: 'note', subject: 'E3 warm', body: 'x' }); await waitFor(A, 'custody', 8000, (m) => m === warm.mid);
    await B.stop(); await sleep(1000); // 链路断开被判离线
    const tSend = now(); const sent = [];
    for (let i = 0; i < 20; i++) sent.push(A.send({ to: 'a30', type: 'note', subject: 'E3 offline ' + outageS, body: 'x'.repeat(256) }));
    await sleep(outageS * 1000);
    const tRestart = now(); const tRestartWall = Date.now(); B = await startNode({ name: 'a30', role: 'compute', port: pB, home: idB.home, ...bOpts });
    await waitUntil(() => sent.every((s) => B.store.inboxGet(s.mid)), 200000, 100, 'all delivered after restart');
    const tAll = now();
    const attempts = sent.map((s) => A.store.bundleGet(s.mid)?.attempts ?? 0);
    rows.push({ mode, outage_s: outageS, msgs: 20, restart_to_all_delivered_ms: Math.round(tAll - tRestart), restart_to_first_ms: Math.round((B.store.eventTail(500).filter((e) => e.kind.startsWith('inbox') && e.ts >= tRestartWall - 1).map((e) => e.ts).sort((a, b) => a - b)[0] || tRestartWall) - tRestartWall), attempts_mean: +(attempts.reduce((a, b) => a + b, 0) / attempts.length).toFixed(1), backoff_schedule_s: BACKOFF_MS.slice(0, 4).join('/') });
    log('E3', JSON.stringify(rows.at(-1)));
    await stopAll(A, B);
  }
  { // 双端重启：outage 15s，期间发送端也重启（发件箱持久化）
    const idA = ident('nuomi'); const idB = ident('a30'); const pA = await freePort(); const pB = await freePort();
    writePeers(idA.home, { a30: peerEntry({ pubkey: idB.pubkey, addresses: ['tcp://127.0.0.1:' + pB], roles: ['compute'] }) });
    writePeers(idB.home, { nuomi: peerEntry({ pubkey: idA.pubkey, addresses: ['tcp://127.0.0.1:' + pA], roles: ['lead'] }) });
    let A = await startNode({ name: 'nuomi', port: pA, home: idA.home }); let B = await startNode({ name: 'a30', role: 'compute', port: pB, home: idB.home });
    const warm0 = A.send({ to: 'a30', type: 'note', subject: 'E3 warm both', body: 'x' }); await waitFor(A, 'custody', 8000, (m) => m === warm0.mid);
    await B.stop(); await sleep(1000);
    const sent = []; for (let i = 0; i < 20; i++) sent.push(A.send({ to: 'a30', type: 'note', subject: 'E3 both restart', body: 'x'.repeat(256) }));
    await sleep(3000); await A.stop(); await sleep(12000);
    A = await startNode({ name: 'nuomi', port: pA, home: idA.home });
    const tRestart = now(); B = await startNode({ name: 'a30', role: 'compute', port: pB, home: idB.home });
    await waitUntil(() => sent.every((s) => B.store.inboxGet(s.mid)), 200000, 100, 'all delivered after both restart');
    const tAll = now();
    rows.push({ mode: 'both-restart', outage_s: 15, msgs: 20, restart_to_all_delivered_ms: Math.round(tAll - tRestart), restart_to_first_ms: '', attempts_mean: +(sent.map((s) => A.store.bundleGet(s.mid)?.attempts ?? 0).reduce((a, b) => a + b, 0) / 20).toFixed(1), backoff_schedule_s: 'both-restart' });
    log('E3 both', JSON.stringify(rows.at(-1)));
    await stopAll(A, B);
  }
  return ['e3_offline_tolerance.csv', rows];
}

async function e4_throughput() {
  const { A, B } = await pair(); const rows = [];
  try {
    for (const conc of [1, 8, 32]) {
      const M = 1000; const lat = []; const t0 = now(); let sent = 0;
      while (sent < M) {
        const k = Math.min(conc, M - sent); const pending = [];
        for (let i = 0; i < k; i++) { const s = now(); const r = A.send({ to: 'a30', type: 'note', subject: 'E4', body: 'x'.repeat(256) }); pending.push({ r, s }); }
        await Promise.all(pending.map(({ r }) => waitFor(A, 'custody', 10000, (m) => m === r.mid)));
        for (const { s } of pending) lat.push(now() - s);
        sent += k;
      }
      const total = now() - t0;
      rows.push({ concurrency: conc, msgs: M, total_s: +(total / 1000).toFixed(3), msgs_per_s: Math.round(M / (total / 1000)), lat_p50_ms: +stats(lat).p50.toFixed(3), lat_p95_ms: +stats(lat).p95.toFixed(3), heap_used_mb: +(process.memoryUsage().heapUsed / 1048576).toFixed(1) });
      log('E4', JSON.stringify(rows.at(-1)));
    }
    return ['e4_throughput.csv', rows];
  } finally { await stopAll(A, B); }
}

async function e5_routing_sim() {
  const rows = []; const tz = 'Asia/Shanghai';
  const base = Date.UTC(2026, 11, 29, 16, 0, 0); // 2026-12-30 00:00 +08:00
  const schedule = [{ dow: [1, 2, 3, 4, 5, 6, 7], start: '02:00', end: '04:00', tz }];
  // 场景 A（stable-lan）：局域网对端，全天可拨（02:00–04:00 值守时链路常开，其余时间 90s 内被扫描到），relay 常在线，房间目录可达
  // 场景 B（windowed-remote）：远程桌面机，只在 02:00–04:00 值守窗口内可直达（NAT 后，窗口外不可拨），窗口外只有 relay 可代持（store-and-forward）或房间目录
  const scenarios = ['stable-lan', 'windowed-remote'];
  for (const scenario of scenarios) for (const sticky of [1.5, 1.0]) {
    let current = null; let switches = 0; const perHour = {};
    for (let min = 0; min < 1440; min++) {
      const t = base + min * 60000;
      const linkUp = withinWindow(schedule, t);
      const peer = scenario === 'stable-lan'
        ? { machine: 'a30', schedule, linkUp, online: !linkUp, lastSeenMs: t - 30000, rttMs: 4 }
        : { machine: 'tangyuan', schedule, linkUp, online: false, lastSeenMs: t - 3600_000, rttMs: 40 };
      const cands = scenario === 'stable-lan' || linkUp
        ? [{ kind: 'direct' }, { kind: 'relay', relayUp: true, relayRttMs: 50 }, { kind: 'room' }]
        : [{ kind: 'relay', relayUp: true, relayRttMs: 50 }, { kind: 'room' }];
      const scored = cands.map((c) => ({ ...c, ...estimateEta(c, peer, t) }));
      const pick = chooseRoute(scored, { bytes: 2048, priority: 3, current }, { stickyFactor: sticky });
      if (pick.switched) switches++;
      current = pick.kind;
      const hour = Math.floor(min / 60); perHour[hour] = perHour[hour] || {}; perHour[hour][pick.kind] = (perHour[hour][pick.kind] || 0) + 1;
      if (min % 5 === 0) rows.push({ scenario, sticky_factor: sticky, minute_of_day: min, hour, chosen: pick.kind, eta_ms: Math.round(pick.etaMs), peer_link_up: linkUp ? 1 : 0, next_window_in_min: nextWindowMs(schedule, t) ? Math.round((nextWindowMs(schedule, t) - t) / 60000) : '' });
    }
    rows.push({ scenario, sticky_factor: sticky, minute_of_day: '', hour: '', chosen: 'SWITCHES=' + switches, eta_ms: '', peer_link_up: '', next_window_in_min: '' });
  }
  // 决策微基准：resolveDestination / chooseRoute 每次调用耗时（µs）
  const cands = [{ kind: 'direct' }, { kind: 'relay', relayUp: true, relayRttMs: 50 }, { kind: 'room' }];
  for (const n of [10, 100, 1000]) {
    const peers = Array.from({ length: n }, (_, i) => ({ machine: 'm' + i, pubkey: 'k' + i, addresses: [], roles: i % 7 === 0 ? ['compute'] : ['lead'], caps: i % 3 === 0 ? ['gpu'] : [], last_seen_ts: i }));
    const N = 20000; let t0 = now(); for (let i = 0; i < N; i++) resolveDestination('cap:gpu', peers, 0); const tResolve = (now() - t0) * 1000 / N;
    const peer = { machine: 'a30', schedule, linkUp: false, online: true, lastSeenMs: 0, rttMs: 4 };
    t0 = now(); for (let i = 0; i < N; i++) chooseRoute(cands.map((c) => ({ ...c, ...estimateEta(c, peer, i) })), { bytes: 2048, priority: 3, current: 'direct' }); const tChoose = (now() - t0) * 1000 / N;
    rows.push({ scenario: '', sticky_factor: '', minute_of_day: '', hour: '', chosen: 'MICRO n=' + n, eta_ms: '', peer_link_up: +tResolve.toFixed(2), next_window_in_min: +tChoose.toFixed(2) });
  }
  log('E5 rows', rows.length);
  return ['e5_routing_sim.csv', rows];
}

async function e6_discovery() {
  const rows = [];
  { // 单机探测：超时 100/200/400ms × 3 次，目标在线（found=1）
    const idB = ident('a30'); const idA = ident('nuomi'); const pB = await freePort();
    writePeers(idB.home, { nuomi: peerEntry({ pubkey: idA.pubkey, addresses: [] }) });
    const B = await startNode({ name: 'a30', role: 'compute', port: pB, home: idB.home });
    const identity = loadOrCreateIdentity(join(idA.home, 'keys'));
    try {
      for (const timeoutMs of [100, 200, 400]) for (let rep = 0; rep < 3; rep++) {
        const t0 = now(); let found = 0;
        await Discovery.scan({ subnets: ['127.0.0.1'], port: pB, identity, machine: 'nuomi', role: 'lead', caps: [], timeoutMs, onFound: () => { found++; } });
        rows.push({ target: 'single-host', timeout_ms: timeoutMs, rep, scan_ms: Math.round(now() - t0), found });
      }
      for (const timeoutMs of [100, 200, 400]) for (let rep = 0; rep < 2; rep++) {
        const t0 = now(); let found = 0;
        await Discovery.scan({ subnets: ['192.168.50'], port: pB, identity, machine: 'nuomi', role: 'lead', caps: [], timeoutMs, onFound: () => { found++; } });
        rows.push({ target: '/24(192.168.50)', timeout_ms: timeoutMs, rep, scan_ms: Math.round(now() - t0), found });
      }
    } finally { await stopAll(B); }
  }
  { // 多播信标：interval 1s / 10s，各 3 次，从 A 启动到首个 lan.beacon
    for (const intervalS of [1, 10]) for (let rep = 0; rep < 3; rep++) {
      const idA = ident('nuomi'); const idB = ident('a30'); const pA = await freePort(); const pB = await freePort();
      writePeers(idA.home, { a30: peerEntry({ pubkey: idB.pubkey, addresses: [], roles: ['compute'] }) });
      writePeers(idB.home, { nuomi: peerEntry({ pubkey: idA.pubkey, addresses: [], roles: ['lead'] }) });
      const B = await startNode({ name: 'a30', role: 'compute', port: pB, home: idB.home, discovery: { enabled: true, intervalS, interfaces: ['lo'], mcastIf: '127.0.0.1' } });
      try {
        const t0 = now();
        const A = await startNode({ name: 'nuomi', port: pA, home: idA.home, discovery: { enabled: true, intervalS, interfaces: ['lo'], mcastIf: '127.0.0.1' } });
        await waitFor(A, 'lan.beacon', 30000, (info) => info.machine === 'a30');
        rows.push({ target: 'multicast-lo interval=' + intervalS + 's', timeout_ms: '', rep, scan_ms: +(now() - t0).toFixed(0), found: 1 });
        await stopAll(A, B);
      } catch (e) { rows.push({ target: 'multicast-lo interval=' + intervalS + 's', timeout_ms: '', rep, scan_ms: 'ERR:' + e.message, found: 0 }); await stopAll(B); }
    }
  }
  log('E6 rows', rows.length);
  return ['e6_discovery.csv', rows];
}

async function e9_crypto() {
  const rows = [];
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const msg = randomBytes(2048);
  const bench = (name, n, fn, bytes) => { fn(); const t0 = now(); for (let i = 0; i < n; i++) fn(); rows.push({ op: name, bytes: bytes || '', ops: n, us_per_op: +(((now() - t0) * 1000) / n).toFixed(2) }); };
  const sig = sign(null, msg, privateKey);
  bench('ed25519 sign 2KB', 5000, () => sign(null, msg, privateKey), 2048);
  bench('ed25519 verify 2KB', 5000, () => verify(null, msg, publicKey, sig), 2048);
  const eph = generateKeyPairSync('x25519'); const peer = generateKeyPairSync('x25519');
  bench('x25519 shared', 5000, () => diffieHellman({ privateKey: eph.privateKey, publicKey: peer.publicKey }));
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: peer.publicKey });
  bench('hkdf derive 32B', 5000, () => hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.alloc(0), 32));
  for (const bytes of [1024, 65536]) {
    const key = hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.alloc(0), 32); const iv = Buffer.alloc(12); const data = randomBytes(bytes); const aad = Buffer.alloc(0);
    bench('chacha20-poly1305 seal', 3000, () => { const c = createCipheriv('chacha20-poly1305', key, iv); c.setAAD(aad); const u = c.update(data); c.final(); return u; }, bytes);
    const c2 = createCipheriv('chacha20-poly1305', key, iv); c2.setAAD(aad); const sealed = Buffer.concat([c2.update(data), c2.final(), c2.getAuthTag()]);
    bench('chacha20-poly1305 open', 3000, () => { const d = createDecipheriv('chacha20-poly1305', key, iv); d.setAAD(aad); d.setAuthTag(sealed.subarray(bytes)); const u = d.update(sealed.subarray(0, bytes)); d.final(); return u; }, bytes);
    bench('sha256', 3000, () => createHash('sha256').update(data).digest('hex'), bytes);
  }
  // 完整握手：Link.dial（TCP connect + hello + hello_ack + AEAD 校验 + ping）回环 50 次
  {
    const idA = ident('nuomi'); const idB = ident('a30'); const pB = await freePort();
    writePeers(idB.home, { nuomi: peerEntry({ pubkey: idA.pubkey, addresses: [] }) });
    const B = await startNode({ name: 'a30', role: 'compute', port: pB, home: idB.home });
    const identity = loadOrCreateIdentity(join(idA.home, 'keys'));
    try {
      const hs = []; const rtts = [];
      for (let i = 0; i < 50; i++) { const t0 = now(); const link = await Link.dial({ address: 'tcp://127.0.0.1:' + pB, identity, machine: 'nuomi', role: 'lead', caps: [], expect: { machine: 'a30', pubkey: idB.pubkey }, timeoutMs: 5000, log: () => {} }); hs.push(now() - t0); rtts.push(link.rttMs ?? NaN); link.close(); }
      const s = stats(hs);
      rows.push({ op: 'full SL/1 handshake incl. TCP (loopback)', bytes: '', ops: 50, us_per_op: '', p50_ms: +s.p50.toFixed(2), p95_ms: +s.p95.toFixed(2), mean_ms: +s.mean.toFixed(2), sd_ms: +s.sd.toFixed(2), min_ms: +s.min.toFixed(2), max_ms: +s.max.toFixed(2) });
    } finally { await stopAll(B); }
  }
  log('E9 rows', rows.length);
  return ['e9_crypto_cost.csv', rows];
}

const LOOPBACK = [['E1 latency', e1_latency], ['E2 routes', e2_routes], ['E3 offline', e3_offline], ['E4 throughput', e4_throughput], ['E5 routing sim', e5_routing_sim], ['E6 discovery', e6_discovery], ['E9 crypto', e9_crypto]];
const WAN = [];
async function main() {
  const list = which === 'loopback' ? LOOPBACK : which === 'wan' ? WAN : [...LOOPBACK, ...WAN];
  const only = (process.env.STARLING_EXP_ONLY || '').split(',').filter(Boolean);
  for (const [name, fn] of list) {
    if (only.length && !only.some((o) => name.startsWith(o))) continue;
    const t0 = Date.now();
    try { const [file, rows] = await fn(); writeCsv(file, rows); log(name, 'OK', rows.length, 'rows', ((Date.now() - t0) / 1000).toFixed(1) + 's'); }
    catch (e) { log(name, 'FAILED', e.stack || e.message); }
    cleanup();
  }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e); process.exit(1); });
