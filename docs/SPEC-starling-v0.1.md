# starling 规范 v0.1（SL/1）

>项目代号：starling（「激光传输计划」）。定位：Murmuration 的定向链路层（Directed Link Layer）——在房间（纯文本、轮询、审计）与 Matrix（人类可见实时聊天）之外，为跨设备、跨 harness 的 agent 提供定向点对点、会话感知、离线容忍、自动路由的数据与请求传输。本规范是全部实现、测试与文档的唯一依据；改动须走 docs/DECISIONS.md 记录。

## 0 设计目标与非目标

目标（对应用户工作 1–4）：
- G1 跨 harness：任何 harness（DSH、Claude Code、Codex CLI、Gemini CLI、裸脚本）经同一守护进程收发；协议与信封公开、可独立实现。
- G2 会话之上：守护进程独立于任何会话与 dsh-web 进程；可创建/指派会话执行工作；任何会话可向它发起发送请求。
- G3 LAN 与 WAN：局域网直连；公网沿用既有通道（SSH 端口转发、已有中继机 A30/云吞、OV 房间兜底），不新开公网入站。
- G4 三组件：发射器（Transmitter）、接收器（Receiver）、决策器（Decision），全部自动、轻量。
- G5 全 harness 可见：DSH 插件注册于 Host 平面，所有工作区、所有会话、所有 preset 都能看到同一组工具。
- G6 不依附会话：上下文爆炸不影响守护进程；投递给会话的只是紧凑头部（O(H)），载荷不进上下文。
- G7 复用：信封头与房间协议 v1.4 兼容；指针格式与交付协议 v1.0 兼容；鉴权沿用 dsh-rooms 的签名＋时间窗＋nonce 思路。

非目标：不做人类聊天界面（Matrix 已有）；不做远程 Shell 执行；不做通用文件同步（大文件仍走既有文件通道，链路只传指针；分块传输是可选扩展）；不替代 OV 房间的审计职能。

## 1 术语与 LEO 类比

| LEO 激光星间链路 | starling 对应物 |
|---|---|
| 星历（TLE） | 节点卡 node card：地址、角色、能力、值守时间表（接触计划） |
| 预指向（TLE 预报） | 握手前先读目标节点卡，按候选地址顺序尝试 |
| 不确定锥扫描＋信标 | mDNS 信标（可选）＋候选地址逐个探测 |
| 捕获（ATP，80 s 量级） | 建链握手（HELLO/HELLO_ACK＋密钥协商，目标 <1 s LAN） |
| 跟踪＋keepalive | 心跳 ping/pong，空闲不拆链（长连接） |
| 失链重捕（30 s 递推） | 缓存对端地址与链路上下文，指数退避预测性重连 |
| 接触计划（contact plan） | 节点卡 schedule：值守时隙窗口；窗口前预热建链，窗口内冲刷队列 |
| 存储携带转发（BPv7/LTP） | 发件箱持久化（sqlite）＋custody 转移＋端到端 ack |
| CGR 最早送达选路 | 路由器按 ETA＋代价为每个候选路径打分，make-before-break |
| 每星 4 条激光链路 | 并发链路上限（默认 8），LRU 淘汰但保活 |
| (plane, slot) 坐标 | 地址 = (machine, role, mid 时间戳) 四坐标，hop 列表防环 |

## 2 总体架构

    ┌──────────── 本机（任一 OS） ──────────────────────────────┐
    │  DSH Host 进程                 其他 harness                │
    │  ┌──────────────┐             ┌──────────────┐            │
    │  │ starling-dsh │             │ starling-mcp │  裸 CLI     │
    │  │ Host 平面工具 │             │ MCP stdio    │  starling   │
    │  │ + 本地适配器  │             │              │            │
    │  └──────┬───────┘             └──────┬───────┘   │        │
    │         │  unix socket / 127.0.0.1 JSON 行协议           │
    │  ┌──────▼──────────────────────────────────────▼───────┐  │
    │  │ starlingd 守护进程（systemd user unit）                 │  │
    │  │ 决策器 → 发射器（发件箱/路由/建链） → 接收器（监听/入库）│  │
    │  │ 存储：$STARLING_HOME/starling.db（sqlite）               │  │
    │  └──────┬───────────────────────────────────────────────┘  │
    └─────────┼──────────────────────────────────────────────────┘
       LAN 直连 TCP        WAN：SSH 转发 / 中继机 starlingd --relay   / OV 房间镜像（兜底）

