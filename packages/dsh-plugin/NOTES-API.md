# DSH API 使用清单与复核状态

路径前缀 P = /home/dsh/.local/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/。状态：✅ 已按源码复核；⚠️ 待复核（源码未直接印证或未在真实宿主里跑过）。2026-12-29 22:02 起已在真实 DSH 0.3.0-rc.4（nuomi，profile web）安装加载并实机验证：安装加载、六工具对既有会话可见、followup 投递、createSession 建会话、followup 后新会话 agent 调用 starling_send 回执。未实机项见各行标注。

## 插件装载

| 用法 | 依据 | 状态 |
| --- | --- | --- |
| 命名导出 name／inject／apply，不设 default | P/cordis/src/registry.ts:8-10,222-227（函数或 apply 方法即插件）；P/cordis-plugin-loader/src/index.ts:230-237 unwrapExports 取 exports.default ?? exports | ✅；未实机验证 |
| apply 不返回值 | P/cordis/src/fiber.ts:385-416：返回 function 当 disposer，普通对象抛 Invalid effect | ✅ |
| 资源经 ctx.effect(execute, label) 注册，execute 返回 disposer，卸载时逆序执行 | P/cordis/src/fiber.ts:443-496 | ✅ |
| ctx.logger('starling') 取命名 logger（info／warn／error） | cordis LoggerService | ✅ |
| package.json：dsh.bundle.patch、exports 含 ./cordis.patch.yml、type=module | 先例 P/dsh-experimental-terminal-bundle、P/dsh-client-ui-connectors；P/dsh-agent-preset/skills/dsh-doc/references/host-plugin.md:60-110、composition-reference.md:13（insert 行 id／name／config） | ✅ 形状；安装与生效未实机验证 |
| 安装走 plugin_manager install_bundle；本地目录变更后 set_plugin enabled=true | host-plugin.md | ✅ 实机：install_bundle target=<本地目录绝对路径> → application:applied，无需重启；源码改动后需重启 dsh-web 才生效（链接式安装） |

## 工具注册

| 用法 | 依据 | 状态 |
| --- | --- | --- |
| inject 含 'tools'；ctx.tools.register(tool) 返回 () => void | P/dsh-tools/src/index.ts:168 | ✅ |
| ToolDefinition 字段 name／description／parameters／output／execute／timeoutMs；parameters 只用受限关键字（type／oneOf／properties／required／additionalProperties／items／enum／const／description／title／default／examples）与类型（object／array／string／number／integer／boolean／null），required ⊆ properties | P/dsh-tools/src/contracts.ts assertToolDefinition（lib/schema.js RESTRICTED_KEYWORDS 据此） | ✅ |
| output = {schema, render(args, value)}，render 返回 ContentBlock[]，文本块 {type:'text', text} | P/dsh-tools/src/contracts.ts；P/dsh-llm/src/types.ts:69 | ✅ |
| ToolRunContext：exec.agent（Agent）、exec.signal（AbortSignal） | P/dsh-tools/src/contracts.ts:262,279,350-367 | ✅ |

## 会话投递

| 用法 | 依据 | 状态 |
| --- | --- | --- |
| inject 含 'sessionController' | P/dsh-tool-session-control/src/index.ts:19 同为 ['tools','sessionController','workspaceRegistry']；⚠️ cordis 4.2.1 规定 ctx.<service> 只能在本 fiber inject 声明后访问，且 inject 无 optional 语义（@deepseek-ai/cordis/src/registry.ts Inject.resolve）→ 本包把会话投递拆成子插件 dsh-plugin-starling-deliver（inject ['sessionController']），主插件只 inject ['tools']（D-027） | ✅ 实机 |
| ctx.sessionController.resolveAgent(id) → {agent} 或 {error:{code,…}} | P/dsh-api-session-controller/src/index.ts:203；用法 P/dsh-tool-session-control/src/index.ts:110-118（error.code 如 session/agent-busy） | ✅ |
| Agent.status 'idle'｜'running'；agent.followup／steer／inject(message) | P/dsh-agent/src/runtime-types.ts:136,191-260 | ✅ |
| 入站消息 role=user，source {kind:'starling', form:'relay', machine, role, mid, type} | P/dsh-session-format-v0-to-v1/src/payload-validation.ts：source.kind 只要求非空字符串，form ∈ ['instructions','catalog','snapshot','notice','relay','recall']；先例 P/dsh-tool-session-control/src/index.ts:123-126 用 kind:'agent-message', form:'relay' | ✅ 实机：followup 注入本会话与新会话均被接受并触发模型回合（session.v4.jsonl 可见 source.kind=starling） |
| idle 会话投递后 ctx.get('sessions').flush(agent.session) → Promise<boolean> | P/dsh-session/src/store.ts:75；服务名 sessions 见 P/dsh-schedule/src/index.ts:231 与 :772（ctx.sessions.flush）；ctx.get 语义 P/cordis/src/reflect.ts:17,280 | ✅；本插件未 inject sessions，取不到时跳过 flush |
| ctx.sessionController.create({cwd?, agentPreset?}) → {sessionId, agentPreset?} | P/dsh-api-session-controller/src/types.ts:211-228（SessionCreateRequest 含 workspaceId／cwd／sessionId／agentPreset，workspaceId 与 cwd 互斥）；src/index.ts:239 | ✅ 实机：create({cwd:'/home/dsh'}) 建出 session-e6c61a1f 并完成一轮模型回合；⚠️ 新会话在 GUI 列表中的工作区归属未复核 |
| ctx.get('workspaceRegistry').resolveByPath(cwd) → Workspace｜undefined；Workspace.attachSession(sessionId) | P/dsh-workspace/src/index.ts:656、src/types.ts:126 | ✅ 签名；未 inject，取不到即跳过（joinWorkspace 可关） |

## 与 R4 §Q3 的对应

R4 要求 task 到达且无绑定会话时调用 ctx.sessionController.create 投递 prompt：本包在 createSession.enabled（caps 含 sessions.create）时执行，create 参数 {cwd, agentPreset}，随后 followup 投递渲染文本，并以 session.created 回执。未用到的 DSH 接口（如 ctx.on 事件、concludeTurn、deferContext）本包不依赖。

## 守护进程侧依据

- 请求／响应与错误形状：/home/dsh/workspace/ds-localLLM/starling/packages/daemon/src/api.js:38-58。
- 推送形状与派发规则：packages/daemon/src/node.js:72-100,213-258（action 为 deliver｜create_session；type=task 无 push 绑定时选 caps 含 sessions.create 的适配器；ack／card 不派发）。
- socket 路径：packages/daemon/src/config.js:39-40。
- 信封校验：packages/core/src/envelope.js:53-75。
