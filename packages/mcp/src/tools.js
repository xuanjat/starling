/** MCP 工具定义（与 SPEC §10 同名同参，前缀 starling_）：JSON Schema（draft-07）＋ run(client, args) → structuredContent。纯函数，不依赖 sdk。 */
export const DEST_DESC = '目标写法：machine（如 tangyuan）| role:R（角色 R 最近可见的一台机器）| cap:C（具备能力 C 的至多 3 台机器，返回 fanout）';
export const SEND_KEYS = ['to', 'to_role', 'type', 'subject', 'body', 're', 'pointer', 'file', 'ttl_s', 'at', 'priority'];
const TYPES = ['note', 'ask', 'reply', 'data'];
const INBOX_STATES = ['pending', 'pushed', 'deferred', 'delivered'];
const ENV_SUMMARY_KEYS = ['mid', 'from', 'role', 'to', 'to_role', 'ts', 'type', 're', 'subject', 'body', 'pointer', 'task'];

export const clamp = (n, lo, hi, dflt) => { const v = Number(n); return Number.isFinite(v) && v > 0 ? Math.min(Math.max(Math.trunc(v), lo), hi) : dflt; };
const pick = (o, keys) => { const r = {}; for (const k of keys) if (o[k] !== undefined && o[k] !== null) r[k] = o[k]; return r; };
export const destMode = (to) => (to.startsWith('role:') ? 'role' : to.startsWith('cap:') ? 'cap' : 'machine');

/** 信封摘要：去掉 sig/hop/v/ttl_s 等机器字段（与 core summaryForSession 同口径，但不 import core）。 */
export function summarize(env) { return env && typeof env === 'object' ? pick(env, ENV_SUMMARY_KEYS) : null; }
export function normalizeSend(r, to) {
  const sent = Array.isArray(r && r.fanout) ? r.fanout : [r];
  return { ok: true, mode: destMode(String(to)), count: sent.length, sent: sent.map((x) => ({ mid: x.mid, to: x.to, state: x.state, eta: x.eta ?? null })) };
}
export function normalizeRequest(r, to) {
  if (r && r.result === 'fanout') return { ok: true, mode: destMode(String(to)), result: 'fanout', mids: r.mid };
  const o = { ok: true, mode: destMode(String(to)), mid: r.mid, result: r.result };
  if (r.by !== undefined) o.by = r.by;
  if (r.state !== undefined) o.state = r.state;
  if (r.reply) o.reply = summarize(r.reply);
  return o;
}
export function compactStatus(s) {
  return { machine: s.machine, role: s.role, nodekey: s.nodekey, relay: s.relay, uptimeS: s.uptimeS, outbox: s.outbox, inbox: s.inbox, pending: s.pending, rssMb: s.rssMb,
    links: s.links ?? [], peers: (s.peers ?? []).map((p) => pick(p, ['machine', 'roles', 'caps', 'link', 'lastSeenAgoS', 'rttMs', 'source', 'nextWindowInS'])) };
}
export function compactRow(r) { return { id: r.id, state: r.state, role: r.role, received_ts: r.received_ts, delivered_to: r.delivered_to ?? null, envelope: summarize(r.envelope) }; }

