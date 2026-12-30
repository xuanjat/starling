/**
 * 六个 link_* 工具定义（DSH ToolDefinition 形状，纯 JSON Schema，不依赖 @deepseek-ai/dsh-tools）。
 * 全部工具返回 {ok:true,...} 或 {ok:false,error,message,hint}，便于模型自行判断与重试；
 * 仅在调用被中止（ABORTED）时抛错，交由宿主按取消处理。
 */
import { ENVELOPE_PARAMS, BOOL, TYPES, looseOutput } from './schema.js';
import { StarlingError } from './client.js';

/** starling_request／starling_task 最长等 300s，给宿主的超时留 20s 余量。 */
export const REQUEST_TIMEOUT_MS = 320_000;

/**
 * DSH 要求工具输出是「无损 JSON」（能 JSON 往返）：剔除值为 undefined 的键、非有限数→null。
 * 2026-12-30 汤圆机 DSH 0.2.2-rc.5 实测：starling_inbox 对没有 re／subject 的信封返回 {re: undefined} →
 * "tool returned invalid output: value is not lossless JSON"（D-044）。
 */
export function jsonSafe(v) {
  if (v === null || v === undefined) return null;
  if (Array.isArray(v)) return v.map(jsonSafe);
  if (typeof v === 'object') { const o = {}; for (const [k, x] of Object.entries(v)) if (x !== undefined) o[k] = jsonSafe(x); return o; }
  if (typeof v === 'number' && !Number.isFinite(v)) return null;
  if (typeof v === 'bigint' || typeof v === 'function' || typeof v === 'symbol') return String(v);
  return v;
}
export const TOOL_NAMES = ['starling_send', 'starling_request', 'starling_status', 'starling_inbox', 'starling_bind', 'starling_task'];

/**
 * @param {{client: import('./client.js').StarlingClient, getSessionId?: (exec:any)=>string|null|undefined, role?: string, sessionId?: string|null, caps?: string[], stats?: object}} deps
 * @returns {Array<{name:string, description:string, parameters:object, output:object, execute:(args:any, exec:any)=>Promise<object>}>}
 */
