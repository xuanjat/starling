# starling 工程框架与工作流程 v0.1

## 1 仓库布局

    starling/
      docs/        SPEC-starling-v0.1.md（规范）ENGINEERING-PLAN.md DECISIONS.md CHANGELOG.md MEASUREMENTS.md
      research/    R0 总报告（调研综合与研究价值分析）R1–R4 分报告
      packages/core/        纯库，零依赖：identity crypto envelope store router plan util
      packages/daemon/      starlingd：listener dialer link outbox inbox api cli
      packages/dsh-plugin/  DSH Host 平面 bundle（工具＋本地适配器）
      packages/mcp/         MCP stdio 适配器（唯一允许依赖 @modelcontextprotocol/sdk）
      tests/unit tests/integration tests/e2e
      scripts/     run-tests.sh bench.mjs deploy-a30.sh
      deploy/      systemd user unit、配置样例

## 2 工作流程（自驱动，熬夜模式）

1. 每个里程碑：先补测试（协议件测试先行）→ 实现 → npm test 全绿 → 更新 CHANGELOG → git commit（信息含里程碑号）。
2. 决策变更：写 docs/DECISIONS.md（编号 D-00x：背景/选项/决定/后果），规范随之修订并升版（v0.x）。
3. 度量：每次集成测试输出写 docs/MEASUREMENTS.md（建链、重连、E2E、RSS）。
4. 进度日志：docs/PROGRESS.md 按时间追加「做了什么/下一步/阻塞」，供用户随时查看，也是上下文压缩后的恢复点。
5. 并行分工（写域互斥）：lead＝core＋daemon＋集成＋A30；子代理 A＝R0 报告；B＝dsh-plugin；C＝mcp；D＝integration/e2e 测试脚本。接口以 SPEC §9/§10 为准，改接口先改 SPEC。
6. 质量门：node --check 全文件；node --test 全绿；零运行时依赖（core/daemon）；日志不含正文；每个 PR 式提交可独立回滚。
7. 安全门：默认 closed 白名单；bind 地址与端口写进 README；不在 R-01 通道上改道；A30 只用 tlf 用户级 systemd unit，不碰 root 与实验进程。

## 3 里程碑清单（含验收）

- M0（今天）：SPEC/PLAN/R0 落盘；骨架；npm test 空跑通过。
- M1：core 全部模块＋T1–T3。
- M2：daemon 回环两节点＋T4–T7、T9；CLI 可用。
- M3：dsh-plugin 工具注册在本会话可见＋T10；mcp 适配器用 MCP inspector 式脚本自测。
- M4：relay＋ssh 转发＋A30 部署＋T8、T11；T12 度量。
- M5：mDNS、分块传文件、面板、README/手册条目、最终汇报。

## 4 风险登记

| 风险 | 对策 |
|---|---|
| DSH API 在 0.3.0 正式版变化 | 插件只依赖 ctx.tools.register 与 sessionController 两个接口，启动时探测并降级为收件箱 pull |
| A30 Node 22.22 与本机 24 差异 | 启动自检 node:sqlite/X25519/ChaCha20，缺失则明确报错不静默 |
| Windows（汤圆）无 unix socket | 本地 API 回退 127.0.0.1:4819 |
| 上下文洪水 | 入站限流＋紧凑投递＋deferred |
| 发布方会话中断（12-09 事故） | 定时发送 at 与守护进程解耦 |
| 公网暴露 | 不开新入站；WAN 全部经既有 SSH/中继 |
