# 部署

目标：守护进程 starlingd 独立于 dsh-web（R-02：dsh-web 重启不影响传输；可用 systemctl 从外部救回）。

## 1. 机器上初始化（一次性）
```bash
node ~/starling/packages/daemon/bin/starling.js init --machine <机器名> --role <角色> --public tcp://<本机地址>:4820
```
生成 `~/.starling/`：`keys/`（Ed25519 身份）、`config.json`、`peers.json`、`starling.db`。
`--public` 是本机对外地址，会随节点卡同步给对端；只有 IPv6 链路本地地址时写 `tcp://[fe80::…%enp2s0]:4820`，并把 `listen.host` 设为 `::`（实录见 docs/ONBOARDING-fantuan.md）。
把 `starling status` 输出里的 `pubkey` 交给对端写入 peers.json。

用 `peers` 子命令代替手改 JSON：
```bash
node ~/starling/packages/daemon/bin/starling.js peers --add <对端> --pubkey <pubkey> --address tcp://<对端地址>:4820 --roles <角色> --caps <能力>
```
peers.json 每 10 s 热加载，改完不用重启（D-045）。

## 2. peers.json（白名单＝密钥＋地址＋角色；只有这里面的机器能建链）
```json
{
  "beta": {"pubkey": "<对端 pubkey>", "addresses": ["tcp://192.168.50.30:4820"], "roles": ["compute"], "caps": ["gpu"]},
  "gamma": {"pubkey": "<对端 pubkey>", "addresses": ["ssh://gamma"], "roles": ["lead"]}
}
```
地址类型：`tcp://host:port`（局域网直连）、`ssh://[user@]host[:port]`（复用既有 SSH 通道，守护进程自动 `ssh -N -L` 转发到对端 127.0.0.1:4820）。
Windows 对端（DSH 0.2.2）入站常被防火墙挡：让它主动拨出，把对方列进它自己的 `persistentPeers`，见 docs/ONBOARDING-tangyuan.md。
`config.json` 的 `persistentPeers: ["beta"]` 让该对端链路常驻（断链后指数退避重连，类比失链重捕）。

## 3. 常驻
- 有 sudo（系统级，本机 nuomi 用法）：`sudo cp starling/deploy/starling@.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now starling@dsh`
- 无 sudo（用户级，饭团用法）：`mkdir -p ~/.config/systemd/user && cp starling/deploy/starling-user.service ~/.config/systemd/user/starling.service && systemctl --user daemon-reload && systemctl --user enable --now starling`；再 `sudo loginctl enable-linger $USER` 让用户管理器在无登录时也常驻。
- Windows：没有 systemd，用 `schtasks /Create /TN starling /SC ONLOGON /TR "<node 路径> …\\starling.js start --detach"` 开机自启（见 ONBOARDING-tangyuan.md 第 4 步）。

## 4. 验证
```bash
node ~/starling/packages/daemon/bin/starling.js status
node ~/starling/packages/daemon/bin/starling.js send --to beta --type ask --subject 测试 --body 在吗 --wait 60 --expect ack
node ~/starling/packages/daemon/bin/starling.js inbox --ack
```

更新代码后：`git pull && sudo systemctl restart starling@$USER`（用户级去掉 sudo、用 `systemctl --user`）。DSH 插件改完用 plugin_manager `set_plugin` 重载。
