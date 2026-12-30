# 测量记录（starling）

| 日期 | 项目 | 命令 | 结果 |
|---|---|---|---|
| 2026-12-29 | 单元测试 | `npm run test:unit` | 13/13 通过 |
| 2026-12-29 | 集成测试（回环双/三节点） | `npm run test:int` | 9/9 通过：T4 61ms、T5 6ms、T6 5.1s、T12 0.4s、T10 4ms、T7 2.5s、T7b 2ms、T8 0.5s、T9 50ms |
| 2026-12-29 | CLI 端到端 | `npm run test:e2e` | PASS（两个真实进程，约 15s） |
| 2026-12-29 | 跨机 WAN 端到端 nuomi⇄a30 | `npm run test:wan` | PASS；RTT 10–21 ms（经 ssh -N -L 转发）；守护进程 rss 77 MB；离线恢复后送达 <2s |
| 2026-12-29 | a30 兼容性 | Node v22.22.1 `node:sqlite` | 可用（ExperimentalWarning，单元已设 NODE_NO_WARNINGS=1） |
| 2026-12-29 | 集成测试（含 LAN 发现/扫描/房间兜底） | `npm test` | 25/25 通过（T11 1.08s、T11b 3.1s、T-room 86ms） |
| 2026-12-29 | MCP 适配器 | `cd packages/mcp && npm test` | 18/18 通过（C1–C8 客户端、M1–M10 服务器），5.8s |
| 2026-12-29 | 真实 /24 握手扫描（nuomi→192.168.50.0/24，400ms 超时） | `starling scan --subnet 192.168.50 --timeout 400` | 3.47s 扫完 254 址；无邻居节点 |
| 2026-12-29 | 多播信标可达性（nuomi，ufw active/INPUT DROP） | tcpdump enp2s0 udp 4821 + 监听脚本 13s | 线上可见 1 包/10s，本机监听收不到 → 入站策略拦截（D-012） |
| 2026-12-29 | MCP 适配器对真实守护进程（nuomi starlingd + a30 在线） | `cd packages/mcp && node ../../tests/e2e/mcp_real.mjs` | PASS；listTools 131ms；send→a30 custody 1.1s |
| 2026-12-29 | DSH 插件单元测试 | `cd packages/dsh-plugin && npm test` | 36/36 通过（client 11、tools 8、deliver 4、config 3、plugin 10），2.1s |
| 2026-12-29 | 真实 DSH 0.3.0-rc.4 安装加载 | plugin_manager install_bundle → starling_status | applied；插件连 /tmp/starling/nuomi.sock，适配器 caps=[sessions.deliver,sessions.create]，peers a30 rtt 11ms |
| 2026-12-29 | 真实 DSH 出站／入站／建会话 | starling_send→a30；a30 reply→本会话；a30 task→新会话→reply→a30 | note 4s 内 custody；reply 投递 delivered；task 建会话并回 reply 到 a30 收件箱，全程 ≈31s |
| 2026-12-29 | 真实 DSH starling_request 等待 ack | 后台任务 4s 后 a30 确认 | result:"ack" by:"a30"，elapsed 4s（wait_s 40） |
| 2026-12-29 | 全套回归（ack state 加固后） | 根目录 node --test ＋ 两包 npm test | 80/80（核心 13、集成 12、插件 37、MCP 18） |
| 2026-12-29 | 真实 DSH starling_request（加固后） | 后台任务 5s 后 a30 确认 | {"result":"ack","state":"acked","by":"a30"}，≈4s |
| 2026-12-29 | 公网入口 a30-oray 可达性（nuomi） | ssh -p 12819 tlf@tw11052hb8198.vicp.fun | DNS 不解析（Name or service not known）；跨网段走 172.25.8.81 SSH 转发 rtt 9ms |
| 2026-12-30 | link.up 刷屏根因复现 | `starling card` 旧实现驻留进程 | nuomi 事件 03:14:32–03:15:17Z 每 15s 一条 link.up reason persistent rttMs null；修复后 T13b 断言 0 条新增 |
| 2026-12-30 | 直达 custody 重发实机记录 | events 与 a30 inbox.dup | a30 侧 17:16、17:46、18:16、18:46Z 各一次 dup；nuomi attempts 27；修复后 T13 断言超时后仍 custody、无 custody.timeout |
| 2026-12-30 | 全套回归（D-021／D-022 后） | node --test tests/unit/*.test.js tests/integration/*.test.js | 27/27，8.1s |
| 2026-12-30 | /24 网段扫描（nuomi，192.168.50） | starling scan --timeout 400 | 3.47s 扫完，暂无其他节点（a30 在另一网段） |
| 2026-12-30 | 载荷回环吞吐（T14d） | 20MB 随机文件 sendFile→pull，512KB stop-and-wait | 409ms（≈49MB/s），sha256 一致 |
| 2026-12-30 | 跨机载荷（nuomi→a30，ssh://a30 转发链路，RTT 11–33ms） | `starling send --to a30 --file <10MB>` | payload.ready ms=11304（≈0.93MB/s），a30 本地 sha256 一致；墙钟 11.8s（含 0.5s 轮询粒度） |
| 2026-12-30 | 全套回归（D-023／D-024 后） | node --test 核心＋集成；插件 npm test；MCP npm test；cli_e2e.sh | 31/31＋38/38＋18/18＋e2e PASS |
| 2026-12-30 | 全套回归（含 file 参数用例） | 核心＋集成 31/31；插件 39/39；MCP 19/19 | 合计 89 绿 |
| 2026-12-30 | E3 离线容忍（回环） | backoff-only／link-triggered × outage 5/15/30/60 s | backoff-only 507/5637/50587/20686 ms（attempts 2/3/4/4）；link-triggered 106/107/106/106 ms，首条 20/20/19/19 ms；both-restart 603 ms |
| 2026-12-30 | E2 四路径（512 B） | direct／direct+ack／relay／room | custody 0.78 ms；含 ack 1.31 ms；relay custody 0.94 ms、e2e 2.39 ms；room custody 22.0 s（3 次退避后切换） |
| 2026-12-30 | E7a WAN 时延（nuomi→a30，ssh 转发，n=50） | starling send note→custody | p50 11.42／p95 22／max 32 ms（四次运行 p50 5.4–15.4 ms 波动） |
| 2026-12-30 | E7b WAN 文件（1 MB／10 MB，3 次） | starling send --file vs scp vs rsync | starling 0.8／6.95 s（pull 阶段中位）；scp 0.8／4.39 s；rsync 0.6／6.34 s；sha256 9/9 一致 |
| 2026-12-30 | E8 投递时延（a30→nuomi to-role general，n=5） | inbox.new→inbox.delivered | 5/6/5/5/6 ms；守护进程 RSS nuomi 121.6 MB、a30 119.2 MB |
| 2026-12-30 | 全套回归（D-035 后） | node --test --test-concurrency=1 核心＋集成 | 32/32 绿 |
| 2026-12-30 20:36 | E10a LAN 真机（nuomi→tangyuan，Windows／DSH 0.2.2，校园网 172.27/16，n=50） | starling send note→custody 账本事件 | p50 5／p95 7／max 8 ms，route direct |
| 2026-12-30 20:37 | E10b LAN 真机（nuomi→fantuan，IPv6 link-local，n=50） | 同上 | p50 5／p95 7／max 12 ms，route direct |
| 2026-12-30 20:38 | E10c 反向（fantuan→nuomi to-role probe，n=30） | fantuan 账本 send→custody | p50 2／p95 4／max 6 ms |
| 2026-12-30 20:39 | E10d 文件（nuomi→fantuan，D-040 前） | starling send --file vs scp | starling 1 MB 33 ms／10 MB 361 ms／100 MB 9560 ms（10.5 MB/s）；scp 0.22／0.39／1.11 s；sha256 3/3 一致 |
| 2026-12-30 20:43 | E10d 文件（D-040 后，同机同尺寸新文件） | 同上，CSV 落 e10d_file_fantuan.csv | starling 31／250／2600 ms（1 MB 32.3、10 MB 40、100 MB 38.5 MB/s）；scp 0.223／0.459／1.127 s；sha256 3/3 一致 |
| 2026-12-30 20:43 | E10e RTT 采样（60 s，每 2 s） | status rttMs | tangyuan min/med/max 2/5/9 ms（n=30）；fantuan 1/2/2 ms（n=30） |
| 2026-12-30 20:41 | 全套回归（D-040 后） | node --test 核心＋集成（含 relay） | 核心 13/13、集成 19/19 绿 |
| 2026-12-30 21:03 | E10f 两跳中继 fantuan→nuomi(relay)→tangyuan（CSV e10f_relay.csv） | 饭团 CLI 循环 30 条 to-role probe；hop1＝饭团账本 send→custody_by nuomi；hop2＝nuomi 账本中继副本→custody_by tangyuan 的 ms（各跳用本机时钟，无跨机相减） | 30/30 送达；hop1 p50/p95/max 2/2/2 ms；hop2 4/5/6 ms；合计 p50/p95/max 6/7/8 ms；custody_by 全为 nuomi，第二跳走汤圆主动拨入的常驻链路 |
| 2026-12-30 20:58–21:00 | 中继补送实测（D-045 部署后） | 汤圆 20:48/20:49 两封经 nuomi 中继，饭团拒收 UNKNOWN_PEER 至 21:00；部署 D-045 后 nuomi 代持副本 attempts 6 自动补送，custody_by fantuan，饭团收件箱 21:01 入箱、ack 回流 done | 存储转发跨中继成立：副本在 nuomi 排队 ≈12 分钟不丢 |
| 2026-12-30 21:00 | 全套回归（D-044/D-045 后） | node --test 核心＋集成（含 relay、T13 热加载）＋插件＋MCP | 核心 13/13、集成 20/20、插件 41/41、MCP 19/19 绿（93） |
| 2026-12-30 21:10 | 全套回归（D-042/D-043 后） | 同上，集成须 --test-concurrency=1 串行（并行跑 5 个文件因端口/临时目录冲突误报） | 核心 13/13、集成 22/22（新增 fallback.test.js T14/T15）、插件 41/41、MCP 19/19 绿（95） |
