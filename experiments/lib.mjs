// experiments/lib.mjs — 实验公共件：复用 tests/integration/harness.js 起节点，统一写 CSV。
import { writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes, createHash } from 'node:crypto';
import { freePort, ident, peerEntry, startNode, writePeers, waitFor, waitUntil, cleanup as harnessCleanup } from '../tests/integration/harness.js';

export { freePort, ident, peerEntry, startNode, writePeers, waitFor, waitUntil };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const now = () => Number(process.hrtime.bigint() / 1000n) / 1000; // µs 精度 ms

export const RESULTS = new URL('./results/', import.meta.url).pathname;
export function writeCsv(name, rows, cols) {
  mkdirSync(RESULTS, { recursive: true });
  const c = cols || [...new Set(rows.flatMap((r) => Object.keys(r)))]; // 列＝所有行的键并集（首个 run 曾丢掉后续行的额外列）
  const esc = (v) => (v === null || v === undefined ? '' : typeof v === 'number' && Number.isNaN(v) ? 'nan' : String(v).includes(',') || String(v).includes('"') ? '"' + String(v).replaceAll('"', '""') + '"' : String(v));
  const text = c.join(',') + '\n' + rows.map((r) => c.map((k) => esc(r[k])).join(',')).join('\n') + '\n';
  writeFileSync(join(RESULTS, name), text);
  return rows.length;
}

export function makeFile(bytes, dir) {
  const p = join(dir, 'f' + bytes + '.bin');
  const chunk = randomBytes(Math.min(bytes, 1 << 20));
  const buf = Buffer.alloc(bytes);
  for (let o = 0; o < bytes; o += chunk.length) chunk.copy(buf, o, 0, Math.min(chunk.length, bytes - o));
  writeFileSync(p, buf);
  return { path: p, sha256: createHash('sha256').update(buf).digest('hex'), bytes };
}

/** 直连双节点（回环）：A=nuomi(lead) → B=a30(compute)。 */
export async function pair({ room = null, extraA = {}, extraB = {}, names = ['nuomi', 'a30'], schedule = [] } = {}) {
  const idA = ident(names[0]); const idB = ident(names[1]);
  const pA = await freePort(); const pB = await freePort();
  writePeers(idA.home, { [names[1]]: peerEntry({ pubkey: idB.pubkey, addresses: ['tcp://127.0.0.1:' + pB], roles: ['compute'], caps: ['gpu'], schedule }) });
  writePeers(idB.home, { [names[0]]: peerEntry({ pubkey: idA.pubkey, addresses: ['tcp://127.0.0.1:' + pA], roles: ['lead'], schedule }) });
  const A = await startNode({ name: names[0], role: 'lead', port: pA, home: idA.home, room, cfg: extraA, schedule });
  const B = await startNode({ name: names[1], role: 'compute', port: pB, home: idB.home, room, cfg: extraB, schedule });
  return { A, B, idA, idB, pA, pB };
}

export function stats(arr) {
  const s = [...arr].filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return { n: 0 };
  const q = (p) => s[Math.min(s.length - 1, Math.floor(p * s.length))];
  const mean = s.reduce((a, b) => a + b, 0) / s.length;
  const sd = Math.sqrt(s.reduce((a, b) => a + (b - mean) ** 2, 0) / Math.max(1, s.length - 1));
  return { n: s.length, mean, sd, min: s[0], p50: q(0.5), p95: q(0.95), p99: q(0.99), max: s[s.length - 1] };
}

export async function stopAll(...nodes) { for (const n of nodes) { try { await n?.stop(); } catch {} } }
export function cleanup() { harnessCleanup(); }
export function tempDir(prefix) { return mkdtempSync(join(tmpdir(), prefix)); }
export function rm(d) { try { rmSync(d, { recursive: true, force: true }); } catch {} }
