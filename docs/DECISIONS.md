# 决策记录（starling）

| 编号 | 决策 | 理由 | 日期 |
|---|---|---|---|
| D-001 | mid 同秒冲突时单调前推 1 秒（`MidAllocator`），不引入随机后缀 | 房间协议以 mid 尾部定宽时间戳判新，必须保持 `<machine>-<role>-<YYYYMMDDTHHMMSS>` 形状；同秒第二条 ＋1s 对 5 机实证节律无副作用 | 2026-12-29 |
| D-002 | 架构 B：DSH 原生 Host 插件（薄客户端）＋独立守护进程 starlingd（unix socket JSON 行） | 插件不依附会话（需求 4）；守护进程独立于 dsh-web 重启，可从外部 systemctl 救回（R-02）；同一 daemon 可被 MCP/CLI/任何 harness 复用（需求 3） | 2026-12-29 |
| D-003 | 零运行时依赖：Node 内置 node:sqlite / X25519 / Ed25519 / ChaCha20-Poly1305 | nuomi 与 a30 都能直接跑；无 npm 供应链面；MCP 适配器除外（官方 sdk） | 2026-12-29 |
| D-004 | 身份＝Ed25519 机器级白名单（peers.json），握手＝X25519 临时密钥＋身份签名，`policy.unknownPeers=closed` | 沿用房间「凭据不入房、机器级身份」原则；激光链路的「预指向」＝握手前先读对端公告 | 2026-12-29 |
| D-005 | 传输矩阵：tcp:// 直连、ssh:// 复用既有 SSH 通道（`ssh -N -L`）、relay 存储转发、room 文件镜像兜底 | 需求 2.2「方案沿用已有的东西」：用户各机之间已有 SSH 别名与房间文件通道 | 2026-12-29 |
| D-006 | 链路常驻（`persistentPeers`）＋keepalive 15s＋空闲 600s 关闭（非常驻）＋断链指数退避重连 2s→15s | 激光链路「捕获开销大→长连接不轻拆」「失链重捕→缓存对端上下文预测性重连」 | 2026-12-29 |
| D-007 | 发件箱状态机 queued→sending→custody→acked→done；退避 5s/15s/1m/5m/15m/1h 对齐接触窗口；custody 超时 1800s 改路 | 存储携带转发＋custody 确认（BPv7/LTP 思想），离线对端恢复后自动送达 | 2026-12-29 |
| D-008 | ack/card 类型信封 custody 即终态（done），不再被 ack | 避免 ack 的 ack 无限往复；中继副本看到回程 ack 经过即 done | 2026-12-29 |
| D-009 | 守护进程等待 custody 期间若链路 down 立即失败重试（不等 8s） | T6 实测：对端宕机时 RST 晚于发送，旧链路写入无回音；早失败早退避 | 2026-12-29 |
| D-010 | 部署：nuomi 用系统级模板单元 `starling@.service`（本机已有 dsh-web.service 等同类单元，有 sudo）；a30 用用户级单元＋linger | 与各机既有运维习惯一致；R-02 外部可救回 | 2026-12-29 |
| D-011 | 监听默认 127.0.0.1（ssh:// 对端经转发到达），LAN 直连时再改 0.0.0.0 | 最小暴露面；公网可达的 a30 只开 SSH | 2026-12-29 |
| D-012 | LAN 发现双通道：①UDP 多播信标（239.255.77.77:4821，签名公告，类「信标/不确定锥扫描」）②主动握手扫描 `discovery.scan`（/24 逐址真实握手，只认白名单）。两路都只补地址，不改白名单 | nuomi 实测 ufw INPUT DROP 把多播拦掉（tcpdump 可见、socket 收不到），加固主机上多播不可靠；扫描走 TCP 出站不受入站策略影响，对端只需本来就允许的 4820 入站 | 2026-12-29 |
| D-013 | 扫描条目 3 段＝/24 展开、4 段＝单机；默认 500ms 超时、并发 32，启动 3s 后首扫、之后每 300s | nuomi 实测 /24 扫完 3.5s（400ms 超时）；频率低到不构成扫描噪声 | 2026-12-29 |
| D-014 | 房间镜像兜底：`room.mirrorDir` 共享同步夹（Syncthing/rsync/sshfs 皆可），信封原子落盘 `<dir>/<to>/inbox/<mid>.json|.md`，对端巡检扫描验签入箱；ack 也走同一夹 | 离线 WAN 的最后一跳——沿用房间「文件即消息」协议（交付协议 v1.0 通知层），任何文件同步工具都能承载；attempts≥3 且对端不可达时决策器只选 room | 2026-12-29 |
| D-015 | Linux 多播 membership 按接口加一次（每接口取首个匹配 IPv4），不按地址重复加 | 同接口第二地址 addMembership 报 EADDRINUSE（nuomi enp2s0 双地址实测） | 2026-12-29 |
| D-016 | MCP 适配器对真实守护进程的 e2e 放在 tests/e2e/mcp_real.mjs；跨包共享依赖用 createRequire(packages/mcp/package.json).resolve() 再动态 import，不在仓库根再装一份 sdk | ESM 按脚本位置解析，tests/ 下 import 不到 packages/mcp/node_modules；仓库根不重复依赖 | 2026-12-29 |
| D-017 | CLI `inbox --ack` 指定 `--id` 时只确认该条；不带 `--id` 的 `--ack` 只对 pending 列表逐条确认（默认 state=pending） | 实机首测发现旧实现无视 `--id`，把列表里每条（含已 delivered）都再确认一遍，一次发出 6 条 ack | 2026-12-29 |
| D-018 | 公网通道沿用 SSH 转发（`ssh://` 地址类）为主、Cloudflare 命名隧道 TCP 为备、中继为兜底；不暴露 4820 到公网、不自建穿透 | nuomi⇄a30 跨网段已实测；a30-oray 公网入口当前 DNS 不解析；cloudflared 快速隧道只有 HTTP；详见 docs/PUBLIC-NETWORK.md | 2026-12-29 |
| D-019 | CLI 子命令一律不依赖守护进程做文件级操作：`init --public/--scan`、`peers --add/--remove` 直接写 ~/.starling 下的 config.json／peers.json（0600）；`start --detach` 以 detached 子进程拉起守护进程 | 汤圆等 Windows 机没有 systemd --user，并网第一步必须离线可完成；peers.json 是白名单事实源，CLI 直写避免「先有鸡还是先有蛋」 | 2026-12-30 |
| D-020 | 插件 package.json 不写 engines.dsh，只保留 engines.node ">=22.13" | 汤圆机 DSH 桌面版 0.2.2-rc.5 与本机 0.3.0-rc.4 不同版本；plugin_manager 会拦截 engines.dsh 不匹配的 prerelease，而插件运行时已按能力探测（无 sessionController 则只收发不投递） | 2026-12-30 |
| D-021 | LinkManager 的 keepalive 定时器只在 start() 里创建，构造函数不启动任何定时器；CLI 里只读卡片／状态的命令不得调用 client() | `starling card` 构造 StarlingNode 后进程不退出，keepalive 每 15s 经 SSH 转发拨号 a30，nuomi 事件里 link.up(rttMs null) 每 15s 刷屏、a30 侧重复入站被静默关闭 | 2026-12-30 |
| D-022 | custody 超时只对「中继代持／房间代持」的副本改路（holder=custody_by‖meta.relayer，且 holder≠to_machine、≠room），最多 3 次后标 CUSTODY_TIMEOUT_REROUTE_EXHAUSTED；目的地本人已 custody 的信封永不重发 | 实机 nuomi-lead-20261229T221538 每 30 分钟 custody.timeout→queued→重发，a30 侧每 30 分钟 inbox.dup（attempts 累计 27）；目的地已持久收件，缺的只是对端 ack，重发无意义 | 2026-12-30 |

