// experiments/wan.mjs — 真实跨机实验（nuomi ⇄ a30，经 SSH 转发链路）。用法：node experiments/wan.mjs
// 依赖：两机 starlingd 已运行（nuomi: starling@dsh；a30: 用户单元 starling.service）；本机 dsh 用户可 ssh a30。
import { StarlingClient } from '../packages/dsh-plugin/lib/client.js';
import { execFileSync, spawnSync } from 'node:child_process';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { stats, now, sleep, writeCsv, makeFile, tempDir, rm } from './lib.mjs';

const log = (...a) => console.error(new Date().toISOString().slice(11, 19), ...a);
const SOCKET = process.env.STARLING_SOCKET || '/tmp/starling/nuomi.sock';
const sh = (cmd, opts = {}) => { const r = spawnSync('bash', ['-c', cmd], { encoding: 'utf8', timeout: 120000, ...opts }); if (r.status !== 0) throw new Error(cmd + ' → ' + (r.stderr || r.stdout)); return (r.stdout || '').trim(); };
const a30 = (cmd) => sh(`ssh a30 ${JSON.stringify(cmd)}`);

async function connect() {
  const c = new StarlingClient({ socketPath: SOCKET, machine: 'experiments', logger: { info() {}, warn() {}, error: (...a) => log('client', ...a) } });
  c.start();
  for (let i = 0; i < 50 && c.state !== 'connected'; i++) await sleep(100);
  if (c.state !== 'connected') throw new Error('DAEMON_DOWN ' + SOCKET);
  return c;
}
function waitEvent(c, ev, pred, timeoutMs) { return new Promise((res, rej) => { const t = setTimeout(() => { c.off(ev, on); rej(new Error('TIMEOUT ' + ev)); }, timeoutMs); const on = (...a) => { if (!pred(...a)) return; clearTimeout(t); c.off(ev, on); res(a); }; c.on(ev, on); }); }