const okProp = { type: 'boolean', description: '成功为 true；失败时改为返回 isError=true 与说明文本' };
const str = (description) => ({ type: 'string', description });
const obj = (description) => ({ type: 'object', description });
const okObj = (properties) => ({ type: 'object', properties: { ok: okProp, ...properties }, required: ['ok'] });
const modeSchema = { type: 'string', enum: ['machine', 'role', 'cap'], description: 'to 的解析方式' };
const etaSchema = { type: ['object', 'null'], description: '预计路由与耗时；未知为 null', properties: { route: { type: ['string', 'null'], description: 'direct|relay|room；不可行为 null' }, etaMs: { type: 'number' }, feasible: { type: 'boolean' } } };
const sentSchema = { type: 'array', description: '每个目标机器一条', items: { type: 'object', properties: { mid: str('消息 id：<machine>-<role>-<YYYYMMDDTHHMMSS>'), to: str('目标机器'), state: str('入发件箱后的状态，通常 queued'), eta: etaSchema }, required: ['mid', 'to', 'state'] } };
const pointerSchema = { type: 'object', description: '文件指针（只传指针，不传文件本体）', properties: { path: str('文件路径或 URI'), sha256: { type: 'string', pattern: '^[0-9a-f]{64}$', description: '十六进制 sha256' }, bytes: { type: 'integer', minimum: 0, description: '字节数' } }, required: ['path', 'sha256', 'bytes'] };
const waitProps = {
  wait_s: { type: 'integer', minimum: 1, maximum: 300, description: '最长等待秒数，默认60，上限300；harness 的工具超时须大于此值' },
  expect: { type: 'string', enum: ['ack', 'reply'], description: 'ack（默认）：等对端入箱/适配器确认后的 ack；reply：等对端 reply 信封' },
};
function sendInput(extra = {}, required = []) {
  return { type: 'object', required: ['to', ...required], properties: {
    to: str(DEST_DESC),
    to_role: str('对端收件角色槽位，默认 general；用 role:/cap: 发送时如需落到对端特定槽位请显式传'),
    type: { type: 'string', enum: TYPES, description: '消息类型，默认 note；回答 ask 用 reply 且必填 re' },
    subject: { type: 'string', maxLength: 120, description: '主题，不超过120字符' },
    body: str('正文，UTF-8 不超过2048字节；更大的内容用 pointer 传文件指针'),
    re: str('被回复消息的 mid（type=reply 时必填）'),
    pointer: pointerSchema,
  file: str('本机文件绝对路径：由守护进程复制进出站载荷区并生成 data 指针，对端经 SL/1 链路自动拉取（与 pointer 二选一；type 自动为 data）'),
    ttl_s: { type: 'integer', minimum: 1, maximum: 2592000, description: '存活秒数，默认604800（7天）' },
    at: str('定时发送：ISO 8601 时间，如2026-12-30T09:00:00+08:00；不传立即入发件箱'),
    priority: { type: 'string', enum: ['high', 'normal'], description: 'high 提升出站优先级' },
    ...extra } };
}

