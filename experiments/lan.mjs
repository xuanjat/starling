#!/usr/bin/env node
// E10：真实三节点局域网测量（2026-12-30 晚）。节点：nuomi（本机，Linux）⇄ tangyuan（Windows，校园网 172.27.159.84，主动拨入）；
// nuomi ⇄ fantuan（邻机，IPv6 链路本地 fe80::…%enp2s0 直连，1GbE）。不依赖 A30。
// 用法：node experiments/lan.mjs [all|E10a,E10b,...]   env STARLING_EXP_ONLY=E10a,E10d 也可过滤。
// 前提：nuomi 守护进程在跑（socket /tmp/starling/nuomi.sock），tangyuan/fantuan 链路已 up；fantuan 经 ssh（IPv6 方括号地址）读事件。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StarlingClient } from '../packages/dsh-plugin/lib/client.js';
import { writeCsv, stats, sleep, makeFile, now, RESULTS } from './lib.mjs';

const ONLY = (process.env.STARLING_EXP_ONLY || '').split(',').filter(Boolean);
const want = (k) => ONLY.length === 0 || ONLY.includes(k);
const N_MSG = Number(process.env.STARLING_E10_N || 50);
const FANTUAN = ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', '-i', '/home/dsh/workspace/ds02/link/id_ed25519_nuomi', 'tlf@fe80::c225:a5ff:fecb:265d%enp2s0'];
const fantuan = (cmd, input) => execFileSync(FANTUAN[0], [...FANTUAN.slice(1), 'cd ~/starling && ' + cmd], { encoding: 'utf8', input, timeout: 180000 });

const client = new StarlingClient({ socketPath: '/tmp/starling/nuomi.sock' });
client.start();
await new Promise((res, rej) => { client.once('connected', res); client.once('close', () => rej(new Error('client closed'))); });
await client.setCaps([]);
const custodyAt = new Map();
client.on('custody', (o) => { const [mid, by] = o.args || []; if (mid && !custodyAt.has(mid)) custodyAt.set(mid, { t: Date.now(), by }); });
client.on('link.down', (o) => console.error('link.down', JSON.stringify(o.args)));

const waitMap = async (map, key, timeoutMs) => { const t0 = now(); while (!map.has(key)) { if (now() - t0 > timeoutMs) return null; await sleep(2); } return map.get(key); };

async function batchTo(to, n, subject) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    const t0 = Date.now();
    const r = await client.request('send', { to, type: 'note', subject: subject + ' ' + i, body: 'E10 probe ' + i });
    const sendMs = Date.now() - t0;
    const c = await waitMap(custodyAt, r.mid, 30000);
    rows.push({ part: 'E10' + (to === 'tangyuan' ? 'a' : 'b'), peer: to, i, mid: r.mid, route: r.eta?.route, eta_ms: r.eta?.etaMs, send_ms: sendMs, custody_ms: c ? c.t - t0 : null, custody_by: c?.by ?? null });
  }
  return rows;
}

