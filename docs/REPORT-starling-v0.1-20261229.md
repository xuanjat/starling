# starling 总报告：学习 LO 卫星激光链路的跨设备、跨 harness agent 传输层（v0.1，2026-12-29）

> 位置：/home/dsh/workspace/ds-localLLM/starling/（git 仓，main）。研究稿在 research/，规格在 docs/SPEC-starling-v0.1.md，过程记录在 docs/PROGRESS.md、docs/DECISIONS.md、docs/MEASUREMENTS.md。

## 1. 结论

- 已交付可运行的传输层 starling（SL/1）：守护进程 starlingd（零依赖 Node）＋DSH Host 插件（已在真实 DSH 0.3.0-rc.4 安装并实机验证）＋MCP 适配器（任意 MCP 客户端可接）＋CLI。
- 在 nuomi⇄a30 两机上跨网段跑通：定向发送、等待回执、离线排队与补送、链路自愈、跨机 task 自动建会话并回执；全部自动化，会话无关（守护进程独立于 dsh-web 与任何会话）。
- 测试 80 个全绿（核心 13、集成 12、插件 37、MCP 18），另有两份 e2e 脚本（CLI、跨机）通过。
- 复用而非重造：消息头与指针格式沿用 Murmuration 房间协议 v1.4；房间镜像兜底沿用交付协议 v1.0「文件即消息」；传输沿用既有 SSH 通道；DSH 侧沿用官方 bundle 的 Host 平台 insert 机制。

## 2. 交付清单

| 组件 | 路径 | 说明 |
|---|---|---|
| 核心库 @starling/core | packages/core/src/{util,identity,envelope,linkcrypto,store,router}.js | 信封与签名、Ed25519 身份、SL/1 握手与 ChaCha20-Poly1305、sqlite 收发件箱、可达性感知路由 |
| 守护进程 @starling/daemon | packages/daemon/src/{node,link,linkmanager,api,discovery,roommirror,config}.js，bin/starling.js | 发射器（#drain/#retry）、接收器（#onBundle/#dispatch）、决策器（resolveDestination/chooseRoute/nextWindow/退避对齐窗口）；unix socket JSON 行 API；中继；LAN 多播信标＋握手扫描；房间镜像 |
| DSH Host 插件 @starling/dsh-plugin | packages/dsh-plugin/（index.js、lib/、test/、NOTES-API.md） | 全工作区全会话可见的六工具：starling_send／starling_request／starling_status／starling_inbox／starling_bind／starling_task；适配器 caps=[sessions.deliver, sessions.create] |
| MCP 适配器 @starling/mcp | packages/mcp/ | 官方 SDK，stdio，工具 starling_send／request／status／inbox／task；已对真实守护进程 e2e |
| 部署 | deploy/starling@.service、deploy/starling-user.service、deploy/README.md | nuomi 系统单元 starling@dsh；a30 用户单元 starling.service |
| 研究 | research/R0…R4 | R0 总报告与研究价值分析（37 篇参考文献）；R1 协议；R2 LEO 激光链路；R3 LAN/WAN 传输；R4 DSH 插件机制 |
| 规格 | docs/SPEC-starling-v0.1.md、docs/ENGINEERING-PLAN.md、docs/PUBLIC-NETWORK.md | 接口、状态机、测试矩阵 T1–T12、里程碑、公网通道评估 |

## 3. 架构与 LEO 映射（摘要）

四层：①会话层适配器（DSH 插件／MCP／CLI）→②本地 API（unix socket）→③starlingd（持有发件箱、收件箱、对端卡、链路）→④传输（direct tcp／ssh 转发／relay 中继／room 镜像）。

| LEO 激光链路原理 | starling 落地 |
|---|---|
| 高方向性、捕获开销大 → 长连接保持 | 拨号后 keepalive 15s，空闲 600s 才拆，常驻对端 2s 起指数重连 |
| 接触计划预分发 | 节点卡 schedule（值守时隙），nextWindow 预热 60s 建链，退避对齐窗口 |
| 存储携带转发＋custody | 发件箱 queued→sending→custody→acked→done，custody 超时 1800s 改路 |
| CGR 最早送达选路 | chooseRoute 按 ETA＋代价，粘性 1.5 防抖 |
| 快照 epoch、(plane,slot) 地址 | 对端卡带 roles/caps/epoch，mid=机器-角色-时间戳，hop≤8 |
| 信标／扫描捕获 | LAN 多播信标（239.255.77.77:4821）＋/24 握手扫描兜底 |

决策器全自动：目的地按 machine／role:（取最近在线）／cap:（取最近 3 个）解析；入站 ack→销账、reply→命中等待中的 request、绑定角色的会话→推送（限流 20 条/分）、task 无绑定→新建会话、其余入箱待 pull。

## 4. 验证矩阵

| 层 | 内容 | 结果 |
|---|---|---|
| 单测 13 | 信封签名／篡改、mid 单调、校验、房间文本、握手与 AEAD、退避／窗口／ETA／粘性、存储 | 全过 |
| 集成 12 | T4 直连入箱与 ack、T5 request 等待 reply、T6 离线退避＋双端重启持久、T7 中继、T7b 非中继拒转、T8 role 寻址、T9 card_sync、T10 未知公钥拒绝、T11 多播、T11b 扫描、T12 去重、T-room 房间兜底 | 全过，8.1s |
| 插件 37 | 客户端重连、六工具、投递模板、配置、装配 | 全过 |
| MCP 18 | 客户端 C1–C8、服务器 M1–M10 | 全过，5.8s |
| e2e | tests/e2e/cli_e2e.sh；tests/e2e/wan_a30.sh（在线往返、a30 宕机补送、nuomi 重启自愈）；tests/e2e/mcp_real.mjs | 全过 |
| 真实 DSH 实机 | 安装加载、六工具对既有会话可见、starling_bind、starling_send→a30 custody、a30 reply→本会话 followup、a30 task→自动建会话→新会话 agent 回执到 a30（≈31s）、starling_request 等 ack（≈4s） | 全过 |