守护进程是唯一的状态持有者；插件与 MCP 只是「本地适配器」（adapter）：向守护进程登记本 harness 能做什么（投递到会话、创建会话），并订阅入站事件。守护进程对 harness 一无所知。

## 3 身份、密钥与信任

- 节点身份 = 机器名 machine（与房间坐标一致，如 nuomi、tangyuan、a30），角色 role 单独标注。
- 每节点一对 Ed25519 身份密钥（$STARLING_HOME/keys/id_ed25519.{pem,pub}），公钥指纹 sha256 前 16 字节 hex 作 nodekey。
- 信任模型：白名单。$STARLING_HOME/peers.json 列出 {machine → pubkey(hex)、addresses[]、roles[]、caps[]、schedule[]、relay}。未知 machine 或公钥不匹配 → 拒绝并记事件。策略 open/closed 可配，默认 closed。
- 链路加密：握手时双方各出 X25519 临时密钥，用身份密钥签名临时公钥＋时间戳＋nonce（Noise-XX 简化），双方派生方向密钥（HKDF-SHA256，盐 = 握手转录哈希），之后所有帧 ChaCha20-Poly1305 加密（12 字节计数器 nonce）。实现只用 Node 内置 crypto。
- 防重放：±300 s 时间窗＋一次性 nonce 缓存（sqlite nonces 表）；信封层按 mid 去重（发件箱/收件箱主键）。
- 红线：信封 body 不得含凭据（正则扫描 token/password/BEGIN PRIVATE KEY，命中拒发）；链路不传 Shell 命令；守护进程不执行任何远端指令。

## 4 信封格式 SL/1（与房间协议 v1.4 兼容）

线上为 UTF-8 JSON 对象；签名字段 sig = Ed25519(身份私钥, sha256(canonical(header)))，canonical = 按 key 字典序排序、无空白、UTF-8。

| 字段 | 类型 | 必填 | 说明 |
|---|---|---|---|
| v | int | 是 | 1 |
| mid | string | 是 | <machine>-<role>-<YYYYMMDDTHHMMSS>[-<seq>]，尾部定宽时间戳 O(1) 判新 |
| from / role | string | 是 | 四坐标前两维 |
| to / to_role | string | 是 | 目标机器；to_role 可为具体角色、general 或 * |
| ts | string | 是 | ISO-8601 带时区 |
| type | string | 是 | ask / reply / note / data / ack / task / card |
| re | string | 否 | 回复/回执指向的 mid |
| subject | string | 否 | ≤120 字符，供会话不读正文即可决策 |
| body | string | 否 | 内联正文，UTF-8 ≤2048 字节；超出转 pointer |
| pointer | object | 否 | {path, sha256, bytes}（交付协议 v1.0 指针） |
| task | object | 否 | type=task 时：{title, prompt ≤8KB, reply_by, priority} |
| card | object | 否 | type=card 时：节点卡（§5） |
| ttl_s | int | 否 | 默认 604800（7 天），过期进 expired |
| hop | string[] | 是 | 经过的 machine 列表，防环；>8 跳丢弃 |
| route_hint | string | 否 | 发射器填写：direct / relay:<name> / room |
| sig | string | 是 | 十六进制签名 |

控制帧（不经信封签名，受链路加密与握手认证保护）：hello、hello_ack、ping、pong、bundle、custody、ack、card_sync、error。

## 5 节点卡（星历）与接触计划

card = {machine, nodekey, roles[], caps[], addresses[{proto:"tcp"|"ssh"|"room", host, port, prio}], relay:[machine...], schedule:[{dow:[1..7], start:"HH:MM", end:"HH:MM", tz:"Asia/Shanghai"}], ts, seq}。
- 来源优先级：本机 peers.json 配置 > 对端最近一次 card 信封（持久化到 peers 表）> mDNS 发现（可选）。
- 接触计划：nextWindow(machine, now) 给出下一窗口起点；发射器在窗口前 pre_heat_s（默认 60 s）预热建链，窗口内优先冲刷该目标队列。
- 房间发布面：节点卡可镜像追加到房间 guides/nodes/<machine>.md（纯文本 JSON 块），让无直连的节点也能读星历。

## 6 发射器（Transmitter）