const summary = (rows, key) => { const v = rows.map((r) => r[key]).filter((x) => x !== null && x !== undefined); return v.length ? stats(v) : null; };
const tmp = mkdtempSync(join(tmpdir(), 'starling-e10.'));
try {
  const st = await client.request('status');
  const up = Object.fromEntries(st.peers.map((p) => [p.machine, p]));
  console.log('nuomi status:', st.machine, 'peers:', st.peers.map((p) => p.machine + '=' + p.link + '/' + p.rttMs).join(' '));

  // ---- E10a/E10b：消息 custody 时延（nuomi → tangyuan 校园网；nuomi → fantuan 链路本地直连）----
  if (want('E10a') || want('E10b')) {
    const rows = [];
    if (want('E10a') && up.tangyuan?.link) rows.push(...(await batchTo('tangyuan', N_MSG, 'E10a campus LAN'))); else if (want('E10a')) console.log('SKIP E10a: tangyuan link down');
    if (want('E10b') && up.fantuan?.link) rows.push(...(await batchTo('fantuan', N_MSG, 'E10b link-local wire'))); else if (want('E10b')) console.log('SKIP E10b: fantuan link down');
    writeCsv('e10_real_lan.csv', rows);
    for (const part of ['E10a', 'E10b']) { const s = rows.filter((r) => r.part === part); if (!s.length) continue; const c = summary(s, 'custody_ms'); console.log(part, s[0].peer, 'n=' + s.length, 'custody p50=' + c.p50 + 'ms p95=' + c.p95 + 'ms max=' + c.max + 'ms route=' + s[0].route); }
  }

  // ---- E10c：反向 fantuan → nuomi（经 fantuan 自己的 CLI，一条 ssh 内循环；时延取 fantuan 账本 send→custody）----
  if (want('E10c') && up.fantuan?.link) {
    const n = Math.min(N_MSG, 30);
    // to-role probe：无会话绑定的角色 → 对端只入箱不推送（避免把探测灌进 nuomi 的工作会话，见 DECISIONS E8 口径）
    const script = 'for i in $(seq 1 ' + n + '); do node packages/daemon/bin/starling.js send --to nuomi --to-role probe --type note --subject "E10c reverse $i" --body "probe $i" >/dev/null; done; sleep 2; node packages/daemon/bin/starling.js events --limit 400';
    const t0 = Date.now();
    const out = fantuan(script);
    const evs = out.split('\n').map((l) => { const m = /^(\S+) (\S+) (\{.*\})\s*$/.exec(l); return m ? { ts: Date.parse(m[1]), kind: m[2], d: JSON.parse(m[3]) } : null; }).filter(Boolean);
    const rows = [];
    for (const s of evs.filter((e) => e.kind === 'send')) {
      const c = evs.find((e) => e.kind === 'custody' && e.d.mid === s.d.mid && e.ts >= s.ts);
      if (!c) continue;
      rows.push({ part: 'E10c', peer: 'nuomi (from fantuan)', i: rows.length, mid: s.d.mid, route: c.d.via || null, eta_ms: null, send_ms: null, custody_ms: c.ts - s.ts, custody_by: c.d.by ?? null });
    }
    const last = rows.slice(-n);
    writeCsv('e10c_reverse.csv', last);
    const c2 = summary(last, 'custody_ms');
    if (c2) console.log('E10c fantuan→nuomi n=' + last.length, 'custody p50=' + c2.p50 + 'ms p95=' + c2.p95 + 'ms max=' + c2.max + 'ms');
  }

  // ---- E10f：两跳中继 fantuan → nuomi(relay) → tangyuan（2026-12-30 21:0x）。第一跳＝饭团账本 send→custody_by nuomi；第二跳＝nuomi 账本中继副本 custody_by tangyuan 的 ms（副本建立→对端持久收件）。
  // tangyuan 入站被 Windows 防火墙挡，nuomi→tangyuan 走她主动拨来的常驻链路（make-before-break：入站发起的链路同样承载反向业务）。
  if (want('E10f') && up.fantuan?.link && up.tangyuan?.link) {
    const n = Math.min(N_MSG, 30);
    const script = 'for i in $(seq 1 ' + n + '); do node packages/daemon/bin/starling.js send --to tangyuan --to-role probe --type note --subject "E10f relay $i" --body "probe $i" >/dev/null; done; sleep 3; node packages/daemon/bin/starling.js events --limit 600';
    const parse = (text) => text.split('\n').map((l) => { const m = /^(\S+) (\S+) (\{.*\})\s*$/.exec(l); return m ? { ts: Date.parse(m[1]), kind: m[2], d: JSON.parse(m[3]) } : null; }).filter(Boolean);
    const t0 = Date.now() - 5000; // ssh 往返前的时钟余量；send 事件不带 subject，用时间窗＋to 过滤本轮
    const fe = parse(fantuan(script));
    await sleep(2000);
    const ne = (await client.request('events.tail', { limit: 500 })).map((e) => ({ ts: Date.parse(e.ts), kind: e.kind, d: e.detail || {} }));
    const rows = [];
    for (const s of fe.filter((e) => e.kind === 'send' && e.d.to === 'tangyuan' && e.ts >= t0)) {
      const c1 = fe.find((e) => e.kind === 'custody' && e.d.mid === s.d.mid && e.ts >= s.ts);
      if (!c1) continue;
      const c2 = ne.find((e) => e.kind === 'custody' && e.d.mid === s.d.mid && e.d.by === 'tangyuan');
      const hop2 = c2 ? (typeof c2.d.ms === 'number' ? c2.d.ms : c2.ts - c1.ts) : null;
      rows.push({ part: 'E10f', peer: 'tangyuan via nuomi (from fantuan)', i: rows.length, mid: s.d.mid, route: c1.d.route || null, hop1_ms: c1.ts - s.ts, hop1_by: c1.d.by ?? null, hop2_ms: hop2, total_ms: hop2 === null ? null : (c1.ts - s.ts) + hop2 });
    }
    writeCsv('e10f_relay.csv', rows);
    const s1 = summary(rows, 'hop1_ms'), s2 = summary(rows, 'hop2_ms'), s3 = summary(rows, 'total_ms');
    console.log('E10f fantuan→nuomi(relay) n=' + rows.length, s1 ? 'hop1 p50=' + s1.p50 + 'ms p95=' + s1.p95 + 'ms max=' + s1.max + 'ms' : '', '| nuomi→tangyuan n=' + rows.filter((r) => r.hop2_ms !== null).length, s2 ? 'hop2 p50=' + s2.p50 + 'ms p95=' + s2.p95 + 'ms max=' + s2.max + 'ms' : '', s3 ? '| total p50=' + s3.p50 + 'ms p95=' + s3.p95 + 'ms max=' + s3.max + 'ms' : '');
  }

  // ---- E10d：文件 nuomi → fantuan（1/10/100 MB，分块拉取）vs scp 基线 ----
  if (want('E10d') && up.fantuan?.link) {
    const rows = [];
    for (const mb of [1, 10, 100]) {
      const bytes = mb * 1024 * 1024;
      const f = makeFile(bytes, tmp);
      const file = f.path;
      const sha = f.sha256;
      const t0 = Date.now();
      const r = await client.request('send', { to: 'fantuan', type: 'data', subject: 'E10d file ' + mb + 'MB', body: 'file transfer probe', file }, { timeoutMs: 60000 });
      const prepMs = Date.now() - t0;
      let ready = null;
      for (let k = 0; k < 300 && !ready; k++) {
        const out = fantuan('node packages/daemon/bin/starling.js events --limit 200');
        for (const l of out.split('\n')) { const m = /payload\.ready (\{.*\})\s*$/.exec(l); if (m) { const d = JSON.parse(m[1]); if (d.sha256 === sha) ready = d; } }
        if (!ready) await sleep(500);
      }
      // scp 基线（同一文件）
      const t1 = now();
      execFileSync('scp', ['-q', '-o', 'BatchMode=yes', '-i', FANTUAN[6], file, 'tlf@[fe80::c225:a5ff:fecb:265d%enp2s0]:/tmp/e10d.bin'], { timeout: 180000 });
      const scpS = (now() - t1) / 1000;
      const remoteSha = fantuan('sha256sum /tmp/e10d.bin').split(/\s/)[0];
      rows.push({ part: 'E10d', peer: 'fantuan', mb, bytes, prep_ms: prepMs, starling_ms: ready?.ms ?? null, wall_ms: ready ? Date.now() - t0 : null, sha_ok: ready ? String(ready.sha256 === sha) : 'TIMEOUT', scp_s: Number(scpS.toFixed(3)), scp_sha_ok: String(remoteSha === sha), mb_s: ready ? Number((bytes / 1048576 / (ready.ms / 1000)).toFixed(1)) : null });
      console.log('E10d', mb + 'MB', 'starling', ready ? ready.ms + 'ms' : 'TIMEOUT', 'scp', scpS.toFixed(2) + 's', 'sha_ok', rows.at(-1).sha_ok);
      rmSync(file, { force: true });
    }
    writeCsv('e10d_file_fantuan.csv', rows);
  }

  // ---- E10e：链路 RTT 稳定性（60 s，每 2 s 采样两条链路）----
  if (want('E10e')) {
    const rows = [];
    for (let k = 0; k < 30; k++) {
      const s = await client.request('status');
      for (const p of s.peers) if (p.link && p.machine !== s.machine) rows.push({ part: 'E10e', peer: p.machine, t_s: k * 2, rttMs: p.rttMs, last_seen_ago_s: p.lastSeenAgoS });
      await sleep(2000);
    }
    writeCsv('e10e_rtt.csv', rows);
    for (const peer of ['tangyuan', 'fantuan']) { const s = rows.filter((r) => r.peer === peer).map((r) => r.rttMs).filter((x) => x !== null); if (s.length) console.log('E10e', peer, 'rtt min/median/max', Math.min(...s), stats(s).p50, Math.max(...s), 'n=' + s.length); }
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
  await client.close();
}