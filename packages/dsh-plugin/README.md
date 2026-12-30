# @starling/dsh-plugin

starling 的 DSH Host 平面插件：向本机 starlingd（unix socket，JSON 行协议）登记为适配器，注册六个 link_* 工具给全部工作区、全部会话使用，并把守护进程推送的入站信封投递到会话（task 无绑定会话时自动创建会话），投递成功后回执。

- 零依赖、ESM、Node ≥ 22.13；只用 node:* 内置模块。
- 协议与错误码以 packages/daemon/src/api.js 为准（docs/SPEC-starling-v0.1.md）。
- 用到的 DSH 宿主 API 及复核状态见 NOTES-API.md。

## 目录

| 路径 | 作用 |
| --- | --- |
| index.js | 插件入口：命名导出 name／inject／apply，不设 default |
| lib/client.js | StarlingClient：JSON 行客户端、断线重连、入站事件订阅、断线后重放 adapter.caps 与绑定 |
| lib/tools.js | 六个 link_* 工具定义 |
| lib/schema.js | 工具参数 JSON Schema（宿主受限子集）与自检 |
| lib/config.js | 配置归一化 normalizeConfig |
| lib/deliver.js | 入站渲染、中继消息构造、投递到会话、创建会话 |
| cordis.patch.yml | 把插件 insert 到 Host 平面根（全工作区全会话可见） |
| locale/en.json、locale/zh.json | 插件页面的标题与说明 |
| test/ | node:test 回环测试（假守护进程 test/helpers/fake-daemon.js） |

## 安装

插件是 DSH bundle（package.json 含 dsh.bundle.patch），安装后由补丁把插件 insert 到 Host 平面：

1. 把本目录作为本地 bundle 安装：用 DSH 的 plugin_manager（action=install_bundle，target 指向本目录 /home/dsh/workspace/ds-localLLM/starling/packages/dsh-plugin）。本地目录内容更新后，对同一插件调用 set_plugin enabled=true 触发重组；先验证再声称需要重启。
2. 也可以不走 bundle，直接在 Host 平面的 cordis 配置里手工加入与 cordis.patch.yml 相同的行。
3. 安装前确认本机 starlingd 已在运行，且 socket 路径与配置一致（见下节）。

⚠️ 以上两种安装方式均未在本机实际安装验证（本包开发时写域仅限本目录，不触碰 profile）；本地安装说明符的精确格式以 dsh-doc 的 host-plugin 文档与 plugin_manager list_bundles 返回为准。

## cordis.patch.yml

```yaml
- insert:
    - id: starling
      name: '@starling/dsh-plugin'
      config:
        role: general
        caps:
          - sessions.deliver
          - sessions.create
```

id 为插件行标识，name 为包说明符，config 为下节的配置项（省略的键取默认值）。

## 配置项

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| machine | os.hostname() | 本机节点名，须与 starlingd 的 <machine> 一致（决定 socket 文件名） |
| socketPath | $STARLING_SOCKET，否则 $XDG_RUNTIME_DIR/starling/<machine>.sock（Windows 为 tcp://127.0.0.1:4819） | starlingd 监听地址；也接受 tcp://host:port |
| role | general | starling_bind 的默认角色 |
| caps | [sessions.deliver, sessions.create] | 向守护进程登记的适配器能力；含 sessions.create 才允许 task 自动建会话 |
| push | true | autoBind 绑定时是否推送（false 只登记不推送） |
| sessionId | null | 默认绑定与投递的会话 id |
| autoBind | [] | 启动及每次重连后自动 bind 的角色列表 |
| bindStateFile | ~/.starling/plugin-binds.json | D-047：会话用 starling_bind 做的绑定落盘，插件重载／DSH 重启后自动重放；null 关闭 |
| tools.exclude | [] | 不注册的工具名，例如 [starling_task] |
| requestTimeoutMs | 10000 | 单次 JSON 行请求超时 |
| connectTimeoutMs | 15000 | 等待连接成功的最长时间，超时报 NOT_CONNECTED |
| reconnect | {initialMs: 200, maxMs: 5000, factor: 2} | 断线重连退避（带 0.75～1.25 抖动） |
| ack.onDeliver | true | 投递到会话成功后向守护进程确认收件 |
| ack.sendAck | true | 确认时是否向源端回 ack；false 只标记 delivered，并在投递文本里提示用 starling_inbox 手动确认 |
| createSession.enabled | 随 caps | 是否允许 task 无绑定会话时创建新会话 |
| createSession.cwd | 无 | 新会话的工作目录 |
| createSession.agentPreset | 无 | 新会话使用的 agent 预设 |
| createSession.joinWorkspace | true | 新会话创建后挂到 cwd 所在工作区（可关） |
| createSession.fallbackOnDeliverFailure | true | 绑定会话不可达时新建会话重投 |
| deliver.mode | followup | 投递方式：followup（排队到下一轮）／steer（下一步插入）／inject（直接注入上下文） |
| deliver.maxBodyChars | 4000 | 入站正文超过该字数即截断（原文留在守护进程收件箱） |

hooks.* 只能由程序化配置提供（YAML 里无法写函数），键与签名见「钩子」。

## 工具

所有工具返回 {ok:true, …} 或 {ok:false, error, message, hint?}，模型可据 error 与 hint 自行处理；只有调用被中止（ABORTED）时抛错。信封公共参数：to（目标机器，或 role:<角色>／cap:<能力>）、to_role（默认 general）、type（ask／reply／note／data／ack／task／card）、subject、body、pointer{path, sha256, bytes}、task{title, prompt, priority, reply_by}、re（所回复的 mid）、ttl_s、priority。

