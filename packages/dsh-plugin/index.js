/**
 * leo-link 的 DSH Host 平面插件。
 *
 * 职责：①注册六个 link_* 工具；②作为 leolinkd 的本地适配器（caps 含 sessions.deliver／sessions.create），
 * 把守护进程推送的 inbound 事件投递到绑定会话，task 无绑定时创建新会话；③投递成功后回执（ack）。
 *
 * 导出形状按 DSH Host 插件约定：命名导出 name／inject／apply(ctx, config)，不设 default（loader 的 unwrapExports 会优先取 default）。
 * apply 不返回值：宿主把 apply 的返回值当作 disposer（返回普通对象会报 Invalid effect），资源一律经 ctx.effect 收尾。
 */
import { LeolinkClient } from './lib/client.js';
import { createTools, TOOL_NAMES } from './lib/tools.js';
import { normalizeConfig } from './lib/config.js';
import { renderInboundText, makeRelayMessage, deliverToSession, createSessionForTask } from './lib/deliver.js';

export const name = 'dsh-plugin-leolink';
// 只硬依赖 tools：sessionController 按运行时是否存在决定能力（老版本 DSH 没有该服务时退化为仅收发，不阻断插件加载）
export const inject = ['tools'];
export { TOOL_NAMES };

/** 不投递到会话的信封类型（守护进程本就不会派发，这里双保险）。 */
const SKIP_TYPES = new Set(['ack', 'card']);

export function apply(ctx, config) {
  const cfg = normalizeConfig(config);
  const log = ctx.logger ? ctx.logger('leolink') : console;
  const stats = { inbound: 0, delivered: 0, created: 0, failed: 0, acked: 0 };
  const controller = ctx.sessionController;
  const canDeliver = Boolean(controller && typeof controller.resolveAgent === 'function');
  const canCreate = canDeliver && typeof controller.create === 'function';
  if (!canDeliver) {
    cfg.caps = [];
    cfg.createSession.enabled = false;
  } else if (!canCreate) {
    cfg.caps = cfg.caps.filter((c) => c !== 'sessions.create');
    cfg.createSession.enabled = false;
  }
  const hostCaps = [...cfg.caps];

  const client = new LeolinkClient({
    socketPath: cfg.socketPath,
    machine: cfg.machine,
    requestTimeoutMs: cfg.requestTimeoutMs,
    connectTimeoutMs: cfg.connectTimeoutMs,
    reconnect: cfg.reconnect,
    logger: { info: (...a) => log.info(...a), warn: (...a) => log.warn(...a), error: (...a) => log.error(...a) },
  });
  client.trackCaps(cfg.caps);
  for (const role of cfg.autoBind) client.trackBind({ role, sessionId: cfg.sessionId, push: cfg.push });

  ctx.effect(() => {
    client.start();
    return () => client.close();
  }, 'leolink:client');

  const tools = createTools({
    client,
    stats,
    role: cfg.role,
    caps: hostCaps,
    getSessionId: (exec) => exec?.agent?.id || cfg.sessionId,
  }).filter((t) => !cfg.tools.exclude.includes(t.name));
  ctx.effect(() => {
    const disposers = tools.map((t) => ctx.tools.register(t));
    log.info('leo-link 插件已注册工具：' + tools.map((t) => t.name).join('、') + (canDeliver ? '' : '（宿主无 sessionController：仅收发，不投递会话）'));
    return () => { for (const d of disposers) d(); };
  }, 'leolink:tools');

  ctx.effect(() => {
    const handlers = {
      connected: () => log.info('leo-link 已连接 ' + cfg.socketPath + '（machine=' + cfg.machine + '，caps=' + cfg.caps.join(',') + '）'),
      ready: (e) => log.info('leo-link 适配器登记完成：caps=' + e.caps + '，绑定=' + e.binds),
      disconnected: () => log.warn('leo-link 与 leolinkd 断开，将自动重连'),
      'reconnect-scheduled': (e) => log.info('leo-link 将在 ' + e.delayMs + 'ms 后重连（第 ' + (e.attempt + 1) + ' 次）' + (e.error ? '：' + e.error : '')),
      'protocol-error': (e) => log.error('leo-link 收到无法解析的行：' + e.error),
      'link.up': (e) => log.info('leo-link 链路建立：' + e.machine),
      'link.down': (e) => log.warn('leo-link 链路断开：' + e.machine + (e.why ? '（' + e.why + '）' : '')),
      inbound: (payload) => enqueue(payload),
    };
    for (const [ev, fn] of Object.entries(handlers)) client.on(ev, fn);
    return () => { for (const [ev, fn] of Object.entries(handlers)) client.off(ev, fn); };
  }, 'leolink:events');

  // 入站串行处理，保证同一会话内消息顺序与链路到达顺序一致
  let chain = Promise.resolve();
  function enqueue(payload) {
    chain = chain.then(() => processInbound(payload)).catch((e) => log.error('leo-link 处理入站失败：' + (e?.stack || e)));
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
    if (!canDeliver) {
      log.info('leo-link 入站 ' + type + ' ' + id + '：宿主无 sessionController，留在收件箱等待 link_inbox');
      client.emit('deliver-skipped', { id, type, reason: 'no-session-controller' });
      return;
    }
    // 自动回执提示取决于「是否会向源端回 ack」：不回 ack 时要提示会话用 link_inbox 手动确认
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
        log.info('leo-link 入站 ' + type + ' ' + id + ' 无绑定会话且未启用 createSession，留在收件箱等待 link_inbox');
        client.emit('deliver-skipped', { id, type, reason: 'no-session' });
        return;
      }
      sessionId = await createSession(payload);
      created = true;
    }
    try {
      await deliverToSession(ctx, sessionId, message, { mode: cfg.deliver.mode, log });
    } catch (e) {
      stats.failed++;
      log.warn('leo-link 投递到会话 ' + sessionId + ' 失败：' + e.message);
      if (created || !cfg.createSession.enabled || !cfg.createSession.fallbackOnDeliverFailure) {
        client.emit('deliver-failed', { id, type, sessionId, error: e.message });
        return;
      }
      sessionId = await createSession(payload);
      created = true;
      try {
        await deliverToSession(ctx, sessionId, message, { mode: cfg.deliver.mode, log });
      } catch (e2) {
        stats.failed++;
        log.error('leo-link 新建会话后仍投递失败：' + e2.message);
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
    const sessionId = await createSessionForTask(ctx, cfg.createSession);
    stats.created++;
    log.info('leo-link 为 task ' + (payload?.id || '?') + ' 创建会话 ' + sessionId);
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
      log.warn('leo-link 回执失败（' + id + '）：' + e.message);
    }
  }

  const handle = { name, client, config: cfg, stats, toolNames: tools.map((t) => t.name) };
  if (cfg.hooks.onReady) cfg.hooks.onReady(handle);
}