### 2026-12-30 载荷分块拉取

| 编号 | 决定 | 理由／证据 |
| --- | --- | --- |
| D-023 | data 信封的文件本体经 SL/1 链路分块拉取：发送方 `send --file` 把文件纳入出站载荷区（`~/.starling/payload/outbox/`）并生成指针 {path,sha256,bytes,name}；接收方入站 data 后由守护进程经同一链路发 `pull{mid,sha256,path,offset,len}`，发送方只响应「已投递信封所引用且在 shareRoots 内」的文件，按 512KB stop-and-wait 回 `pull_ok`，接收方校验 sha256 后落 `payload/inbox/` 为 ready；失败按错误类型分 pending（可重试，巡检时源机可达即重拉）与 failed | 用户拍板「目前先用局域网实现」：汤圆 Windows 与 nuomi 之间没有 rsync/sshfs 通道，仅传指针时文件本体过不去；LEO 对位＝接触窗口内传大宗载荷、语义信道只走指针（07 传输模型）。安全边界＝指针路径越界 REFUSED、未被信封引用 NOT_REFERENCED |
| D-024 | `deepMerge(DEFAULTS, …)` 改为 `structuredClone(base)` 再合并 | 原 `{...base}` 只拷贝顶层，`cfg.payload.dir`／`shareRoots` 直接写在共享的 DEFAULTS.payload 上：同进程起两个节点（测试 harness、未来一机多角色）时先启动的节点会拿到后启动节点的载荷目录，表现为合法 outbox 路径被判 OUTSIDE_SHARE_ROOTS。生产一进程一节点不触发，但属真实缺陷 |
| D-025 | 分块拉取 v0.1 用 stop-and-wait（每块等 ack 再发下一块），不做流水线 | 实测回环 20MB 409ms（≈49MB/s）、经 SSH 转发 nuomi→a30 10MB 11.3s（≈0.93MB/s，瓶颈在 ssh 单流加密与每块 RTT）；够用且实现简单、内存占用恒定。流水线窗口（4 块）留作 D-026 候选，待有真实大载荷需求再做 |

