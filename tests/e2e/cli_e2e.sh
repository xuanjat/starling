#!/usr/bin/env bash
# CLI 端到端：两个真实 starlingd 进程（nuomi ↔ tangyuan 回环），只用 bin/starling.js 子命令驱动
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
LL() { node "$ROOT/packages/daemon/bin/starling.js" "$@"; }
T="$(mktemp -d /tmp/starling-e2e.XXXXXX)"
PA=$(python3 - <<'PY'
import socket
s=socket.socket(); s.bind(('127.0.0.1',0)); print(s.getsockname()[1]); s.close()
PY
)
PB=$((PA+1))
pids=()
cleanup() { for p in "${pids[@]}"; do kill "$p" 2>/dev/null || true; done; wait 2>/dev/null || true; rm -rf "$T"; }
trap cleanup EXIT
fail() { echo "FAIL: $*"; exit 1; }

A=(--home "$T/A" --machine nuomi); B=(--home "$T/B" --machine tangyuan)
LL init --home "$T/A" --machine nuomi --port "$PA" > "$T/A.init.json"
LL init --home "$T/B" --machine tangyuan --port "$PB" > "$T/B.init.json"
PUB_A=$(node -pe "JSON.parse(require('fs').readFileSync('$T/A.init.json','utf8')).pubkey")
PUB_B=$(node -pe "JSON.parse(require('fs').readFileSync('$T/B.init.json','utf8')).pubkey")
[ "$PUB_A" != "$PUB_B" ] || fail "两个节点公钥相同"
cat > "$T/A/peers.json" <<EOF
{"tangyuan": {"pubkey": "$PUB_B", "addresses": ["tcp://127.0.0.1:$PB"], "roles": ["lead"]}}
EOF
cat > "$T/B/peers.json" <<EOF
{"nuomi": {"pubkey": "$PUB_A", "addresses": ["tcp://127.0.0.1:$PA"], "roles": ["lead"]}}
EOF
node "$ROOT/packages/daemon/bin/starling.js" start --home "$T/A" --machine nuomi > "$T/A.log" 2>&1 & pids+=($!)
node "$ROOT/packages/daemon/bin/starling.js" start --home "$T/B" --machine tangyuan > "$T/B.log" 2>&1 & pids+=($!)
for i in $(seq 1 40); do LL status "${A[@]}" > /dev/null 2>&1 && LL status "${B[@]}" > /dev/null 2>&1 && break; sleep 0.25; done
LL status "${A[@]}" | grep -q '"machine": "nuomi"' || fail "A status 不含 machine=nuomi"
LL status "${B[@]}" | grep -q '"machine": "tangyuan"' || fail "B status 不含 machine=tangyuan"
echo "ok: 两个守护进程就绪"

# 1) 问答：A 发 ask 并等 ack；B 读收件箱并确认
LL send "${A[@]}" --to tangyuan --type ask --subject "CLI e2e 问答" --body "请确认收到" --wait 30 --expect ack > "$T/A.send.json" &
SEND_PID=$!
for i in $(seq 1 40); do LL inbox "${B[@]}" 2>/dev/null | grep -q 'CLI e2e 问答' && break; sleep 0.25; done
LL inbox "${B[@]}" | tee "$T/B.inbox.txt" | grep -q '[pending].*type=ask CLI e2e 问答' || fail "B 收件箱未见到 ask"
LL inbox "${B[@]}" --ack --delivered-to cli-session > /dev/null
wait "$SEND_PID" || fail "A 等待 ack 失败：$(cat "$T/A.send.json")"
grep -q '"result": "ack"' "$T/A.send.json" || fail "A 未得到 ack：$(cat "$T/A.send.json")"
LL queue "${A[@]}" | grep -q '"state": "acked"' || fail "A 发件箱未显示 acked"
LL inbox "${B[@]}" | grep -q '[acked]' || fail "B 收件箱未显示 acked"
echo "ok: ask→inbox→ack→acked"

# 2) 任务型（task）离线容忍：先停 B，A 发 task 入发件箱；重启 B 后送达
kill "${pids[1]}"; wait "${pids[1]}" 2>/dev/null || true
LL send "${A[@]}" --to tangyuan --type task --subject "离线任务" --task '{"title":"计算 1+1","prompt":"请计算 1+1 并回复","expect":"reply"}' > "$T/A.task.json"
grep -q '"state": "queued"' "$T/A.task.json" || fail "离线时 task 应为 queued：$(cat "$T/A.task.json")"
LL queue "${A[@]}" | grep -q '离线任务' || fail "queue 未列出离线任务"
node "$ROOT/packages/daemon/bin/starling.js" start --home "$T/B" --machine tangyuan >> "$T/B.log" 2>&1 & pids[1]=$!
for i in $(seq 1 80); do LL inbox "${B[@]}" 2>/dev/null | grep -q '离线任务' && break; sleep 0.25; done
LL inbox "${B[@]}" | grep -q 'type=task 离线任务' || fail "B 重启后未收到离线任务"
for i in $(seq 1 40); do LL queue "${A[@]}" --state custody 2>/dev/null | grep -q '离线任务' && break; sleep 0.25; done
LL queue "${A[@]}" --state custody | grep -q '离线任务' || fail "A 的 task 未进入 custody"
echo "ok: 离线 task 退避→对端重启→custody"

# 3) 节点卡与对端表
LL card --publish --to tangyuan "${A[@]}" > "$T/A.card.json"
for i in $(seq 1 20); do LL peers "${B[@]}" | grep -q '"nuomi"' && break; sleep 0.25; done
LL peers "${B[@]}" | grep -q 'nuomi' || fail "B 的 peers 表无 nuomi"
LL events "${A[@]}" --limit 50 | grep -q 'link.up' || fail "A 事件表无 link.up"
echo "ok: card.publish→peers/events"

# 4) 文件本体：send --file → data 指针 → 对端经链路分块拉取 → payload ready → sha256 一致
head -c 3000000 /dev/urandom > "$T/f.bin"
SHA=$(sha256sum "$T/f.bin" | cut -d' ' -f1)
LL send "${A[@]}" --to tangyuan --file "$T/f.bin" --subject "文件 e2e" > "$T/A.file.json"
for i in $(seq 1 80); do LL payload "${B[@]}" --state ready 2>/dev/null | grep -q "$SHA" && break; sleep 0.25; done
LOCAL=$(LL payload "${B[@]}" --state ready | node -pe "const rows=JSON.parse(require('fs').readFileSync(0,'utf8'));const r=(Array.isArray(rows)?rows:rows.rows||[]).find(x=>x.sha256==='$SHA');r?r.local_path:''")
[ -n "$LOCAL" ] || fail "B 未收到文件载荷"
[ "$(sha256sum "$LOCAL" | cut -d' ' -f1)" = "$SHA" ] || fail "B 收到的文件 sha256 不一致"
for i in $(seq 1 40); do LL queue "${A[@]}" --state custody 2>/dev/null | grep -q '文件 e2e' && break; sleep 0.25; done
LL queue "${A[@]}" --state custody | grep -q '文件 e2e' || fail "A 的 data 信封未进入 custody"
echo "ok: 文件本体 3MB 分块拉取→ready（sha256 一致）"
echo "PASS: CLI e2e（$T）"
