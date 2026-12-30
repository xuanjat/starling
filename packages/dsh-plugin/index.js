/**
 * starling 的 DSH Host 平面插件。
 *
 * 职责：①注册六个 starling_* 工具；②作为 starlingd 的本地适配器（caps 含 sessions.deliver／sessions.create），
 * 把守护进程推送的 inbound 事件投递到绑定会话，task 无绑定时创建新会话；③投递成功后回执（ack）。
 *
 * 会话投递能力按 cordis 规则解耦（D-027）：ctx.<service> 只能在本 fiber 的 inject 里声明后才可访问，且 inject 一律为硬依赖；
 * 因此主插件只 inject ['tools']（任何版本都能加载、注册工具、收发信封），会话投递放进子插件
 * dsh-plugin-starling-deliver（inject ['sessionController']），由 ctx.plugin 挂载——宿主没有该服务时子插件保持 pending、
 * 不报错；服务就绪（含之后才上线）时自动激活，再补登记 caps 与 adapter.caps。
 *
 * 导出形状按 DSH Host 插件约定：命名导出 name／inject／apply(ctx, config)，不设 default（loader 的 unwrapExports 会优先取 default）。
 * apply 不返回值：宿主把 apply 的返回值当作 disposer（返回普通对象会报 Invalid effect），资源一律经 ctx.effect 收尾。
 */
import { StarlingClient } from './lib/client.js';
import { createTools, TOOL_NAMES } from './lib/tools.js';
import { normalizeConfig } from './lib/config.js';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { renderInboundText, makeRelayMessage, deliverToSession, createSessionForTask } from './lib/deliver.js';

export const name = 'dsh-plugin-starling';
// 只硬依赖 tools：sessionController 由子插件 dsh-plugin-starling-deliver 单独 inject（老版本 DSH 没有该服务时退化为仅收发，不阻断插件加载）
export const inject = ['tools'];
export { TOOL_NAMES };
export const DELIVER_PLUGIN_NAME = 'dsh-plugin-starling-deliver';
const SESSION_CAPS = ['sessions.deliver', 'sessions.create'];

/** 不投递到会话的信封类型（守护进程本就不会派发，这里双保险）。 */
const SKIP_TYPES = new Set(['ack', 'card']);