## D-027 会话投递能力拆成子插件（2026-12-30）

- **背景**：为兼容老版本 DSH（无 `sessionController`）曾把主插件 inject 改为 `['tools']` 并在 apply 里"运行时探测 `ctx.sessionController`"。实机（cordis 4.2.1）直接失败：`cannot get property "sessionController" without inject`——cordis 规定 `ctx.<service>` 只能在本 fiber 的 `inject` 中声明后访问，且 `Inject.resolve` 对数组与 name→config map 一律按硬依赖处理，没有 optional 语义。
- **决定**：主插件 `dsh-plugin-starling` 只 inject `['tools']`（任何版本都能加载：注册六个工具、作为守护进程适配器收发信封、入站留在收件箱等 pull）；会话投递放进子插件 `dsh-plugin-starling-deliver`（inject `['sessionController']`），由主插件在 apply 内 `ctx.plugin(deliverPlugin)` 挂载。宿主没有该服务时子插件保持 pending、不报错；服务之后上线（含 HMR 重建）时 cordis 自动激活子插件，再补 caps（`sessions.deliver`/`sessions.create`）并立即重发 `adapter.caps`。
- **实现要点**：`deliverToSession`/`createSessionForTask` 改为由调用方显式传入 controller（主插件 ctx 不能直接读 `ctx.sessionController`）；非 cordis 宿主（测试、内嵌）走 `ctx.plugin` 缺失时的直接挂接分支。插件测试新增 cordis 路径用例（子插件激活前 caps 为空、激活后重发 adapter.caps、入站投递成功），40/40。
- **实机**：DSH 0.3.0-rc.4 重装（`remove_bundle @leolink/dsh-plugin` → `install_bundle <repo>/packages/dsh-plugin`），`starling_status` 显示 caps 含 sessions.deliver/sessions.create；a30 的 reply 经 push 投递到本会话（stats delivered 1）。

## D-028…D-034 实验驱动修复（2026-12-30 下午，论文实验阶段）