export function createTools(deps) {
  const { client } = deps;
  if (!client) throw new Error('createTools 需要 client');
  const getSessionId = deps.getSessionId || ((exec) => exec?.agent?.id ?? null);
  const defaultRole = deps.role || 'general';
  const caps = deps.caps || [];
  const stats = deps.stats || {};
  const t = (name, description, parameters, execute, timeoutMs) => ({ name, description, parameters, output: looseOutput(description), execute, ...(timeoutMs ? { timeoutMs } : {}) });
  const run = async (fn) => {
    try { return jsonSafe(await fn()); }
    catch (e) {
      if (e instanceof StarlingError && e.code === 'ABORTED') { const err = new Error('ABORTED'); err.code = 'ABORTED'; throw err; }
      return fail(e);
    }
  };
  const dest = (args) => {
    const to = pick(args.to), to_role = pick(args.to_role);
    if (!to && !to_role) throw new StarlingError('BAD_DESTINATION', 'to 与 to_role 至少给一个');
    return { ...(to ? { to } : {}), ...(to_role ? { to_role } : {}) };
  };
  const envelope = (args, type) => {
    const p = { ...dest(args), type, subject: pick(args.subject), body: pick(args.body), pointer: args.pointer || undefined, task: args.task || undefined, re: pick(args.re), ttl_s: num(args.ttl_s), priority: pick(args.priority), file: pick(args.file) };
    if (p.file && !args.type) p.type = 'data';
    for (const k of Object.keys(p)) if (p[k] === undefined || p[k] === null || p[k] === '') delete p[k];
    if ((type === 'reply' || type === 'ack') && !p.re) throw new StarlingError('RE_REQUIRED', type + ' 必须带 re（所回复的 mid）');
    if (type === 'task' && !p.task) throw new StarlingError('TASK_REQUIRED', 'type=task 必须给 task:{title,prompt}');
    if (p.pointer && (!p.pointer.path || !p.pointer.sha256 || p.pointer.bytes === undefined)) throw new StarlingError('POINTER_INCOMPLETE', 'pointer 需同时给 path／sha256／bytes');
    return p;
  };

  return [
    t('starling_send',
      '通过 starling 向另一台机器（或某角色／能力）发送一条信封并立即返回 mid 与预计到达时间（ETA）。不等待对方确认；需要等待确认或回复请用 starling_request／starling_task。',
      { type: 'object', properties: { ...ENVELOPE_PARAMS, type: { ...ENVELOPE_PARAMS.type, default: 'note' } }, required: [] },
      (args) => run(async () => {
        const type = TYPES.includes(args?.type) ? args.type : 'note';
        const p = envelope(args || {}, type);
        const r = await client.send(p);
        const out = { ok: true, ...decorateSend(r) };
        return out;
      })),

    t('starling_request',
      '通过 starling 发送一条信封并等待对端 ack（默认）或 reply；超过 wait_s 秒返回 result:"timeout"（不是报错，信封仍留在发件箱按 ETA 投递）。expect:"reply" 时对端需以 type=reply、re=本 mid 回复。',
      { type: 'object', properties: { ...ENVELOPE_PARAMS, type: { ...ENVELOPE_PARAMS.type, default: 'ask' }, wait_s: { type: 'integer', description: '最长等待秒数，1～300，默认 60' }, expect: { type: 'string', enum: ['ack', 'reply'], description: '等待 ack 还是 reply，默认 ack' } }, required: [] },
      async (args, exec) => run(async () => {
        const a = args || {};
        const type = TYPES.includes(a.type) ? a.type : 'ask';
        const p = envelope(a, type);
        const waitS = clampInt(a.wait_s, 1, 300, 60);
        const expect = a.expect === 'reply' ? 'reply' : 'ack';
        const r = await client.requestAndWait(p, { waitS, expect }, { signal: exec?.signal });
        return { ok: true, expect, wait_s: waitS, ...decorateRequest(r) };
      }),
      REQUEST_TIMEOUT_MS),

    t('starling_status',
      '查看本机 starling 节点状态：本机 machine／role、对端（peers，含链路是否在线与 RTT）、链路、发件箱／收件箱计数、角色绑定与适配器能力，以及本插件的连接状态。',
      { type: 'object', properties: {}, required: [] },
      () => run(async () => {
        const s = await client.status();
        const peers = (s.peers || []).slice(0, 30).map((p) => ({ machine: p.machine, roles: p.roles, caps: p.caps, link: Boolean(p.link), rttMs: p.rttMs ?? null, lastSeenAgoS: p.lastSeenAgoS ?? null, nextWindowInS: p.nextWindowInS ?? null }));
        return { ok: true, node: { machine: s.machine, role: s.role, uptimeS: s.uptimeS, relay: Boolean(s.relay), nodekey: s.nodekey }, peers, links: s.links, outbox: s.outbox, inbox: s.inbox, bindings: s.bindings, adapters: s.adapters, pending: s.pending, plugin: pluginHealth(client, stats) };
      })),

    t('starling_inbox',
      '列出或确认本机收件箱。action:"list" 返回待处理／已推送的信封摘要；action:"ack" 对一条信封确认收件——确认即视为已投递，守护进程会向源端回 ack（ack:false 只标记不回 ack）。',
      { type: 'object', properties: {
        action: { type: 'string', enum: ['list', 'ack'], description: 'list 或 ack，默认 list' },
        id: { type: 'string', description: 'ack 必填：信封 mid' },
        delivered_to: { type: 'string', description: 'ack 可选：投递去向标记，如 session:<id>' },
        ack: { ...BOOL('ack 可选：是否向源端回 ack，默认 true') },
        role: { type: 'string', description: 'list 可选：按角色过滤' },
        state: { type: 'string', description: 'list 可选：按状态过滤（pending／pushed／delivered／deferred）' },
        limit: { type: 'integer', description: 'list 可选：最多返回条数，默认 20，上限 200' },
      }, required: [] },
      (args) => run(async () => {
        const a = args || {};
        if (a.action === 'ack') {
          if (!a.id) throw new StarlingError('BAD_PARAMS', 'action=ack 必须给 id');
          const r = await client.inboxAck({ id: a.id, deliveredTo: a.delivered_to || null, ack: a.ack !== false });
          return { ok: true, id: a.id, confirmed: Boolean(r?.ok), ack: a.ack !== false };
        }
        const rows = await client.inboxList({ role: a.role, state: a.state, limit: clampInt(a.limit, 1, 200, 20) });
        return { ok: true, count: rows.length, items: rows.map(inboxRow) };
      })),

    t('starling_bind',
      '把当前会话绑定到本机某个角色，使该角色的入站信封由插件直接投递到本会话（push）。同一角色可多次绑定；action:"unbind" 解除本连接对该角色的绑定。适配器能力（caps）由插件配置决定，含 sessions.create 时无绑定的 task 会被派发到本插件创建新会话。',
      { type: 'object', properties: {
        role: { type: 'string', description: '角色名，默认 ' + defaultRole },
        action: { type: 'string', enum: ['bind', 'unbind'], description: 'bind 或 unbind，默认 bind' },
        push: { ...BOOL('是否推送投递，默认 true；false 时只登记不推送') },
        session_id: { type: 'string', description: '可选：绑定到的会话 id，默认取当前会话' },
      }, required: [] },
      (args, exec) => run(async () => {
        const a = args || {};
        const role = String(a.role || defaultRole);
        if (a.action === 'unbind') {
          await client.unbind(role);
          return { ok: true, action: 'unbind', role, bindings: client.bindings() };
        }
        const sessionId = a.session_id || getSessionId(exec) || null;
        if (!sessionId) throw new StarlingError('NO_SESSION', '无法确定当前会话：请在会话内调用或给 session_id');
        const r = await client.bind({ role, sessionId, push: a.push !== false });
        return { ok: true, action: 'bind', ...r, bindings: client.bindings() };
      })),

    t('starling_task',
      '向对端发送一条 task（type=task）并可选等待 ack／reply。对端插件收到 task 后：若有角色绑定则投递到绑定会话，否则在其本机创建新会话执行 prompt。wait_s>0 时等待结果；超过 wait_s 返回 result:"timeout"。',
      { type: 'object', properties: {
        to: ENVELOPE_PARAMS.to, to_role: ENVELOPE_PARAMS.to_role,
        title: { type: 'string', description: '任务标题' },
        prompt: { type: 'string', description: '给对端 agent 的提示词，≤8192 字节；写清目标、输入位置与期望回复格式' },
        priority: { type: 'string', enum: ['low', 'normal', 'high'], description: '任务优先级，默认 normal' },
        reply_by: { type: 'string', description: '要求回复的截止时间，ISO 8601' },
        wait_s: { type: 'integer', description: '等待秒数，0 表示不等待，1～300 等待 ack／reply，默认 0' },
        expect: { type: 'string', enum: ['ack', 'reply'], description: 'wait_s>0 时等待 ack 还是 reply，默认 ack' },
        pointer: ENVELOPE_PARAMS.pointer,
        ttl_s: ENVELOPE_PARAMS.ttl_s,
      }, required: ['title', 'prompt'] },
      async (args, exec) => run(async () => {
        const a = args || {};
        const task = { title: String(a.title), prompt: String(a.prompt), priority: a.priority || 'normal' };
        if (a.reply_by) task.reply_by = a.reply_by;
        const p = { ...dest(a), type: 'task', task, pointer: a.pointer || undefined, priority: a.priority || undefined, ttl_s: num(a.ttl_s) };
        for (const k of Object.keys(p)) if (p[k] === undefined || p[k] === null) delete p[k];
        const waitS = clampInt(a.wait_s, 0, 300, 0);
        if (waitS > 0) {
          const expect = a.expect === 'reply' ? 'reply' : 'ack';
          const r = await client.requestAndWait(p, { waitS, expect }, { signal: exec?.signal });
          return { ok: true, task: task.title, wait_s: waitS, expect, ...decorateRequest(r) };
        }
        const r = await client.send(p);
        return { ok: true, task: task.title, waited: false, ...decorateSend(r) };
      }),
      REQUEST_TIMEOUT_MS),
  ];
}