export function apply(ctx, config) {
  const cfg = normalizeConfig(config);
  const log = ctx.logger ? ctx.logger('starling') : console;
  const stats = { inbound: 0, delivered: 0, created: 0, failed: 0, acked: 0 };
  const createSessionEnabled = Boolean(cfg.createSession.enabled);
  const delivery = { controller: null, caps: [] };
  const canDeliver = () => Boolean(delivery.controller && typeof delivery.controller.resolveAgent === 'function');
  const canCreate = () => canDeliver() && typeof delivery.controller.create === 'function';
  const hostCaps = () => cfg.caps.filter((c) => !SESSION_CAPS.includes(c) || delivery.caps.includes(c));
  cfg.createSession.enabled = false;

  /** 子插件激活时挂接会话控制器：补 caps、补登记 createSession 开关；若客户端已连接则立即向守护进程重发 adapter.caps。 */
  function attachController(controller) {
    if (!controller || typeof controller.resolveAgent !== 'function') return () => {};
    delivery.controller = controller;
    delivery.caps = SESSION_CAPS.filter((c) => c === 'sessions.deliver' || typeof controller.create === 'function');
    cfg.createSession.enabled = createSessionEnabled && typeof controller.create === 'function';
    client.trackCaps(hostCaps());
    if (client.state === 'connected') client.request('adapter.caps', { caps: client.caps }, { timeoutMs: 5000 }).catch(() => {});
    log.info('starling 会话投递能力就绪：caps=' + client.caps.join(',') + (typeof controller.create === 'function' ? '，task 可新建会话' : '，宿主无 create：task 不新建会话'));
    return () => {
      delivery.controller = null;
      delivery.caps = [];
      cfg.createSession.enabled = false;
      client.trackCaps(hostCaps());
    };
  }

  const client = new StarlingClient({
    socketPath: cfg.socketPath,
    machine: cfg.machine,
    requestTimeoutMs: cfg.requestTimeoutMs,
    connectTimeoutMs: cfg.connectTimeoutMs,
    reconnect: cfg.reconnect,
    logger: { info: (...a) => log.info(...a), warn: (...a) => log.warn(...a), error: (...a) => log.error(...a) },
  });
  client.trackCaps(hostCaps());
  for (const role of cfg.autoBind) client.trackBind({ role, sessionId: cfg.sessionId, push: cfg.push });
  // D-047：重放上次落盘的会话绑定（插件重载／DSH 重启后 starling_bind 过的会话不必重绑）
  if (cfg.bindStateFile) {
    try { const saved = JSON.parse(readFileSync(cfg.bindStateFile, 'utf8')); for (const b of (Array.isArray(saved?.binds) ? saved.binds : [])) if (b && b.role) client.trackBind({ role: b.role, sessionId: b.sessionId || null, push: b.push !== false }); } catch { /* 首次运行或文件损坏：忽略 */ }
    client.on('binds-changed', (list) => { try { mkdirSync(dirname(cfg.bindStateFile), { recursive: true }); writeFileSync(cfg.bindStateFile, JSON.stringify({ binds: list, savedAt: new Date().toISOString() }, null, 2)); } catch (e) { log.warn('starling 绑定落盘失败：' + e.message); } });
  }

  const deliverPlugin = {
    name: DELIVER_PLUGIN_NAME,
    inject: ['sessionController'],
    apply(c) { c.effect(() => attachController(c.sessionController), 'starling:deliver'); },
  };
  // cordis 宿主：子插件按 inject 等待服务；非 cordis 宿主（测试／内嵌）：有控制器就直接挂接
  if (typeof ctx.plugin === 'function') ctx.plugin(deliverPlugin);
  else if (ctx.sessionController) attachController(ctx.sessionController);

  ctx.effect(() => {
    client.start();
    return () => client.close();
  }, 'starling:client');

  const tools = createTools({
    client,
    stats,
    role: cfg.role,
    caps: cfg.caps,
    getSessionId: (exec) => exec?.agent?.id || cfg.sessionId,
  }).filter((t) => !cfg.tools.exclude.includes(t.name));
  ctx.effect(() => {
    const disposers = tools.map((t) => ctx.tools.register(t));
    log.info('starling 插件已注册工具：' + tools.map((t) => t.name).join('、') + (canDeliver() ? '' : '（会话投递待 sessionController 就绪，就绪前仅收发）'));
    return () => { for (const d of disposers) d(); };
  }, 'starling:tools');

  ctx.effect(() => {
    const handlers = {
      connected: () => log.info('starling 已连接 ' + cfg.socketPath + '（machine=' + cfg.machine + '，caps=' + client.caps.join(',') + '）'),
      ready: (e) => log.info('starling 适配器登记完成：caps=' + e.caps + '，绑定=' + e.binds),
      disconnected: () => log.warn('starling 与 starlingd 断开，将自动重连'),
      'reconnect-scheduled': (e) => log.info('starling 将在 ' + e.delayMs + 'ms 后重连（第 ' + (e.attempt + 1) + ' 次）' + (e.error ? '：' + e.error : '')),
      'protocol-error': (e) => log.error('starling 收到无法解析的行：' + e.error),
      'link.up': (e) => log.info('starling 链路建立：' + e.machine),
      'link.down': (e) => log.warn('starling 链路断开：' + e.machine + (e.why ? '（' + e.why + '）' : '')),
      inbound: (payload) => enqueue(payload),
    };
    for (const [ev, fn] of Object.entries(handlers)) client.on(ev, fn);
    return () => { for (const [ev, fn] of Object.entries(handlers)) client.off(ev, fn); };
  }, 'starling:events');

  // 入站串行处理，保证同一会话内消息顺序与链路到达顺序一致
  let chain = Promise.resolve();
  function enqueue(payload) {
    chain = chain.then(() => processInbound(payload)).catch((e) => log.error('starling 处理入站失败：' + (e?.stack || e)));
  }

  async function processInbound(payload) {
    stats.inbound++;
    const env = payload?.envelope || {};
    const type = payload?.raw_type || env.type || 'note';
    const id = payload?.id || env.mid;
    if (SKIP_TYPES.has(type)) return;
    if (cfg.hooks.inbound) {
      const decision = await cfg.hooks.inbound({ ctx, cfg, payload, client });
      if (decision === false) return;
    }
    if (!canDeliver()) {
      log.info('starling 入站 ' + type + ' ' + id + '：宿主无 sessionController，留在收件箱等待 starling_inbox');
      client.emit('deliver-skipped', { id, type, reason: 'no-session-controller' });
      return;
    }
    // 自动回执提示取决于「是否会向源端回 ack」：不回 ack 时要提示会话用 starling_inbox 手动确认
    const autoAck = cfg.ack.onDeliver && cfg.ack.sendAck;
    const text = (cfg.hooks.renderText || ((p) => renderInboundText(p, { maxBodyChars: cfg.deliver.maxBodyChars, autoAck })))(payload);
    const message = makeRelayMessage(text, { machine: env.from, role: env.role, mid: env.mid || id, type });

    if (cfg.hooks.deliver) {
      const r = await cfg.hooks.deliver({ ctx, cfg, payload, text, message, client, log });
      const sessionId = typeof r === 'string' ? r : r?.sessionId;
      if (!sessionId) return;
      return confirm(id, sessionId, Boolean(r?.created));
    }

    let sessionId = payload.session || cfg.sessionId || null;
    let created = false;
    if (!sessionId) {
      if (!cfg.createSession.enabled) {
        log.info('starling 入站 ' + type + ' ' + id + ' 无绑定会话且未启用 createSession，留在收件箱等待 starling_inbox');
        client.emit('deliver-skipped', { id, type, reason: 'no-session' });
        return;
      }
      sessionId = await createSession(payload);
      created = true;
    }
    try {
      await deliverToSession(ctx, sessionId, message, { mode: cfg.deliver.mode, log, controller: delivery.controller });
    } catch (e) {
      stats.failed++;
      log.warn('starling 投递到会话 ' + sessionId + ' 失败：' + e.message);
      if (created || !cfg.createSession.enabled || !cfg.createSession.fallbackOnDeliverFailure) {
        client.emit('deliver-failed', { id, type, sessionId, error: e.message });
        return;
      }
      sessionId = await createSession(payload);
      created = true;
      try {
        await deliverToSession(ctx, sessionId, message, { mode: cfg.deliver.mode, log, controller: delivery.controller });
      } catch (e2) {
        stats.failed++;
        log.error('starling 新建会话后仍投递失败：' + e2.message);
        client.emit('deliver-failed', { id, type, sessionId, error: e2.message });
        return;
      }
    }
    stats.delivered++;
    client.emit('delivered', { id, type, sessionId, created });
    await confirm(id, sessionId, created);
  }

  async function createSession(payload) {
    if (cfg.hooks.createSession) {
      const r = await cfg.hooks.createSession({ ctx, cfg, payload, client, log });
      const sessionId = typeof r === 'string' ? r : r?.sessionId;
      if (!sessionId) throw new Error('hooks.createSession 未返回 sessionId');
      stats.created++;
      return sessionId;
    }
    const sessionId = await createSessionForTask(ctx, cfg.createSession, delivery.controller);
    stats.created++;
    log.info('starling 为 task ' + (payload?.id || '?') + ' 创建会话 ' + sessionId);
    return sessionId;
  }

  /** 投递成功后回执：task 新建会话走 session.created，其余走 inbox.ack；均由守护进程向源端回 ack（受 ack.sendAck 控制）。 */
  async function confirm(id, sessionId, created) {
    if (!cfg.ack.onDeliver || !id) return;
    try {
      if (created && cfg.ack.sendAck) await client.sessionCreated({ id, sessionId });
      else await client.inboxAck({ id, deliveredTo: 'session:' + sessionId, ack: cfg.ack.sendAck });
      stats.acked++;
    } catch (e) {
      log.warn('starling 回执失败（' + id + '）：' + e.message);
    }
  }

  const handle = { name, client, config: cfg, stats, toolNames: tools.map((t) => t.name), delivery, deliverPlugin };
  if (cfg.hooks.onReady) cfg.hooks.onReady(handle);
}