职责：接收本地 API 的 send 请求 → 构造/校验信封 → 写发件箱（state=queued）→ 路由器选路 → 建链（或复用）→ 发送 bundle 帧 → 收 custody/ack → 更新状态。
发件箱状态机：queued → sending → custody（下一跳已持久化）→ acked（端到端回执）→ done；sending 失败 → queued（attempts+1，next_try_ts 按退避 5 s、15 s、1 m、5 m、15 m、1 h，并对齐到下一接触窗口）；超过 ttl_s → expired。
- custody 语义：下一跳回 custody 后，本跳对该路由停止重传，但保留副本直至端到端 ack；若 custody_timeout_s（默认 1800 s）内无 ack 且存在其他候选路径 → 改路重发（make-before-break）。
- 链路池：每对端最多 1 条活动链路，全局上限 max_links（默认 8）；空闲 keepalive_s（默认 15 s）心跳，idle_close_s（默认 600 s）空闲关闭；失链后按退避重连并优先使用最近成功地址（预测性重连）。
- 并发：每链路串行发送（帧有序），不同对端并行。

## 7 接收器（Receiver）

- 监听：TCP 监听 address:port（默认 0.0.0.0:4820，可配）；每条入站连接执行握手；失败即关。
- 入库：验证信封签名（按 from 的白名单公钥）、时间窗、mid 去重、hop 防环 → 写收件箱（state=pending）→ 回 custody（已持久化）。
- 转发：若 to ≠ 本机且本机在 hop 允许的中继集合（relay 模式或对端卡声明 relay 包含本机）→ 入本机发件箱转发（存储携带转发）；否则回 error:NO_ROUTE。
- 回执：当入站信封被本地适配器确认投递（或入收件箱即视为「已接收」）→ 发 ack（re=mid）回源；task 类在适配器创建会话后发 ack。

## 8 决策器（Decision）

全部为确定性规则＋查表（纯函数，可单测）；LLM 辅助为可选插件（Phase 3，超时 2 s 回退规则）。
8.1 目标解析 resolveDestination(to, to_role)：
- to 为具体 machine → 直接；
- to=role:<name> → 节点卡中持有该角色的在线机器（多个时按 last_seen 最新）；
- to=cap:<name> → 声明该能力的机器集合（组播，逐个入队，最多 3 个）。
8.2 选路 chooseRoute(peer, envelope, now)：
- 候选：direct（卡中每个 tcp 地址）、relay:<r>（卡中 relay 或全局 relays）、room（房间镜像可用时）。
- ETA 估计：链路在线 → rtt；对端最近 90 s 可达 → 连接耗时（默认 0.3 s）；否则 → nextWindow − now；room → 下一值守时隙。
- 代价：bytes/1e6×w_cost（w_cost=10 s/MB），priority=high 乘 0.5。
- 分值 = ETA + 代价；取最小；若当前路由分值 ≤ 最小值×1.5 则保持当前路由（粘性，少切换）。
8.3 入站分发 dispatchInbound(envelope, bindings)：
- type=ack → 更新发件箱，并唤醒等待中的 request；
- type=reply → 若 re 对应等待中的 request → 回给请求方会话；否则按 to_role 走；
- to_role 命中本地绑定（bindings: role → {adapter, sessionId, push}）→ 推送；
- type=task 且无绑定 → 交给声明 caps 含 sessions.create 的适配器创建会话；失败入 inbox:tasks；
- 其余 → 入对应 to_role 收件箱（默认 general），等会话 pull。
- 限流：每会话每分钟最多 20 条投递、每条投递 ≤ 2.5 KB（头部＋正文）；超出入收件箱并标记 deferred。
8.4 出站策略：凭据扫描、大小限制、白名单、ttl、优先级排序（ack>reply>ask/task>data>note，同级按 ts）。

## 9 本地 API（守护进程 ↔ 适配器/CLI）

传输：unix socket（Linux/macOS：$XDG_RUNTIME_DIR/starling/<machine>.sock，权限 0600）；Windows 用 127.0.0.1:4819。协议：JSON 行（一行一请求/响应），请求 {id, method, params}，响应 {id, ok, result|error}；事件推送 {event, params}。
方法：status；send{to,to_role,type,subject,body,pointer,task,ttl_s,at}；request{同 send, wait_s, expect:"ack"|"reply"}；inbox.list{role,limit,state}；inbox.ack{id}；bind{role,sessionId,push,caps[]}；unbind{role}；peers；card.publish；link.open{machine}；link.close{machine}；queue.list；events.tail{limit}。
事件：inbound{envelope}、delivered{id,to}、link.up/link.down{machine}、ack{mid}、session.created{taskId,sessionId}（适配器上报）。
at 参数：定时发送（接触计划驱动，消除「发布方会话中断」单点）。

