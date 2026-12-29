import { partsInTz } from './util.js';

export const BACKOFF_MS = [5000, 15000, 60000, 300000, 900000, 3600000];
export const backoffDelay = (attempts) => BACKOFF_MS[Math.min(attempts, BACKOFF_MS.length - 1)];
export const PRIORITY = { ack: 0, reply: 1, ask: 2, task: 2, data: 3, note: 4, card: 5 };
export const priorityOf = (type) => PRIORITY[type] ?? 3;
export function sortOutbox(rows) { return [...rows].sort((a, b) => (a.priority - b.priority) || (a.created_ts - b.created_ts)); }

export const DEFAULT_ROUTING = { recentMs: 90_000, connectMs: 300, unknownPeerEtaMs: 3600_000, roomEtaMs: 3600_000, wCostMsPerMb: 10_000, stickyFactor: 1.5, preheatS: 60 };

/** schedule: [{dow:[1..7](1=周一), start:'HH:MM', end:'HH:MM', tz}] → 下一窗口起点 ms；无计划返回 null。 */
export function startOfDayTz(ms, tz) { const p = partsInTz(ms, tz); return Date.UTC(p.y, p.mo - 1, p.d) - p.off; }
/** 返回从 nowMs 起最近一次窗口起点（含正在进行的窗口的起点）。 */
export function nextWindowMs(schedule, nowMs) {
  if (!Array.isArray(schedule) || !schedule.length) return null;
  let best = Infinity;
  for (const w of schedule) {
    const tz = w.tz || 'Asia/Shanghai';
    const [sh, sm] = String(w.start).split(':').map(Number);
    const dows = Array.isArray(w.dow) && w.dow.length ? w.dow : [1, 2, 3, 4, 5, 6, 7];
    const day0 = startOfDayTz(nowMs, tz);
    for (let i = 0; i < 8; i++) {
      const dayStart = day0 + i * 86400_000;
      if (!dows.includes(partsInTz(dayStart, tz).dow)) continue;
      const start = dayStart + (sh * 60 + sm) * 60_000;
      if (start >= nowMs) { best = Math.min(best, start); break; }
    }
  }
  return Number.isFinite(best) ? best : null;
}
/** 现在是否处在窗口内，或距窗口起点 ≤ preheatS。 */
export function nearWindow(schedule, nowMs, preheatS = 60) {
  if (withinWindow(schedule, nowMs)) return true;
  const n = nextWindowMs(schedule, nowMs);
  return n !== null && n - nowMs <= preheatS * 1000;
}
export function withinWindow(schedule, nowMs) {
  if (!Array.isArray(schedule)) return false;
  for (const w of schedule) {
    const tz = w.tz || 'Asia/Shanghai';
    const dows = Array.isArray(w.dow) && w.dow.length ? w.dow : [1, 2, 3, 4, 5, 6, 7];
    const p = partsInTz(nowMs, tz);
    if (!dows.includes(p.dow)) continue;
    const mins = p.hh * 60 + p.mm;
    const [sh, sm] = String(w.start).split(':').map(Number);
    const [eh, em] = String(w.end).split(':').map(Number);
    const s = sh * 60 + sm, e = eh * 60 + em;
    if (s <= e ? mins >= s && mins < e : mins >= s || mins < e) return true;
  }
  return false;
}

/** 候选路径 ETA（ms），不可行为 Infinity。peer: {lastSeenMs, online, linkUp, rttMs, schedule} */
export function estimateEta(c, peer, nowMs, cfg = DEFAULT_ROUTING) {
  const since = nowMs - (peer.lastSeenMs || 0);
  const win = nextWindowMs(peer.schedule, nowMs);
  switch (c.kind) {
    case 'direct':
      if (peer.linkUp) return { etaMs: (peer.rttMs || 1), feasible: true };
      if (peer.online || since < cfg.recentMs) return { etaMs: cfg.connectMs, feasible: true };
      if (win) return { etaMs: win - nowMs, feasible: true };
      return { etaMs: cfg.unknownPeerEtaMs, feasible: true };
    case 'relay':
      if (!c.relayUp) return { etaMs: Infinity, feasible: false };
      if (peer.online || since < cfg.recentMs) return { etaMs: 2 * (c.relayRttMs || 50), feasible: true };
      if (win) return { etaMs: win - nowMs + (c.relayRttMs || 50), feasible: true };
      return { etaMs: cfg.unknownPeerEtaMs, feasible: true };
    case 'room':
      return { etaMs: (win ? win - nowMs : cfg.roomEtaMs) + 300_000, feasible: true };
    default:
      return { etaMs: Infinity, feasible: false };
  }
}
export function scoreCandidate(etaMs, bytes, priority, cfg = DEFAULT_ROUTING) {
  const w = priority <= 1 ? 0.5 : 1;
  return etaMs * w + (bytes / 1e6) * cfg.wCostMsPerMb * w;
}
/** 选择路径；current 为当前使用的 kind（粘性：≤ best*stickyFactor 不切换）。 */
export function chooseRoute(candidates, { bytes = 0, priority = 3, current = null } = {}, cfg = DEFAULT_ROUTING) {
  const scored = candidates.map((c) => ({ kind: c.kind, score: scoreCandidate(c.etaMs, bytes, priority, cfg), etaMs: c.etaMs, feasible: c.feasible, ref: c })).filter((c) => c.feasible).sort((a, b) => a.score - b.score);
  if (!scored.length) return { kind: null, switched: false, candidates };
  const best = scored[0];
  const cur = current ? scored.find((c) => c.kind === current) : null;
  if (cur && cur.score <= best.score * cfg.stickyFactor) return { ...cur, switched: false, best };
  return { ...best, switched: Boolean(current && current !== best.kind), best };
}

/** to 解析：machine | role:<r> | cap:<c> → 目标机器列表。peers 为 store.peerAll() 结果。 */
export function resolveDestination(to, peers, nowMs = Date.now()) {
  if (/^role:(.+)$/.exec(to)) {
    const role = RegExp.$1;
    const hits = peers.filter((p) => (p.roles || []).includes(role)).sort((a, b) => (b.last_seen_ts || 0) - (a.last_seen_ts || 0));
    return { mode: 'role', machines: hits.slice(0, 1).map((p) => p.machine) };
  }
  if (/^cap:(.+)$/.exec(to)) {
    const cap = RegExp.$1;
    return { mode: 'cap', machines: peers.filter((p) => (p.caps || []).includes(cap)).sort((a, b) => (b.last_seen_ts || 0) - (a.last_seen_ts || 0)).slice(0, 3).map((p) => p.machine) };
  }
  return { mode: 'machine', machines: [to] };
}
