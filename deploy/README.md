# 部署

目标：守护进程 starlingd 独立于 dsh-web（R-02：dsh-web 重启不影响传输；可用 systemctl 从外部救回）。

## 1. 机器上初始化（一次性）
```bash
node ~/starling/packages/daemon/bin/starling.js init --machine <机器名> --role <角色> --host 127.0.0.1 --port 4820
```
生成 `~/.starling/`：`keys/`（Ed25519 身份）、`config.json`、`peers.json`、`starling.db`。
把输出里的 `pubkey`（节点公钥）交给对端写入 peers.json。

## 2. peers.json（白名单＝密钥＋地址＋角色；只有这里面的机器能建链）
```json
{
  "a30": {"pubkey": "<对端 pubkey>", "addresses": ["ssh://a30"], "roles": ["compute"], "caps": ["gpu"]},
  "tangyuan": {"pubkey": "<对端 pubkey>", "addresses": ["tcp://192.168.50.25:4820"], "roles": ["lead"]}
}
```
地址类型：`tcp://host:port`（局域网直连）、`ssh://[user@]host[:port]`（复用既有 SSH 通道，守护进程自动 `ssh -N -L` 转发到对端 127.0.0.1:4820）。
`config.json` 的 `persistentPeers: ["a30"]` 让该对端链路常驻（断链后指数退避重连，类比失链重捕）。

## 3. 常驻
- 有 sudo（系统级，本机 nuomi 用法）：`sudo cp starling/deploy/starling@.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now starling@dsh`
- 无 sudo（用户级，A30 用法）：`mkdir -p ~/.config/systemd/user && cp starling/deploy/starling-user.service ~/.config/systemd/user/starling.service && systemctl --user daemon-reload && systemctl --user enable --now starling`；再 `sudo loginctl enable-linger $USER` 让用户管理器在无登录时也常驻。

## 4. 验证
```bash
node ~/starling/packages/daemon/bin/starling.js status
node ~/starling/packages/daemon/bin/starling.js send --to a30 --type ask --subject 测试 --body 在吗 --wait 60 --expect ack
node ~/starling/packages/daemon/bin/starling.js inbox --ack
```