## 10 DSH 插件 starling-dsh

- 打包：bundle，cordis.patch.yml 顶层 insert（Host 平面，先例 murmuration-tools），name=starling-tools，inject=["tools"]；config:{machine, socket}。engines.dsh "^0.3.0-rc.4"。
- 工具（全工作区、全会话、全 preset 可见）：starling_send、starling_request、starling_status、starling_inbox、starling_bind、starling_task。参数用 JSON Schema；返回紧凑 JSON（≤2 KB）。
- 本地适配器：apply 内连 unix socket，caps=["sessions.deliver","sessions.create"]；会话投递优先 sessionController.resolveAgent(sessionId).steer/followup，失败则退化为收件箱 pull；starling_task 对本机新会话 → sessionController.create 后 followup（写法照 dsh-schedule runtime）。待复核项见 R4 Q3/Q4。
- 插件不持有状态；守护进程不在时工具返回明确错误与修复指引。

## 11 MCP 适配器 starling-mcp

- 依赖官方 @modelcontextprotocol/sdk，stdio 传输；工具与 §10 同名同参（去掉 link_ 前缀冲突时加 starling_）；caps=["sessions.deliver"]（只能把入站内容作为下一次工具结果返回，不能主动创建会话——这是 MCP 无状态模型的边界，文档如实说明）。
- 适用：Claude Code、Codex CLI、Gemini CLI、Cursor 等任何支持 MCP 的 harness。

## 12 传输矩阵

| 路径 | 适用 | 依赖 | 离线语义 |
|---|---|---|---|
| direct tcp | 同 LAN | 0.0.0.0:4820 可达 | 对端离线 → 入发件箱等待窗口 |
| ssh 转发 | WAN（现有 SSH 通道） | ssh -N -L 4830:127.0.0.1:4820 <host>（守护进程可代起） | 同上 |
| relay | WAN（中继机 A30/云吞常驻 starlingd --relay） | 对端能出站连中继 | 中继持久化 custody，收方上线后送达 |
| room | 兜底 | 房间镜像目录（本地路径或 sshfs/Syncthing/rsync 同步夹） | 天然异步；ETA 以值守时隙计 |

### 12.1 地址发现（激光链路的「信标 / 不确定锥扫描」）

地址发现只负责把 `tcp://` 地址补进 peers 表，不改白名单（身份仍由 peers.json 的 Ed25519 公钥决定）。两路并存，任一命中即可：