function pluginHealth(client, stats) {
  return { connected: client.connected, socketPath: client.socketPath, reconnectAttempts: client.reconnectAttempts, stats: { ...client.stats, ...stats } };
}

function decorateSend(r) {
  if (r?.fanout) return { fanout: r.fanout.map((x) => ({ mid: x.mid, to: x.to, state: x.state, eta: x.eta, eta_human: humanEta(x.eta) })) };
  return { mid: r.mid, to: r.to, state: r.state, eta: r.eta, eta_human: humanEta(r.eta) };
}

function decorateRequest(r) {
  const out = { mid: r.mid, result: r.result, state: r.state ?? null };
  if (r.by) out.by = r.by;
  if (r.reply) out.reply = inboxRow({ envelope: r.reply, state: 'delivered' });
  return out;
}

function inboxRow(row) {
  const e = row.envelope || {};
  return { id: e.mid || row.id, state: row.state, role: row.role ?? e.to_role, from: e.from, type: e.type, subject: e.subject, re: e.re, received_ts: row.received_ts ?? e.ts, delivered_to: row.delivered_to ?? null, body: truncate(e.body, 240), task: e.task ? { title: e.task.title, priority: e.task.priority, reply_by: e.task.reply_by } : undefined, pointer: e.pointer, payload: row.payload ? { state: row.payload.state, bytes: row.payload.bytes, local_path: row.payload.local_path || undefined, error: row.payload.error || undefined } : undefined };
}