| 工具 | 参数 | 返回 | 说明 |
| --- | --- | --- | --- |
| starling_send | 信封公共参数，type 默认 note | {mid, to, state, eta{route, etaMs, feasible}, eta_human}；多目标为 fanout[] | 立即返回 mid 与 ETA，不等确认 |
| starling_request | 信封公共参数（type 默认 ask）、wait_s（1～300，默认 60）、expect（ack／reply） | {mid, result: ack, by} 或 {mid, result: reply, reply} 或 {mid, result: timeout, state} | 超时不是报错，信封仍留在发件箱按 ETA 投递；宿主超时 320s |
| starling_status | 无 | {node, peers[≤30], links, outbox, inbox, bindings, adapters, pending, plugin} | plugin 为本插件连接与计数 |
| starling_inbox | action（list／ack）；list：role、state、limit（默认 20，上限 200）；ack：id（必填）、delivered_to、ack | list 返回摘要行；ack 返回 {ok, id, state} | 确认即视为已投递，守护进程向源端回 ack |
| starling_bind | role（默认配置 role）、action（bind／unbind）、push、session_id | {ok, role, sessionId, push} 或 {ok, unbound:[…]} | session_id 缺省取当前会话（exec.agent.id），都没有则报 NO_SESSION |
| starling_task | to／to_role、title、prompt、priority、wait_s（0～300，默认 0）、expect、ttl_s | wait_s=0 同 starling_send；>0 同 starling_request | 向对端发 task；type=task 时 title 与 prompt 必填 |

本地先行校验（不落到守护进程）：BAD_DESTINATION（to 与 to_role 都缺）、RE_REQUIRED（reply／ack 缺 re）、TASK_REQUIRED（type=task 缺 task）、POINTER_INCOMPLETE（pointer 缺 path／sha256／bytes）。守护进程错误原样透出，如 NO_DESTINATION:<machine>、BAD_TYPE:<type>、UNKNOWN_METHOD:<method>；连接类错误有 NOT_CONNECTED、DISCONNECTED、CLOSED、TIMEOUT。

## 入站投递

守护进程向绑定过的适配器推送 {event:'inbound', id, envelope, raw_type, session, action}，插件按下列顺序处理：

1. ack 与 card 类型不投递；hooks.inbound 返回 false 即止步。
2. 渲染文本（hooks.renderText 可覆盖），构造 role=user 的中继消息，source 为 {kind:'starling', form:'relay', machine, role, mid, type}。
3. hooks.deliver 存在时交给它（返回 sessionId 或 {sessionId, created} 即回执，返回空即视为已自行处理）。
4. 目标会话取 payload.session，其次配置 sessionId；都没有且 createSession.enabled 时创建新会话（hooks.createSession 可覆盖），否则 emit deliver-skipped，信封留在收件箱等 starling_inbox。
5. 经 sessionController.resolveAgent 找到 Agent，按 deliver.mode 调 followup／steer／inject；此前 idle 的会话再 sessions.flush 落盘。绑定会话不可达且 fallbackOnDeliverFailure 时新建会话重投，仍失败 emit deliver-failed。
6. 回执：新建会话走 session.created（task_id、sessionId），其余走 inbox.ack（delivered_to=session:<id>，ack=ack.sendAck）。

多条入站按到达顺序串行处理。断线重连后自动重放 adapter.caps 与全部绑定。

## 钩子与事件

钩子（config.hooks，全部可选）：onReady(handle)、inbound({ctx, cfg, payload, client})、renderText(payload)、deliver({ctx, cfg, payload, text, message, client, log})、createSession({ctx, cfg, payload, client, log})。handle = {name, client, config, stats, toolNames}，stats 含 inbound／delivered／created／failed／acked。

handle.client 为 EventEmitter：connected、ready({caps, binds})、disconnected、reconnect-scheduled({delayMs, attempt, error})、protocol-error、link.up({machine})、link.down({machine, why})、inbound(payload)、delivered({id, type, sessionId, created})、deliver-skipped({id, type, reason})、deliver-failed({id, type, sessionId, error})、close。

## 测试

```sh
npm run check   # node --check 全部源码
npm test        # node --test test/*.test.js，36 个用例，假守护进程走同一 JSON 行协议
```

测试不依赖真实 starlingd：test/helpers/fake-daemon.js 用 net.createServer 起一个假守护进程，实现 ping／status／send／request／inbox.list／inbox.ack／session.created／bind／adapter.caps／unbind，并可主动推送事件、断开连接、制造超时与协议错误。

## 故障排查

- 工具报 NOT_CONNECTED：starlingd 未运行或 socketPath 不对；用 starling_status 的 plugin 字段与日志「starling 已连接 …」核对。
- 入站一直留在收件箱：确认已 starling_bind 到对应角色，且守护进程推送的 session 为当前会话；caps 不含 sessions.create 时 task 不会自动建会话。
- 回执失败只记日志不影响投递；可用 starling_inbox（action=ack）手动确认。

## 文件传输（D-023）

`starling_send`／`starling_request`／`starling_task` 接受 `file`（本机文件路径）：守护进程把文件纳入出站载荷区（`~/.starling/payload/outbox/`）并自动以 type=data 发送指针，对端入站后经同一条链路分块拉取并校验 sha256，落到对端 `~/.starling/payload/inbox/`。`starling_inbox` 的每一行带 `payload{state,bytes,local_path,error}`，`starling_status` 带 `payload` 计数；守护进程事件 `payload.ready`／`payload.failed` 会广播给插件。手工指定 `pointer{path,sha256,bytes}` 时对端同样会尝试拉取，但发送方只给 shareRoots 内的文件。