export const TOOLS = [
  {
    name: 'starling_status', title: 'starling 守护进程状态',
    description: '查看本机 starlingd 守护进程状态：machine、role、nodekey、发件箱/收件箱计数、链路列表与对端列表（是否在线、最近可见秒数、下一接触窗口）。发送前用它确认目标机器在 peers 名单中（role:/cap: 目标依赖 peers）。verbose=true 时另返回守护进程原始 status（含 pubkey、listen、bindings、adapters）。',
    annotations: { readOnlyHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: { verbose: { type: 'boolean', description: 'true 时另返回守护进程原始 status' } } },
    outputSchema: okObj({ machine: str('本机机器名'), role: str('本机角色'), nodekey: str('nodekey（公钥派生的短标识）'), relay: { type: 'boolean', description: '是否充当中继' }, uptimeS: { type: 'integer' }, outbox: obj('发件箱按状态计数'), inbox: obj('收件箱按状态计数'), pending: { type: 'integer', description: '等待中的 request 数' }, rssMb: { type: 'integer' }, links: { type: 'array', items: { type: 'object' } }, peers: { type: 'array', items: { type: 'object' } }, socket: str('实际连接的本地 API 地址'), status: obj('verbose 时的原始 status') }),
    run: async (client, args) => { const s = await client.call('status'); const out = { ok: true, ...compactStatus(s), socket: client.socketPath }; if (args.verbose) out.status = s; return out; },
  },
  {
    name: 'starling_send', title: 'starling 发送消息',
    description: '通过 starling 发送一条消息：先入本机发件箱，由守护进程按接触计划投递；对端离线时排队等待，不会丢。' + DEST_DESC + '。type 默认 note；回答 ask 用 type=reply 且必填 re=对方 mid。body 为 UTF-8 不超过2048字节，更大的内容用 file（本机文件路径，守护进程生成 data 指针并由对端经链路自动拉取）或 pointer{path,sha256,bytes} 传指针。用 role:R/cap: 发送时信封的 to_role 默认 general，如需落到对端特定角色槽位请同时传 to_role。at 为 ISO 时间表示定时发送。返回 sent[]，每个目标一条（mid、to、state、eta）。',
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: sendInput(),
    outputSchema: okObj({ mode: modeSchema, count: { type: 'integer' }, sent: sentSchema }),
    run: async (client, a) => normalizeSend(await client.call('send', pick(a, SEND_KEYS)), a.to),
  },
  {
    name: 'starling_request', title: 'starling 发送并等待回执',
    description: '发送并等待对端回执（参数同 starling_send）。expect=ack（默认）：等到对端入箱/适配器确认后的 ack；expect=reply：等到对端 reply 信封，返回 reply 摘要。wait_s 默认60、上限300；超时返回 result=timeout 与该消息在发件箱的 state（消息不丢，仍会投递）。to 为 cap:C（fanout）时不等待，直接返回 result=fanout。' + DEST_DESC + '。',
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: sendInput(waitProps),
    outputSchema: okObj({ mode: modeSchema, mid: str('请求消息的 mid'), mids: { type: 'array', items: { type: 'string' }, description: 'fanout 时的多个 mid' }, result: { type: 'string', enum: ['ack', 'reply', 'timeout', 'fanout'] }, by: str('回 ack 的机器'), state: str('timeout 时该消息在发件箱的状态'), reply: obj('expect=reply 时的 reply 信封摘要') }),
    run: async (client, a) => {
      const waitS = clamp(a.wait_s, 1, 300, 60);
      const r = await client.call('request', { ...pick(a, SEND_KEYS), wait_s: waitS, expect: a.expect === 'reply' ? 'reply' : 'ack' }, { timeoutMs: waitS * 1000 + 10000 });
      return normalizeRequest(r, a.to);
    },
  },
  {
    name: 'starling_inbox', title: 'starling 收件箱',
    description: '拉取本机收件箱（发给本机、尚未被其他适配器领走的入站消息；MCP 适配器只能 pull，不会被守护进程推送）。role 按收件角色槽位过滤（默认全部）；state 过滤：pending（未领）/pushed/deferred/delivered；limit 默认20、上限200。ack=true：对返回的每条调用 inbox.ack 确认投递（delivered_to 默认 mcp），守护进程随即向源端回 ack——只在该消息已真正处理完时使用。返回 rows[]，每条含 id、state、role、received_ts、delivered_to 与 envelope 摘要（from、subject、body、task 等，不含 sig/hop）。',
    annotations: { readOnlyHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: { type: 'object', properties: { role: str('收件角色槽位过滤，默认全部'), state: { type: 'string', enum: INBOX_STATES, description: '状态过滤；不传则全部' }, limit: { type: 'integer', minimum: 1, maximum: 200, description: '默认20，上限200' }, ack: { type: 'boolean', description: 'true：对返回的每条调用 inbox.ack 确认投递，守护进程随即向源端回 ack' }, delivered_to: str('ack 时写入的 delivered_to 标识，默认 mcp') } },
    outputSchema: okObj({ count: { type: 'integer' }, rows: { type: 'array', items: { type: 'object', required: ['id', 'state', 'role', 'envelope'], properties: { id: str('消息 mid'), state: str('pending|pushed|deferred|delivered'), role: str('收件角色槽位'), received_ts: { type: 'integer', description: '入箱时间 ms' }, delivered_to: { type: ['string', 'null'] }, envelope: obj('信封摘要：mid/from/role/to/to_role/ts/type/re/subject/body/pointer/task') } } }, acked: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, ok: { type: 'boolean' } } } } }),
    run: async (client, a) => {
      const rows = await client.call('inbox.list', { role: a.role, state: a.state, limit: clamp(a.limit, 1, 200, 20) });
      const out = { ok: true, count: rows.length, rows: rows.map(compactRow) };
      if (a.ack) { out.acked = []; for (const r of rows) out.acked.push({ id: r.id, ok: Boolean(await client.call('inbox.ack', { id: r.id, delivered_to: a.delivered_to || 'mcp' })) }); }
      return out;
    },
  },
  {
    name: 'starling_task', title: 'starling 派发任务',
    description: '向对端派发任务（type=task，对端适配器会为此创建会话执行）。title 必填，prompt 为 UTF-8 不超过8192字节，priority/reply_by 可选；subject 默认取 title。不传 wait_s：立即返回（入发件箱）；传 wait_s：等待对端确认（expect=ack 表示对端已创建会话或入箱；expect=reply 等到对端 reply）。' + DEST_DESC + '。返回同 starling_send（或 starling_request）。',
    annotations: { readOnlyHint: false, idempotentHint: false, openWorldHint: true },
    inputSchema: sendInput({ title: str('任务标题（必填）'), prompt: str('任务说明（必填），UTF-8 不超过8192字节'), reply_by: str('希望回复的时间：ISO 8601'), priority: { type: 'string', description: '任务优先级（如 high/normal/low），写入 task.priority' }, ...waitProps }, ['title', 'prompt']),
    outputSchema: okObj({ mode: modeSchema, count: { type: 'integer' }, sent: sentSchema, mid: str('请求消息的 mid'), mids: { type: 'array', items: { type: 'string' } }, result: { type: 'string', enum: ['ack', 'reply', 'timeout', 'fanout'] }, by: str('回 ack 的机器'), state: str('timeout 时该消息在发件箱的状态'), reply: obj('expect=reply 时的 reply 信封摘要') }),
    run: async (client, a) => {
      const p = { ...pick(a, ['to', 'to_role', 'ttl_s', 'at']), type: 'task', subject: a.subject ?? a.title, task: pick(a, ['title', 'prompt', 'priority', 'reply_by']) };
      if (a.wait_s) {
        const waitS = clamp(a.wait_s, 1, 300, 60);
        return normalizeRequest(await client.call('request', { ...p, wait_s: waitS, expect: a.expect === 'reply' ? 'reply' : 'ack' }, { timeoutMs: waitS * 1000 + 10000 }), a.to);
      }
      return normalizeSend(await client.call('send', p), a.to);
    },
  },
];
export const TOOL_NAMES = TOOLS.map((t) => t.name);