| 通道 | 机制 | 适用 | 配置 |
|---|---|---|---|
| 多播信标 | UDP 239.255.77.77:4821，每 10s 广播签名公告 {machine,role,port,caps,ts,idPub,sig}；收到已知对端的信标即 peerUpsert(addresses=[tcp://源地址:port], source=lan) | 普通家用/办公 LAN（无入站过滤） | `discovery.enabled`（默认 true）、`intervalS`、`interfaces`、`mcastIf`；主机开了 ufw/INPUT DROP 时收不到（nuomi 实测），需放行 `ufw allow in on <if> to 239.255.77.77 port 4821 proto udp` |
| 主动握手扫描 | 对 `discovery.scan` 列出的 /24（3 段）或单机（4 段）逐址发起真实 SL/1 握手（500ms 超时、并发 32），验对端 hello_ack 自签名→查白名单→补地址，探测完即断（不建链） | 加固主机、多播被拦、对端只开 4820 入站 | `discovery.scan: ["192.168.50"]`、`scanIntervalS`（300）、`scanPort`、`scanTimeoutMs`、`scanConcurrency`；启动 3s 后首扫 |

被扫描方仍按 `policy.unknownPeers=closed` 拒绝非白名单来源（握手 UNKNOWN_PEER），所以扫描成功的前提是双方互列公钥——发现的只是「地址」，不是「信任」。

## 13 安全与红线（硬）

R-01 不在唯一管理通道上在线改道（守护进程不动 ssh 配置）；R-02 失败后可从外部救回（systemd unit、socket 路径固定、所有状态在 sqlite 可用 CLI 读）；默认 closed 白名单；不开 Shell；不传凭据；日志只记元数据不记正文（正文留在库中，受文件权限 0600 保护）。

## 14 测试矩阵（验收口径）

| 编号 | 层级 | 场景 | 通过标准 |
|---|---|---|---|
| T1 | 单元 | 信封 canonical/sign/verify、篡改检测 | 篡改任一字段 verify=false |
| T2 | 单元 | 路由器 ETA/代价/粘性、nextWindow | 表驱动用例全过 |
| T3 | 单元 | 退避序列、ttl、优先级排序 | 边界值全过 |
| T4 | 集成 | 两节点回环 A→B note/ask/reply | B 收到且 ack 回 A，E2E <1 s |
| T5 | 集成 | B 离线时 A 发 10 条，B 上线 | 全部送达、顺序保持、custody→acked |
| T6 | 集成 | A 重启后发件箱仍在 | 未 ack 的 bundle 继续重发 |
| T7 | 集成 | 重放/坏签名/未知节点 | 拒绝且事件可查 |
| T8 | 集成 | relay 模式三方 | A→relay→B 离线存储后送达 |
| T9 | 集成 | 入站分发到绑定会话、限流 | 推送/入箱/deferred 正确 |
| T10 | e2e | DSH 插件工具在会话可见、starling_send 到另一节点 | 本会话调用成功 |
| T11 | e2e | nuomi↔A30 经 SSH 转发/relay | 跨机往返 <2 s |
| T12 | 集成 | 同一信封重复投递 | 只入箱一次、只分发一次 |
| T13 | 集成 | LAN 多播信标：对端地址未知，仅凭签名信标补地址后直连 | 回环 lo 上 beacon→peers→custody |
| T14 | 集成 | LAN 握手扫描：多播关闭，仅配单机条目 | 探测→peers→custody |
| T15 | 集成 | 房间镜像兜底：双方互不知地址，仅共享同步夹 | 落盘→对端 sweep 入箱→ack 经同一夹回程→acked |
| T16 | 度量 | 建链时延、重连时延、吞吐、RSS、/24 扫描耗时 | 记录到 docs/MEASUREMENTS.md |

## 15 里程碑

M0 文档与骨架 → M1 核心库（身份/信封/存储/路由/计划）→ M2 守护进程（握手/帧/收发/API/CLI）→ M3 DSH 插件＋MCP → M4 WAN（relay、ssh 转发、A30）→ M5 发现与兜底（多播信标、握手扫描、房间镜像）→ M6 加固（分块传文件、面板、文档、手册）。

状态（2026-12-29 21:30）：M0–M2、M4 完成；M3 的 MCP 完成、DSH 插件实现中；M5 完成实现与回环测试（真实 LAN 需第二台同网段主机，当前 nuomi 所在 192.168.50.0/24 无邻居）。

## 16 载荷分块拉取（D-023，2026-12-30 增补）

- 语义信道只走指针；文件本体经同一条 SL/1 链路拉取（LEO 对位：接触窗口内传大宗载荷）。发送方 `send {file}`／`--file`：守护进程把文件纳入出站载荷区 `~/.starling/payload/outbox/<sha256前16>-<name>`（已在该目录或 shareRoots 内则原地引用），信封 type 自动为 data、pointer={path,sha256,bytes,name}。
- 链路帧新增：`pull{id,mid,sha256,path,offset,len}` → `pull_ok{id,offset,data(base64),total,eof}` 或 `pull_err{id,error}`。发送方只响应 shareRoots 内（`payload.dir/outbox` 与用户配置 `payload.shareRoots`）且被某条已投递信封的 pointer.sha256 引用的文件；越界回 REFUSED、未引用回 NOT_REFERENCED。
- 接收方：入站 data → `payload.autoPull` 为真则立即拉取；512KB stop-and-wait 写 `payload/inbox/<sha256>.part`，逐块累加、终校 sha256 → rename `<sha256前16>-<name>` → payloads.state=ready，事件 `payload.ready{mid,sha256,bytes,local_path,from,ms}`。错误分类：CHUNK_TIMEOUT／LINK_DOWN／ECONN／PULL_TIMEOUT／NO_ROUTE／ETIMEDOUT → pending（巡检 10s 一次，源机链路在即重拉）；REFUSED／NOT_REFERENCED／SHA256_MISMATCH／SIZE_MISMATCH／TOO_LARGE → failed，事件 `payload.failed{retriable:false}`。
- API 新增 `payload.list{state,limit}`、`payload.pull{id|mid}`；`inbox.list` 每行附 `payload{state,bytes,local_path,error}`；`status.payload` 为按状态计数。CLI：`send --file`、`payload [--state]`、`pull --id`。DSH 工具与 MCP 工具 `*_send` 接受 `file`。
- 上限：单文件 `payload.maxBytes` 默认 512MiB；总超时 `payload.timeoutS` 600s；单块超时 20s。
