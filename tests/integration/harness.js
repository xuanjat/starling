import net from 'node:net';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../packages/daemon/src/config.js';
import { StarlingNode } from '../../packages/daemon/src/node.js';
import { loadOrCreateIdentity } from '../../packages/core/src/identity.js';
import { sleep } from '../../packages/core/src/util.js';

export const homes = [];
export async function freePort() { return new Promise((res) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); }); }
export function makeHome(name, peers = {}) { const dir = mkdtempSync(join(tmpdir(), 'starling-' + name + '-')); writeFileSync(join(dir, 'peers.json'), JSON.stringify(peers, null, 1)); homes.push(dir); return dir; }
export function writePeers(home, peers) { writeFileSync(join(home, 'peers.json'), JSON.stringify(peers, null, 1)); }
export function cleanup() { for (const d of homes) { try { rmSync(d, { recursive: true, force: true }); } catch {} } homes.length = 0; }
/** 生成一套测试身份（独立于节点 home，便于先写 peers.json）。 */
/** 预生成 home 与身份（与节点 start 时 loadOrCreateIdentity 同一把钥匙）。 */
export function ident(name, peers = {}) { const home = makeHome(name, peers); const id = loadOrCreateIdentity(join(home, 'keys')); return { name, home, pubkey: id.publicKeyHex }; }
export function peerEntry({ addresses, roles, caps, relay, schedule, pubkey }) { return { pubkey, addresses: addresses || [], roles: roles || [], caps: caps || [], relay: relay || [], schedule: schedule || [] }; }
export async function startNode({ name, role = 'lead', port, home, relay = false, relayClients = [], room = null, logLevel = process.env.STARLING_TEST_LOG || 'warn', schedule = [], socketPath, policy, discovery, cfg: extra = {} }) {
  const cfg = loadConfig({ ...extra, home, machine: name, role, listen: { host: '127.0.0.1', port }, relay: relay ? { enabled: true } : undefined, relayClients, room, schedule, logLevel, socketPath: socketPath || join(home, name + '.sock'), policy, discovery: discovery || { enabled: false } });
  const node = new StarlingNode(cfg); await node.start(); return node;
}
export function waitFor(emitter, event, timeoutMs = 8000, pred = () => true) { return new Promise((res, rej) => { const t = setTimeout(() => { emitter.off(event, on); rej(new Error('TIMEOUT waiting ' + event)); }, timeoutMs); const on = (...a) => { try { if (!pred(...a)) return; clearTimeout(t); emitter.off(event, on); res(a); } catch (e) { clearTimeout(t); rej(e); } }; emitter.on(event, on); }); }
export async function waitUntil(fn, timeoutMs = 8000, step = 40, label = 'condition') { const t0 = Date.now(); let last; while (Date.now() - t0 < timeoutMs) { last = await fn(); if (last) return last; await sleep(step); } throw new Error('TIMEOUT waitUntil ' + label + (last !== undefined ? ' last=' + JSON.stringify(last) : '')); }
export function fakeAdapter(id, caps = ['sessions.create']) { const got = []; return { id, caps, got, alive: () => true, send: (obj) => got.push(obj) }; }