async function main() {
  const rows = {}; const dir = tempDir('starling-wan-');
  const skip = (process.env.STARLING_WAN_SKIP || '').split(',').filter(Boolean); // 例：STARLING_WAN_SKIP=E7a,E7b 只补跑 E7c/E8，不覆盖已有 CSV
  const c = await connect();
  try {
    const st = await c.request('status', {}, { timeoutMs: 5000 });
    const a30peer = (st.peers || []).find((p) => p.machine === 'a30');
    rows.env = [{ nuomi_node: st.machine + '/' + st.role, nuomi_listen: JSON.stringify(st.listen || ''), a30_link: a30peer?.link, a30_rtt_ms: a30peer?.rttMs, transport: 'ssh -N -L 127.0.0.1:48300 → a30 127.0.0.1:4820 (SL/1 over TCP)' }];
    // E7a 在线小消息：nuomi→a30 单向至 custody（含 custody 回程），50 条
    const lat = []; if (!skip.includes('E7a')) { const cust = new Map(); c.on('custody', (o) => { const [mid, by] = o.args || []; cust.set(mid, now()); }); // 适配器客户端把事件包成 {event,args}（H-250：先挂监听再发）
    for (let i = 0; i < 50; i++) {
      const t0 = now(); const r = await c.request('send', { to: 'a30', type: 'note', subject: 'E7a wan latency', body: 'x'.repeat(512) }, { timeoutMs: 10000 });
      const tEnd = now() + 30000; while (now() < tEnd && !cust.has(r.mid)) await sleep(5);
      if (!cust.has(r.mid)) throw new Error('TIMEOUT custody ' + r.mid); lat.push(+(cust.get(r.mid) - t0).toFixed(2));
    }
    rows.e7a = [{ route: 'nuomi→a30 (ssh forward)', msgs: lat.length, mean_ms: +stats(lat).mean.toFixed(2), sd_ms: +stats(lat).sd.toFixed(2), p50_ms: +stats(lat).p50.toFixed(2), p95_ms: +stats(lat).p95.toFixed(2), min_ms: +stats(lat).min.toFixed(2), max_ms: +stats(lat).max.toFixed(2) }];
    log('E7a', JSON.stringify(rows.e7a[0]));
    }
    // E7b 文件：1MB/10MB × 3，经 starling（分块拉取）vs scp vs rsync
    rows.e7b = []; if (!skip.includes('E7b')) {
    for (const bytes of [1048576, 10485760]) {
      for (let rep = 0; rep < 3; rep++) {
        const f = makeFile(bytes, dir); // 每次新文件（内容随机）：避免接收端按 sha256 去重（D-028）把第 2、3 次记为 0 ms
        const t0 = now();
        const r = await c.request('send', { to: 'a30', type: 'data', file: f.path, subject: 'E7b file ' + bytes }, { timeoutMs: 30000 });
        let ready = null; const tEnd = t0 + 150000;
        while (now() < tEnd && !ready) { // a30 侧 CLI 输出为 "ts kind {json}" 文本行（非 JSON 文档）
          const out = a30('cd ~/starling/packages/daemon && node bin/starling.js events --limit 80 2>/dev/null');
          ready = out.split('\n').map((l) => { const m = l.match(/payload\.ready (\{.*\})\s*$/); return m ? JSON.parse(m[1]) : null; }).find((e) => e && e.mid === r.mid) || null;
          if (!ready) await sleep(1000);
        }
        if (!ready) throw new Error('payload.ready not seen on a30 for ' + r.mid);
        rows.e7b.push({ method: 'starling send --file', bytes, rep, wall_s: +((now() - t0) / 1000).toFixed(2), a30_pull_ms: ready.ms, a30_pull_MBps: +(bytes / 1048576 / (ready.ms / 1000)).toFixed(2), sha_ok: ready.sha256 === f.sha256 ? 1 : 0 });
        log('E7b starling', JSON.stringify(rows.e7b.at(-1)));
      }
      const fLast = makeFile(bytes, dir); // scp/rsync 基线：同一大小的另一个随机文件，每次先删目标（rsync 增量算法会把重复目标记成 0.1 s）
      for (const [method, cmd] of [['scp', `rm -f a30:/tmp/starling-e7b.bin; scp -q ${fLast.path} a30:/tmp/starling-e7b.bin`], ['rsync', `rsync -a --delete --inplace --no-whole-file ${fLast.path} a30:/tmp/starling-e7b.bin`]]) {
        for (let rep = 0; rep < 3; rep++) { sh('ssh a30 rm -f /tmp/starling-e7b.bin'); const t0 = now(); sh(cmd); const wall = (now() - t0) / 1000; rows.e7b.push({ method, bytes, rep, wall_s: +wall.toFixed(2), a30_pull_ms: '', a30_pull_MBps: +(bytes / 1048576 / wall).toFixed(2), sha_ok: '' }); log('E7b ' + method, JSON.stringify(rows.e7b.at(-1))); }
      }
    }
    }
    // E7c 守护进程常驻内存（两机）
    const nuomiPids = sh(`pgrep -f "[s]tarling.js start" | tr '\\n' ','`).replace(/,$/, '');
    const nuomiRss = nuomiPids ? sh(`for p in ${nuomiPids}; do awk '/VmRSS/{print \$2}' /proc/\$p/status; done`) : '';
    const a30Rss = a30('pgrep -f [s]tarling.js.start | head -1 | xargs ps -o rss= -p'); // 不能用 $()：JSON.stringify 会把 \$ 转成 \\$，被本地 bash 先展开
    rows.e7c = [{ host: 'nuomi (systemd starling@dsh, Node ' + process.version + ')', rss_kb: nuomiRss.split('\n')[0] }, { host: 'a30 (systemd --user starling.service)', rss_kb: a30Rss.split('\n')[0] }];
    log('E7c', JSON.stringify(rows.e7c));
    // E8 会话派发时延：a30→nuomi to-role general（本会话已绑定 push），nuomi 事件 inbox.new→inbox.ack
    const before = Date.now();
    for (let i = 0; i < 5; i++) a30(`cd ~/starling/packages/daemon && node bin/starling.js send --to nuomi --to-role general --type note --subject "E8 dispatch ${i}" --body "派发时延测量" >/dev/null 2>&1`);
    await sleep(8000);
    const evs = (await c.request('events.tail', { limit: 300 }, { timeoutMs: 10000 }));
    const list = Array.isArray(evs) ? evs : evs.events || [];
    const news = list.filter((e) => e.kind === 'inbox.new' && e.ts >= before && e.detail?.from === 'a30');
    rows.e8 = news.map((e) => { const ack = list.find((x) => x.kind === 'inbox.delivered' && x.detail?.mid === e.detail.mid); return { mid: e.detail.mid, inbox_new_to_delivered_ms: ack ? ack.ts - e.ts : '', via: e.detail.via }; });
    log('E8 rows', rows.e8.length);
  } finally { await c.close(); rm(dir); }
  for (const [k, v] of Object.entries(rows)) { if (Array.isArray(v) && v.length) { log(k, writeCsv((k === 'e8' ? 'e8_dispatch' : k) + '_wan.csv', v)); } }
}
main().then(() => process.exit(0)).catch((e) => { console.error(e.stack || e); process.exit(1); });
