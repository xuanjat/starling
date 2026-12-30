# 决策记录（leo-link）

| 编号 | 决策 | 理由 | 日期 |
|---|---|---|---|
| D-001 | mid 同秒冲突时单调前推 1 秒（`MidAllocator`），不引入随机后缀 | 房间协议以 mid 尾部定宽时间戳判新，必须保持 `<machine>-<role>-<YYYYMMDDTHHMMSS>` 形状；同秒第二条 ＋1s 对 5 机实证节律无副作用 | 2026-12-29 |
| D-002 | 架构 B：DSH 原生 Host 插件（薄客户端）＋独立守护进程 leolinkd（unix socket JSON 行） | 插件不依附会话（需求 4）；守护进程独立于 dsh-web 重启，可从外部 systemctl 救回（R-02）；同一 daemon 可被 MCP/CLI/任何 harness 复用（需求 3） | 2026-12-29 |
| D-003 | 零运行时依赖：Node 内置 node:sqlite / X25519 / Ed25519 / ChaCha20-Poly1305 | nuomi 与 a30 都能直接跑；无 npm 供应链面；MCP 适配器除外（官方 sdk） | 2026-12-29 |
| D-004 | 身份＝Ed25519 机器级白名单（peers.json），握手＝X25519 临时密钥＋身份签名，`policy.unknownPeers=closed` | 沿用房间「凭据不入房、机器级身份」原则；激光链路的「预指向」＝握手前先读对端公告 | 2026-12-29 |
| D-005 | 传输矩阵：tcp:// 直连、ssh:// 复用既有 SSH 通道（`ssh -N -L`）、relay 存储转发、room 文件镜像兜底 | 需求 2.2「方案沿用已有的东西」：用户各机之间已有 SSH 别名与房间文件通道 | 2026-12-29 |
| D-006 | 链路常驻（`persistentPeers`）＋keepalive 15s＋空闲 600s 关闭（非常驻）＋断链指数退避重连 2s→15s | 激光链路「捕获开销大→长连接不轻拆」「失链重捕→缓存对端上下文预测性重连」 | 2026-12-29 |
| D-007 | 发件箱状态机 queued→sending→custody→acked→done；退避 5s/15s/1m/5m/15m/1h 对齐接触窗口；custody 超时 1800s 改路 | 存储携带转发＋custody 确认（BPv7/LTP 思想），离线对端恢复后自动送达 | 2026-12-29 |
| D-008 | ack/card 类型信封 custody 即终态（done），不再被 ack | 避免 ack 的 ack 无限往复；中继副本看到回程 ack 经过即 done | 2026-12-29 |
| D-009 | 守护进程等待 custody 期间若链路 down 立即失败重试（不等 8s） | T6 实测：对端宕机时 RST 晚于发送，旧链路写入无回音；早失败早退避 | 2026-12-29 |
| D-010 | 部署：nuomi 用系统级模板单元 `leolink@.service`（本机已有 dsh-web.service 等同类单元，有 sudo）；a30 用用户级单元＋linger | 与各机既有运维习惯一致；R-02 外部可救回 | 2026-12-29 |
| D-011 | 监听默认 127.0.0.1（ssh:// 对端经转发到达），LAN 直连时再改 0.0.0.0 | 最小暴露面；公网可达的 a30 只开 SSH | 2026-12-29 |
| D-012 | LAN 发现双通道：①UDP 多播信标（239.255.77.77:4821，签名公告，类「信标/不确定锥扫描」）②主动握手扫描 `discovery.scan`（/24 逐址真实握手，只认白名单）。两路都只补地址，不改白名单 | nuomi 实测 ufw INPUT DROP 把多播拦掉（tcpdump 可见、socket 收不到），加固主机上多播不可靠；扫描走 TCP 出站不受入站策略影响，对端只需本来就允许的 4820 入站 | 2026-12-29 |
| D-013 | 扫描条目 3 段＝/24 展开、4 段＝单机；默认 500ms 超时、并发 32，启动 3s 后首扫、之后每 300s | nuomi 实测 /24 扫完 3.5s（400ms 超时）；频率低到不构成扫描噪声 | 2026-12-29 |
| D-014 | 房间镜像兜底：`room.mirrorDir` 共享同步夹（Syncthing/rsync/sshfs 皆可），信封原子落盘 `<dir>/<to>/inbox/<mid>.json|.md`，对端巡检扫描验签入箱；ack 也走同一夹 | 离线 WAN 的最后一跳——沿用房间「文件即消息」协议（交付协议 v1.0 通知层），任何文件同步工具都能承载；attempts≥3 且对端不可达时决策器只选 room | 2026-12-29 |
| D-015 | Linux 多播 membership 按接口加一次（每接口取首个匹配 IPv4），不按地址重复加 | 同接口第二地址 addMembership 报 EADDRINUSE（nuomi enp2s0 双地址实测） | 2026-12-29 |
| D-016 | MCP 适配器对真实守护进程的 e2e 放在 tests/e2e/mcp_real.mjs；跨包共享依赖用 createRequire(packages/mcp/package.json).resolve() 再动态 import，不在仓库根再装一份 sdk | ESM 按脚本位置解析，tests/ 下 import 不到 packages/mcp/node_modules；仓库根不重复依赖 | 2026-12-29 |
| D-017 | CLI `inbox --ack` 指定 `--id` 时只确认该条；不带 `--id` 的 `--ack` 只对 pending 列表逐条确认（默认 state=pending） | 实机首测发现旧实现无视 `--id`，把列表里每条（含已 delivered）都再确认一遍，一次发出 6 条 ack | 2026-12-29 |
| D-018 | 公网通道沿用 SSH 转发（`ssh://` 地址类）为主、Cloudflare 命名隧道 TCP 为备、中继为兜底；不暴露 4820 到公网、不自建穿透 | nuomi⇄a30 跨网段已实测；a30-oray 公网入口当前 DNS 不解析；cloudflared 快速隧道只有 HTTP；详见 docs/PUBLIC-NETWORK.md | 2026-12-29 |
| D-019 | CLI 子命令一律不依赖守护进程做文件级操作：`init --public/--scan`、`peers --add/--remove` 直接写 ~/.leolink 下的 config.json／peers.json（0600）；`start --detach` 以 detached 子进程拉起守护进程 | 汤圆等 Windows 机没有 systemd --user，并网第一步必须离线可完成；peers.json 是白名单事实源，CLI 直写避免「先有鸡还是先有蛋」 | 2026-12-30 |
| D-020 | 插件 package.json 不写 engines.dsh，只保留 engines.node ">=22.13" | 汤圆机 DSH 桌面版 0.2.2-rc.5 与本机 0.3.0-rc.4 不同版本；plugin_manager 会拦截 engines.dsh 不匹配的 prerelease，而插件运行时已按能力探测（无 sessionController 则只收发不投递） | 2026-12-30 |
| D-021 | LinkManager 的 keepalive 定时器只在 start() 里创建，构造函数不启动任何定时器；CLI 里只读卡片／状态的命令不得调用 client() | `leolink card` 构造 LeolinkNode 后进程不退出，keepalive 每 15s 经 SSH 转发拨号 a30，nuomi 事件里 link.up(rttMs null) 每 15s 刷屏、a30 侧重复入站被静默关闭 | 2026-12-30 |
| D-022 | custody 超时只对「中继代持／房间代持」的副本改路（holder=custody_by‖meta.relayer，且 holder≠to_machine、≠room），最多 3 次后标 CUSTODY_TIMEOUT_REROUTE_EXHAUSTED；目的地本人已 custody 的信封永不重发 | 实机 nuomi-lead-20261229T221538 每 30 分钟 custody.timeout→queued→重发，a30 侧每 30 分钟 inbox.dup（attempts 累计 27）；目的地已持久收件，缺的只是对端 ack，重发无意义 | 2026-12-30 |
