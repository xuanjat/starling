/**
 * 宿主侧投递：把入站信封渲染成提示文本，构造 UserMessage，经 sessionController 送到会话；
 * task 无绑定会话时创建新会话。所有 DSH API 的复核状态见 NOTES-API.md。
 */
import { randomUUID } from 'node:crypto';

export const SOURCE_KIND = 'starling';

/** 把入站推送渲染成给模型看的文本（中文全角标点，字段缺省即省略）。 */
export function renderInboundText(payload, { maxBodyChars = 4000, autoAck = true } = {}) {
  const env = payload?.envelope || {};
  const type = payload?.raw_type || env.type || 'note';
  const lines = [];
  lines.push('【starling·入站 ' + type + '】mid=' + (env.mid || payload?.id || '?'));
  const from = env.from || '?';
  const srcRole = env.role ? '，role=' + env.role : '';
  const dst = (env.to || '?') + '／' + (env.to_role || 'general');
  lines.push('来源：' + from + srcRole + ' → ' + dst + '，ts=' + (env.ts || '?') + (env.re ? '，re=' + env.re : ''));
  if (env.subject) lines.push('主题：' + env.subject);
  if (env.body) lines.push('正文：', truncate(env.body, maxBodyChars));
  if (env.pointer) lines.push('指针：' + env.pointer.path + '（sha256=' + env.pointer.sha256 + '，' + env.pointer.bytes + ' 字节）');
  if (env.task) {
    lines.push('任务：' + env.task.title + '（优先级 ' + (env.task.priority || 'normal') + (env.task.reply_by ? '，reply_by ' + env.task.reply_by : '') + '）');
    lines.push('提示词：', env.task.prompt || '');
  }
  lines.push('——');
  const replyTo = env.from || '?';
  const ackHint = autoAck ? '' : '；本插件不自动回执，收到后请用 starling_inbox（action=ack，id=' + env.mid + '）确认';
  lines.push('处理要求：这是经 starling 中继的跨机消息。完成后用 starling_send 发送 type=reply、re=' + env.mid + '、to=' + replyTo + '（或用 starling_request／starling_task 等待对方回复）' + ackHint + '。');
  return lines.join('\n');
}

/** 零依赖复刻 @deepseek-ai/dsh-llm 的 createUserMessage：role=user，带自定义 source（kind 可扩展，见 NOTES-API.md §MessageSource）。 */
export function makeRelayMessage(text, meta = {}) {
  const source = { kind: SOURCE_KIND, form: 'relay' };
  for (const k of ['machine', 'role', 'mid', 'type']) if (meta[k] !== undefined && meta[k] !== null) source[k] = meta[k];
  return Object.freeze(structuredClone({ id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source }));
}

/**
 * 把消息送到已有会话。流程照 dsh-schedule runtime：resolveAgent → followup/steer/inject；若此前 idle，再 sessions.flush 确保落盘。
 * @returns {{sessionId:string, wasIdle:boolean, status:string}}
 */
export async function deliverToSession(ctx, sessionId, message, { mode = 'followup', log, controller } = {}) {
  // controller 由调用方显式传入（cordis 宿主下主插件不能直接读 ctx.sessionController，见 index.js D-027）；未传时兼容旧用法
  controller = controller || ctx.sessionController;
  if (!controller?.resolveAgent) throw new Error('sessionController 不可用：宿主未提供会话控制器（子插件 dsh-plugin-starling-deliver 未激活）');
  const found = await controller.resolveAgent(sessionId);
  if (!found || found.error || !found.agent) {
    const err = found?.error;
    const e = new Error('会话不可达：' + sessionId + '（' + (err?.code || err?.message || 'session/not-found') + '）');
    e.code = typeof err?.code === 'string' ? err.code : 'session/not-found';
    throw e;
  }
  const agent = found.agent;
  const wasIdle = agent.status === 'idle';
  const fn = mode === 'steer' ? agent.steer : mode === 'inject' ? agent.inject : agent.followup;
  fn.call(agent, message);
  if (wasIdle) {
    const sessions = ctx.get?.('sessions');
    if (sessions?.flush) {
      const ok = await sessions.flush(agent.session);
      if (ok === false) log?.warn?.('starling：会话 ' + sessionId + ' 的消息未能落盘（flush=false）');
    }
  }
  return { sessionId, wasIdle, status: wasIdle ? 'idle→turn' : 'queued' };
}

/**
 * 为 task 创建新会话：sessionController.create → （可选）把会话挂到 cwd 所在工作区。
 * @returns {Promise<string>} sessionId
 */
export async function createSessionForTask(ctx, cfg, controller) {
  controller = controller || ctx.sessionController;
  if (!controller?.create) throw new Error('sessionController.create 不可用');
  const params = {};
  if (cfg.cwd) params.cwd = cfg.cwd;
  if (cfg.agentPreset) params.agentPreset = cfg.agentPreset;
  const { sessionId } = await controller.create(params);
  if (cfg.joinWorkspace !== false) {
    const registry = ctx.get?.('workspaceRegistry');
    try {
      const target = cfg.cwd ? await registry?.resolveByPath?.(cfg.cwd) : undefined;
      target?.attachSession?.(sessionId);
    } catch (e) {
      ctx.logger?.('starling')?.warn?.('starling：会话 ' + sessionId + ' 加入工作区失败：' + e.message);
    }
  }
  return sessionId;
}

function truncate(s, n) { const str = String(s); return str.length > n ? str.slice(0, n) + '…（截断，原文 ' + str.length + ' 字）' : str; }
