# 测量记录（leo-link）

| 日期 | 项目 | 命令 | 结果 |
|---|---|---|---|
| 2026-12-29 | 单元测试 | `npm run test:unit` | 13/13 通过 |
| 2026-12-29 | 集成测试（回环双/三节点） | `npm run test:int` | 9/9 通过：T4 61ms、T5 6ms、T6 5.1s、T12 0.4s、T10 4ms、T7 2.5s、T7b 2ms、T8 0.5s、T9 50ms |
| 2026-12-29 | CLI 端到端 | `npm run test:e2e` | PASS（两个真实进程，约 15s） |
| 2026-12-29 | 跨机 WAN 端到端 nuomi⇄a30 | `npm run test:wan` | PASS；RTT 10–21 ms（经 ssh -N -L 转发）；守护进程 rss 77 MB；离线恢复后送达 <2s |
| 2026-12-29 | a30 兼容性 | Node v22.22.1 `node:sqlite` | 可用（ExperimentalWarning，单元已设 NODE_NO_WARNINGS=1） |
| 2026-12-29 | 集成测试（含 LAN 发现/扫描/房间兜底） | `npm test` | 25/25 通过（T11 1.08s、T11b 3.1s、T-room 86ms） |
| 2026-12-29 | MCP 适配器 | `cd packages/mcp && npm test` | 18/18 通过（C1–C8 客户端、M1–M10 服务器），5.8s |
| 2026-12-29 | 真实 /24 握手扫描（nuomi→192.168.50.0/24，400ms 超时） | `leolink scan --subnet 192.168.50 --timeout 400` | 3.47s 扫完 254 址；无邻居节点 |
| 2026-12-29 | 多播信标可达性（nuomi，ufw active/INPUT DROP） | tcpdump enp2s0 udp 4821 + 监听脚本 13s | 线上可见 1 包/10s，本机监听收不到 → 入站策略拦截（D-012） |
