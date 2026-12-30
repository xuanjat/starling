import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, resolve as resolvePath } from 'node:path';
import { homedir } from 'node:os';

export const DEFAULTS = {
  tz: 'Asia/Shanghai',
  listen: { host: '0.0.0.0', port: 4820 },
  apiTcpPort: 4819,
  relay: { enabled: false, relayFor: [] },
  relayClients: [],
  persistentPeers: [],
  publicHost: null,
  publicAddresses: [],
  schedule: [],
  room: { mirrorDir: null },
  payload: { dir: null, shareRoots: [], autoPull: true, maxBytes: 536870912, chunkBytes: 524288, timeoutS: 600, perChunkTimeoutMs: 20000 },
  discovery: { enabled: true, intervalS: 10, interfaces: null, scan: [], scanIntervalS: 300, scanPort: null, scanTimeoutMs: 500, scanConcurrency: 32 },
  policy: { unknownPeers: 'closed' },
  routing: { recentMs: 90_000, connectMs: 300, unknownPeerEtaMs: 3600_000, roomEtaMs: 3600_000, wCostMsPerMb: 10_000, stickyFactor: 1.5, preheatS: 60, relayBonus: 0.9 },
  keepaliveS: 15,
  idleCloseS: 600,
  custodyTimeoutS: 1800,
  dialTimeoutMs: 4000,
  ackTimeoutS: 90,
  limits: { ratePerMinute: 20, outboxBatch: 50 },
  logLevel: 'info',
};

export function loadConfig(overrides = {}) {
  const home = overrides.home || process.env.STARLING_HOME || join(homedir(), '.starling');
  const file = join(home, 'config.json');
  let fileCfg = {};
  if (existsSync(file)) fileCfg = JSON.parse(readFileSync(file, 'utf8'));
  const cfg = deepMerge(DEFAULTS, fileCfg, overrides);
  cfg.home = home;
  cfg.machine = overrides.machine || process.env.STARLING_MACHINE || fileCfg.machine || 'node';
  cfg.role = overrides.role || process.env.STARLING_ROLE || fileCfg.role || 'lead';
  if (overrides.relay) cfg.relay.enabled = true;
  const peersFile = overrides.peersFile || join(home, 'peers.json');
  cfg.peersFile = peersFile;
  cfg.peers = existsSync(peersFile) ? JSON.parse(readFileSync(peersFile, 'utf8')) : {};
  cfg.socketPath = overrides.socketPath || process.env.STARLING_SOCKET || (process.platform === 'win32' ? 'tcp://127.0.0.1:' + cfg.apiTcpPort : join(process.env.XDG_RUNTIME_DIR || '/tmp', 'starling', cfg.machine + '.sock'));
  cfg.dbPath = overrides.dbPath || join(home, 'starling.db');
 cfg.payload.dir = overrides.payload?.dir || join(home, 'payload');
 cfg.payload.shareRoots = [join(cfg.payload.dir, 'outbox')].concat(overrides.payload?.shareRoots || []).map((p) => resolvePath(p));
  cfg.tz = cfg.tz || 'Asia/Shanghai';
  return cfg;
}
export function ensureHome(cfg) {
  for (const d of [cfg.home, join(cfg.home, 'keys'), join(cfg.home, 'log')]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const dir = dirnameOf(cfg.socketPath); if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
}
function dirnameOf(p) { if (p.startsWith('tcp://')) return null; const i = p.lastIndexOf('/'); return i > 0 ? p.slice(0, i) : null; }
export function deepMerge(base, ...others) {
  const out = structuredClone(base); // 深拷贝基座：嵌套对象（payload/room/discovery）不得在多节点间共享（D-023 调试发现）
  for (const o of others) {
    if (!o || typeof o !== 'object') continue;
    for (const [k, v] of Object.entries(o)) {
      if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) out[k] = deepMerge(out[k], v);
      else if (v !== undefined) out[k] = v;
    }
  }
  return out;
}
export function makeLogger(level = 'info') {
  const lv = { debug: 10, info: 20, warn: 30, error: 40 }[level] || 20;
  return (lvlName, msg, extra) => {
    if (({ debug: 10, info: 20, warn: 30, error: 40 }[lvlName] || 20) < lv) return;
    const line = `[${new Date().toISOString()}] ${lvlName.toUpperCase()} ${msg}${extra !== undefined ? ' ' + (typeof extra === 'string' ? extra : JSON.stringify(extra)) : ''}`;
    (lvlName === 'error' ? process.stderr : process.stdout).write(line + '\n');
  };
}