export function humanEta(eta) {
  if (!eta) return null;
  if (eta.feasible === false) return '不可达：等待链路窗口或对端上线';
  return '≈' + humanMs(eta.etaMs);
}
export function humanMs(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '未知';
  if (ms < 60_000) return Math.round(ms / 1000) + 's';
  if (ms < 3_600_000) return (ms / 60_000).toFixed(1) + 'min';
  return (ms / 3_600_000).toFixed(1) + 'h';
}
export function truncate(s, n) { if (s === undefined || s === null) return s; const str = String(s); return str.length > n ? str.slice(0, n) + '…' : str; }

function fail(e) {
  const code = String(e?.code || (e?.name === 'StarlingError' ? 'STARLING_ERROR' : 'ERROR'));
  // 守护进程错误码形如 NO_DESTINATION:<machine>，提示按冒号前的基础码查表
  const base = code.split(':')[0];
  return { ok: false, error: code, message: e?.message || String(e), ...(HINTS[base] ? { hint: HINTS[base] } : {}) };
}
const HINTS = {
  NOT_CONNECTED: '本机 starlingd 未连接：确认守护进程已启动，或检查插件配置 socketPath',
  DISCONNECTED: '与 starlingd 的连接中断，稍后重试',
  TIMEOUT: 'starlingd 未在期限内响应',
  NO_DESTINATION: '目标机器未登记：用 starling_status 查看 peers，或改用 to_role',
  BAD_DESTINATION: '请给 to（机器名／role:<r>／cap:<c>）或 to_role',
  RE_REQUIRED: 'reply／ack 必须带 re（原信封 mid）',
  INVALID: '信封校验失败：检查 body≤2048 字节、subject≤120 字、prompt≤8192 字节、ttl_s≤30 天、不含凭据样文本、pointer 需含 path／sha256／bytes',
  NO_SESSION: '在会话内调用，或显式给 session_id',
};

const pick = (v) => (v === undefined || v === null ? undefined : String(v));
const num = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined; };
function clampInt(v, lo, hi, d) { const n = Number(v); if (!Number.isFinite(n)) return d; return Math.max(lo, Math.min(hi, Math.round(n))); }

export default createTools;