| 编号 | 决定 | 理由／证据 |
| --- | --- | --- |
| D-028 | 载荷 `pull()` 遇到同 sha256 已 ready 的文件仍发 `payload.ready`（`deduped:true`，ms=0）；并发拉取中的同 sha 也 announce | E1 同一文件重复发送 5 次时，第 2 次起直接 return，实验等 `payload.ready` 超时；去重是优化不是静默——接收方必须拿到可观察的完成信号（T14e） |
| D-029 | `MidAllocator.next` 的 mid 尾部用单调逻辑钟 `stamp=max(nowMs,last+1000)`（同秒第 n 条 +n s），`ts`/`tsMs` 仍为真实墙钟 | 定宽秒级时间戳在每秒多条发送时会重复，破坏「mid 全局唯一＋尾部定宽比较判新」规则；mid 只用于标识与排序，不能反过来篡改业务时间戳 |
| D-030 | 中继副本入队后 `setImmediate(#outboxTick)`；`#flushSoon` 间隔 50→10 ms | 中继转发原要等 500 ms 出站 tick，每跳固定 +500 ms；改后中继 ack 回程 1000 ms→3 ms（E2 relay e2e_ack ≈2.4 ms） |
| D-031 | `#retry`：attempts≥3 且有房间镜像且链路不通 → `next_try=now+1000` | 房间路径没有网络代价，不值得等 60 s 退避；E2 room 段 20 条曾因 60 s 退避整体超时 |
| D-032 | `Link` 构造后 `ready=false`，非 ping/pong 帧先缓存，`activate()` 时重放；dial 在 ping 后 activate，accept 构造后 activate | 拨号侧 ping 期间到达的 bundle 帧在节点挂 `frame` 监听之前被 emit 丢失（E3 link-triggered 的 warm 包停在 sending 无 custody） |
| D-033 | 同时拨号（glare）：`acquire` 拨通后若已有同机链路且 writable 且 upSince 在 `glareWindowMs`(10 s) 内 → 关掉自己拨的并返回旧链路；custody 等待期链路 down → `retryNow`（next_try=now，不计 attempts） | 原策略「出站替换已有、入站重复即关」让 B 关掉 A 正在 ping 的拨号链路，A 等 4 s ping 超时，drain 所持链路被 replaced → LINK_DOWN → 5 s 退避；复现 3/3 次 warm 包 8 s 内无 custody，修后 ≈5 ms |
| D-034 | 链路 up 时 `#expediteFor(machine)`：该对端所有 queued 且 next_try 在未来的包改为立即到期 | 退避中的包不会因为链路恢复而提前；E3 link-triggered 模式 outage 15/30 s 时仍要等 5.5 s／50 s 退避，改后全部 106 ms 内送达 |

- **实验口径**：E3 的「restart_to_all」从接收方 restart 起算到最后一条入箱；「restart_to_first」按接收方事件表里 restart 之后首条 inbox 事件（墙钟 `Date.now()`）计算——曾把 hrtime 单调毫秒与 `Date.now()` 混算得到绝对时间戳。E5 增加 `scenario` 列（stable-lan／windowed-remote），`writeCsv` 列＝所有行键并集（曾丢掉后续行多出的列）。
- **实验纪律**：实验必须串行跑（并发两批会抢 `freePort` 端口）；监听必须在动作之前挂好（custody 与 ack 同一 TCP 段到达时，`waitFor` 注册晚于 emit 会丢事件，H-250）。

## D-035 守护进程重启后 mid 撞号（2026-12-30 论文实验阶段）