const HINTS = [
  [/^NO_DESTINATION:/, '目标无可用机器：检查 machine 拼写；role:/cap: 需要 peers 名单或卡库里有对应机器（先 starling_status 看 peers，或让对端 card.publish）'],
  [/BODY_TOO_LARGE/, 'body 超过2048字节：改用 pointer{path,sha256,bytes} 传文件指针'],
  [/PROMPT_TOO_LARGE/, 'prompt 超过8192字节：精简任务说明或改用 pointer'],
  [/CREDENTIAL_LIKE_CONTENT/, '内容含疑似凭据（token/密钥），守护进程已拒绝：删除后再发'],
  [/TASK_TITLE_REQUIRED/, 'task 缺少 title'],
  [/^BAD_TYPE:/, 'type 非法：note|ask|reply|data|task'],
  [/SUBJECT_TOO_LONG/, 'subject 超过120字符'],
  [/POINTER_.*_REQUIRED/, 'pointer 必须同时含 path、sha256、bytes'],
  [/UNKNOWN_METHOD/, '守护进程不支持该方法（starlingd 版本过旧，请升级 daemon）'],
  [/^INVALID:/, '信封校验失败：按错误码修正参数'],
];
/** 把异常转成给模型看的错误说明（含修复指引）。 */
export function describeError(e) {
  const msg = e && e.message ? e.message : String(e);
  const code = e && e.code ? '（code=' + e.code + '）' : '';
  if (e && e.code === 'DAEMON_DOWN') return msg;
  if (e && e.code === 'DAEMON_DISCONNECTED') return msg + '；消息可能已入发件箱，可用 starling_status 查看发件箱后重试';
  if (e && e.code === 'CALL_TIMEOUT') return msg + '；请检查 starlingd 是否存活（starling status）后重试';
  const hint = HINTS.find(([re]) => re.test(msg));
  return 'starlingd 返回错误：' + msg + code + (hint ? '。' + hint[1] : '');
}