## 5. 三分钟上手

守护进程（每机一次）：
```bash
starling init && starling start            # 或 systemctl --user enable --now starling
# ~/.starling/peers.json 填对端公钥（starling status 可看本机 pubkey）与地址 ["ssh://a30"]
starling send --to a30 --type ask --subject 标题 --body 正文 --wait 60
starling inbox --ack --id <mid>
```
DSH：plugin_manager install_bundle 指向 packages/dsh-plugin 目录即生效，所有会话直接有 link_* 六工具。
其他 harness（Claude Code／Codex／Gemini CLI 等 MCP 客户端）：把 `starling-mcp` 注册为 stdio MCP server 即得同能力。

## 6. 安全与边界

- 身份：Ed25519 白名单（peers.json），握手含时间窗 ±300s、一次性 nonce、X25519 临时密钥、HKDF 派生的 ChaCha20-Poly1305 计数器 nonce；未知公钥一律拒绝并记事件。
- 内容：信封签名覆盖全部头部；正文 ≤2KB、凭据样式内容拒收；大件走指针（path＋sha256＋bytes）。
- 暴露面：默认只听 127.0.0.1:4820，跨机走 SSH 转发；公网方案见 docs/PUBLIC-NETWORK.md。
- 已知边界：未实现大文件分块（走既有文件通道＋指针）；中继无防重放跨机账本（仅本机 nonce）；Windows 仅 tcp 本地 API 分支且未实测；LAN 多播在本机被 ufw 拦（已加扫描兜底）。

## 7. 下一步与待拍板

1. 真实双机 LAN（同网段）实测多播与直连——需第二台同网段主机（a30 在 172.25.8.0/24，与 nuomi 不同段）。
2. 房间兜底接 OpenViking 房间（需一个 viking:// 文件读写适配器，当前只支持本地同步夹）。
3. 公网：tlf 拍板是否开 Cloudflare 命名隧道 TCP（需账号＋域名）；或等 a30-oray DNS 恢复后用 ssh://a30-oray。
4. 把 starling 推到 GitHub（与 Murmuration 同仓 tools/ 还是独立仓）、是否替换 tools/plugin 旧版 murmuration-tools——待拍板。
5. 其他机器（汤圆 Windows／云吞／米线）安装：需各机 Node≥22.13 与插件目录；Windows 握手传输层未测。

## 8. 调研结论索引

- 协议层（R1）：MCP 无状态、A2A 要对端在线、唯一离线草案 ATP 无实现 → 缺口正是离线队列＋可达性路由，本项目的价值所在。
- LEO（R2）：12 条可迁移原理全部落入设计（§3）。
- 传输（R3）：覆盖网无离线语义；沿用 SSH／房间文件即可覆盖本舰队，不自建穿透。
- DSH 机制（R4）：Host 平台顶层 insert＝全工作区全会话可见（已实机印证）；守护进程独立于会话，符合「不依附会话」要求。

## 9. 2026-12-30 增补

- 用户三项拍板已落：①GitHub 独立仓（名 starling，等 tlf 建空仓 xuanjat/starling 并把 nuomi 的 ~/.ssh/id_ed25519_github_ack.pub 加为 write deploy key）；②先局域网——nuomi 已 listen 0.0.0.0:4820、ufw 放行 4820/tcp 与 4821/udp、扫描 192.168.50／192.168.0 两网段；域名到位后再加公网（PUBLIC-NETWORK.md 方案 B／C）；③汤圆稍后开机并网——指南 docs/ONBOARDING-tangyuan.md（9 步：身份→防火墙→白名单→守护进程→计划任务→装插件→首测→排障）。
- 实机两处根因修复：D-021（只读 CLI 子命令不得拨号，keepalive 只在 start() 创建）、D-022（custody 超时只改路中继／房间代持副本）。
- 回归：核心 13＋集成 14＋插件 38＋MCP 18＝83 全绿；cli_e2e PASS；双机守护进程已同步重启并复验 ack 回流（03:21:06Z）。
- 调研索引不变（R0 总报告＋R1–R4）。

## 10. 2026-12-30 午间增补：文件本体传输（D-023）

- 动机：用户拍板「目前先用局域网实现」后，汤圆 Windows 与 nuomi 之间没有 rsync/sshfs 通道，data 信封只传指针则文件本体过不去。
- 实现：`send --file` 把文件纳入出站载荷区并生成指针；对端入站后经同一条链路 `pull`／`pull_ok` 分块拉取（512KB stop-and-wait），校验 sha256 后落 `payload/inbox/`；发送方只给「shareRoots 内且被已投递信封引用」的文件（越界 REFUSED、未引用 NOT_REFERENCED）。CLI／API／DSH 插件／MCP 全部接入。
- 验证：T14 系列 4/4（自动拉取、越界拒绝、手动 pull、20MB 回环 409ms）；cli_e2e 第 4 步 3MB sha256 一致；真实跨机 nuomi→a30 10MB 经 SSH 转发 11.3s 送达、sha256 一致。全套 31＋38＋18＝87 绿。
- 顺手修复：`deepMerge` 顶层浅拷贝导致多节点共享嵌套配置（D-024）。
- 未做：分块流水线（吞吐受 ssh 单流限制，≈0.93MB/s）、Windows 端实测（待汤圆并网）。