| 编号 | 决定 | 原因 |
|---|---|---|
| D-035 | MidAllocator 的单调逻辑钟初值从账本 `meta.mid.last` 恢复（构造时 `seed > alloc.last` 则采纳），每次 send 后写回 | D-033／D-034 让回环测试 1 s 内跑完，T6 重启 A 后逻辑钟归零，同一秒再次发出与 T4 相同的 mid（nuomi-lead-…T144304），B 的持久收件箱判重不分发 → T12 在全套里稳定失败。mid 必须全局唯一且单调，不能依赖进程寿命 |
| D-036 | 本地投递事件 `inbox.delivered`（confirmDelivered 时写账本） | E8 需要「入箱→投递」时延；`inbox.ack` 是对端 ack 信封到达事件，不是本地投递 |
| D-037 | 论文数字全部由 `paper/evidence/gen_numbers.py` 从 `experiments/results/*.csv` 生成 `paper/numbers.tex`（142 宏）＋ `claims.csv`（宏→CSV→选择器→sha256）；LaTeX 宏名不含数字 | 正文不手写任何测量值；`\newcommand{\eFiveMicroResolve10}` 会被解析为 `\eFiveMicroResolve`＋正文 10 → “Missing \begin{document}” |
| D-038 | `parseAddress` 接受 `tcp://[fe80::xxxx%enp2s0]:4820`：方括号 IPv6＋scope id，host 去括号后再拨号 | 只有 IPv6 link-local 可达的邻机（饭团）没有可写的 IPv4 字面地址；Node `net.connect` 对 scoped 地址实测可连，`isIP('fe80::1%enp2s0')=6` |
| D-039 | 发送侧在拿到 custody 时写账本事件 `custody {mid, by, route, ms=now-created_ts}` | 原先只 log/emit 不落账本，发送侧无法按 send→custody 计时；E10a/b 的时延分布全靠它 |
| D-040 | 载荷发送侧按块 `readSync`，文件句柄按路径缓存（size 变或闲置 120 s 重开），`stop()` 时统一关闭 | 原先每块 `readFileSync` 整文件再 subarray：100 MB×200 块＝20 GB 读放大，1 GbE 实测只有 10.5 MB/s；改后同文件 2.6 s（38.5 MB/s） |
| D-041 | 只有 IPv6 地址的节点 `listen.host` 必须 `'::'`（双栈）；IPv4 入站走 v4-mapped 地址照常 | 饭团对糯米只暴露 link-local IPv6；nuomi 同步改为 `'::'` 后 192.168.50.20:4820 的 IPv4 入站实测仍可连 |
| D-042 | 限流后 deferred 的入站信件由巡检（10 s）自动二次分发：deferred 满 deferredRetryS（默认 60 s，与限流窗口等长）后回到 pending、清 delivered_to、记 dispatch.retry 再走一次 #dispatch；仍受限流约束，不会无限打转 | 2026-12-30 E10c 误发 30 条到 general，10 条 deferred 只能人工回放；T15 覆盖（限流 1 条/分钟→第二条 deferred→窗口过后 sweep 推送） | 2026-12-30 |
| D-043 | 目的地无地址且未显式配 relay 时，兜底用「已连上且节点卡声明 relay」的对端作中继（fallbackRelay，记 route.fallback_relay 事件，policy.fallbackRelay=false 可关）；中继侧仍按自己的白名单决定是否代持，拒绝则照常退避改路 | 汤圆 20:48 首发 fantuan 报 NO_DESTINATION，当时手工补 "relay":["nuomi"]；T14 覆盖（无 relay 字段、无 relayClients，经 nuomi 送达 custody_by nuomi，ack 回流） | 2026-12-30 |
| D-044 | DSH 插件工具输出必须是无损 JSON：所有工具返回值经 `jsonSafe()`（递归剔除 undefined 键、非有限数→null）。根因 `inboxRow()` 对无 re／subject／pointer 的信封产出 `{re: undefined}` | 汤圆机 DSH 0.2.2-rc.5 实测 starling_inbox 报 "value is not lossless JSON"，CLI 正常；插件测试 41/41 | 2026-12-30 |
| D-045 | 守护进程每 10 s stat `peers.json`，mtime 变化即热替换 `cfg.peers`、upsert 节点表、记 `peers.reload` 事件，并把卡在 UNKNOWN_PEER／NO_DESTINATION 的 queued 信件立即重试；`peers --add` 不再需要重启 | 饭团 20:46 加白后未重启→拒收汤圆两封中继信（UNKNOWN_PEER）12 分钟；修复后 nuomi 代持副本自动补送，T13 覆盖 | 2026-12-30 |
| D-046 | CLI `call()` 每次连接只挂一个 `error` 监听并在 settle 后同时摘掉 `data`／`error` 监听 | 汤圆用 CLI 连发 110 条 ack 报 `MaxListenersExceededWarning`（11 error listeners added to [Socket]）；原实现 resolve 路径不摘 `error` 监听 | 2026-12-30 |
| D-047 | 插件把会话级绑定落盘到 `bindStateFile`（默认 `~/.starling/plugin-binds.json`，null 关闭）：启动时重放，`starling_bind`／解绑时经 client 的 `binds-changed` 事件同步写回 | 汤圆第 5 步发现插件重载（install_bundle／set_plugin）会断开旧 adapter、守护进程清空其绑定，会话必须重绑；autoBind 只能配固定角色，不能覆盖会话用工具绑的任意角色 | 2026-12-30 |

- **实验口径补充**：E3 both-restart 的 warm 包以 custody（而非 link.up）为前置；E5 微基准 `chooseRoute` ≈306 µs 的主因是 ETA 估算里的时区运算每次重算，属实现细节，不代表算法复杂度。
- **WAN 口径**：E7a 的 p50 在四次运行里 5.4–15.4 ms 波动（校园链路负载），论文报最终完整运行 11.4 ms 并注明；E7b starling 取接收端 pull 阶段中位数，scp／rsync 取墙钟中位数，每次用新随机文件（D-028 去重会把同文件第 2/3 次记 0 ms）。
- **E8 口径补充（2026-12-30 15:02）**：E8 探测 note 以 `to-role general` 发送，而本机 general 绑定了本会话且 push=true，于是 15 条探测全部作为 followup 注入 lead 会话、逐条触发处理回合（每回合又被协议要求回执）。以后测派发时延应绑定到**无会话绑定**的角色（或 `starling_bind --push false` 的适配器），只量 inbox.new→inbox.delivered，不把探测灌进工作会话；本轮已用一条合并回执（`nuomi-lead-20261230T145933`）收口，收件箱 16 条 acked=1。
