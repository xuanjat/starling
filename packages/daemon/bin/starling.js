#!/usr/bin/env node
import net from 'node:net';
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig, DEFAULTS } from '../src/config.js';
import { StarlingNode } from '../src/node.js';
import { ApiServer } from '../src/api.js';
import { loadOrCreateIdentity, nodekey } from '../../core/src/identity.js';
import { Discovery } from '../src/discovery.js';

const argv = process.argv.slice(2);
const cmd = argv[0] || 'help';
const flags = parseFlags(argv.slice(1));

function parseFlags(a) { const o = { _: [] }; for (let i = 0; i < a.length; i++) { const t = a[i]; if (t.startsWith('--')) { const k = t.slice(2); const v = a[i + 1] && !a[i + 1].startsWith('--') ? a[++i] : true; o[k] = v; } else o._.push(t); } return o; }
const overrides = () => ({ home: flags.home, machine: flags.machine, role: flags.role, socketPath: flags.socket, relay: flags.relay ? true : undefined, dbPath: flags.db });
const log = (o) => process.stdout.write(JSON.stringify(o, null, 2) + '\n');
const die = (m) => { process.stderr.write('error: ' + m + '\n'); process.exit(1); };

async function client() {
  const cfg = loadConfig(overrides());
  const path = cfg.socketPath;
  const socket = path.startsWith('tcp://') ? net.connect({ host: '127.0.0.1', port: Number(path.split(':')[2]) }) : net.connect(path);
  await new Promise((res, rej) => { socket.once('connect', res); socket.once('error', (e) => rej(new Error('DAEMON_DOWN: ' + path + ' (' + e.code + ')。先运行 starling start'))); });
  return { socket, cfg };
}
function call(socket, method, params = {}) {
  return new Promise((resolve, reject) => {
    let buf = ''; const id = Math.random().toString(36).slice(2);
    let onError; // D-046：应答到达即摘掉 error 监听——否则同一 socket 上连发 100+ 次调用会触发 MaxListenersExceededWarning（汤圆 21:12 批量 ack 110 条实测）
    const onData = (c) => { buf += c.toString('utf8'); let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); let m; try { m = JSON.parse(line); } catch { continue; } if (m.id === id) { socket.off('data', onData); socket.off('error', onError); m.ok ? resolve(m.result) : reject(new Error(m.error)); } } };
    onError = (e) => { socket.off('data', onData); reject(e); };
    socket.on('data', onData); socket.once('error', onError);
    socket.write(JSON.stringify({ id, method, params }) + '\n');
  });
}

async function main() {
  switch (cmd) {
    case 'help': case undefined: return printHelp();
    case 'init': {
      const cfg = loadConfig({ ...overrides(), home: flags.home });
      const id = loadOrCreateIdentity(cfg.home + '/keys');
      const file = join(cfg.home, 'config.json');
      if (!existsSync(file)) writeFileSync(file, JSON.stringify({
        machine: cfg.machine, role: cfg.role,
        listen: { host: flags.host || DEFAULTS.listen.host, port: Number(flags.port) || DEFAULTS.listen.port },
        relayClients: flags['relay-client'] ? [flags['relay-client']] : [],
        ...(flags.public ? { publicAddresses: [].concat(flags.public) } : {}),
        ...(flags.scan ? { discovery: { scan: [].concat(flags.scan) } } : {}),
      }, null, 2) + '\n', { mode: 0o600 });
      if (!existsSync(cfg.peersFile)) writeFileSync(cfg.peersFile, '{}\n', { mode: 0o600 });
      return log({ home: cfg.home, machine: cfg.machine, role: cfg.role, pubkey: id.publicKeyHex, nodekey: nodekey(id.publicKeyHex), socket: cfg.socketPath, db: cfg.dbPath, config: file, peers: cfg.peersFile });
    }
    case 'start': {
      // --detach：Windows／无 systemd 环境下后台常驻（Linux 有 systemd 时优先用单元文件）
      if (flags.detach) {
        const args = argv.slice(1).filter((a) => a !== '--detach');
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'start', ...args], { detached: true, stdio: 'ignore', windowsHide: true });
        child.unref();
        return log({ detached: true, pid: child.pid, home: loadConfig(overrides()).home });
      }
      const cfg = loadConfig(overrides());
      const node = new StarlingNode(cfg); const api = new ApiServer(node, cfg, node.log);
      await node.start(); await api.start();
      const shutdown = async (sig) => { node.log('info', 'shutdown', { sig }); await api.stop(); await node.stop(); process.exit(0); };
      process.on('SIGINT', () => shutdown('SIGINT')); process.on('SIGTERM', () => shutdown('SIGTERM'));
      break;
    }
    case 'status': { const { socket } = await client(); log(await call(socket, 'status')); socket.destroy(); break; }
    case 'send': {
      const { socket } = await client();
      const p = { to: flags.to, to_role: flags['to-role'] || flags.role, type: flags.type || 'note', subject: flags.subject, body: flags.body ?? (flags._[0] ?? undefined), at: flags.at, ttl_s: flags.ttl ? Number(flags.ttl) : undefined, pointer: flags.pointer ? JSON.parse(flags.pointer) : undefined, priority: flags.priority, re: flags.re, file: flags.file };
      if (flags.file && !flags.type) p.type = 'data';
      if (flags.task) { const t = JSON.parse(flags.task); p.type = 'task'; p.task = t; }
      if (flags.wait) { const r = await call(socket, 'request', { ...p, wait_s: Number(flags.wait), expect: flags.expect || 'ack' }); log(r); }
      else log(await call(socket, 'send', p));
      socket.destroy(); break;
    }
    case 'inbox': {
      const { socket } = await client();
      if (flags.ack && flags.id) {
        // 指定 --id 时只确认这一条（D-017：无 --id 的 --ack 会把列表里每条都确认一遍）
        const rows = await call(socket, 'inbox.list', { limit: 200 });
        const row = rows.find((r) => r.id === flags.id);
        if (!row) process.stdout.write(`(no such envelope: ${flags.id})\n`);
        else log(await call(socket, 'inbox.ack', { id: flags.id, delivered_to: flags['delivered-to'] || 'cli' }));
        socket.destroy(); break;
      }
      const state = flags.state || (flags.ack ? 'pending' : undefined);
      const rows = await call(socket, 'inbox.list', { role: flags.role, state, limit: flags.limit });
      for (const r of rows) { process.stdout.write(`[${r.state}] ${r.id} from=${r.envelope.from} type=${r.envelope.type} ${r.envelope.subject || ''}\n${r.envelope.body || ''}\n`); if (flags.ack) await call(socket, 'inbox.ack', { id: r.id, delivered_to: flags['delivered-to'] || 'cli' }); }
      if (!rows.length) process.stdout.write('(empty)\n');
      socket.destroy(); break;
    }
    case 'peers': {
      // 文件级管理（不依赖守护进程在线）：peers --add NAME --pubkey HEX [--address tcp://host:port]... [--roles a,b] [--caps a,b]；peers --remove NAME
      if (flags.add || flags.remove) {
        const cfg = loadConfig(overrides());
        const cur = existsSync(cfg.peersFile) ? JSON.parse(readFileSync(cfg.peersFile, 'utf8') || '{}') : {};
        if (flags.remove) { delete cur[flags.remove]; }
        else {
          const name = String(flags.add);
          const entry = { ...(cur[name] || {}), pubkey: String(flags.pubkey || cur[name]?.pubkey || '') };
          if (flags.address) entry.addresses = [].concat(flags.address);
          if (flags.roles) entry.roles = String(flags.roles).split(',').map((s) => s.trim()).filter(Boolean);
          if (flags.caps) entry.caps = String(flags.caps).split(',').map((s) => s.trim()).filter(Boolean);
          if (!entry.addresses) entry.addresses = [];
          if (!/^[0-9a-f]{64,}$/i.test(entry.pubkey)) die('--pubkey 须为对端 starling init/status 显示的 pubkey（SPKI DER hex）');
          cur[name] = entry;
        }
        mkdirSync(dirname(cfg.peersFile), { recursive: true, mode: 0o700 });
        writeFileSync(cfg.peersFile, JSON.stringify(cur, null, 2) + '\n', { mode: 0o600 });
        process.stderr.write('已写入 ' + cfg.peersFile + '（运行中的守护进程 10 s 内自动热加载，D-045；也可用 starling card --publish 同步节点卡）\n');
        return log(cur);
      }
      const { socket } = await client(); log(await call(socket, 'peers')); socket.destroy(); break;
    }
    case 'log': case 'events': { const { socket } = await client(); for (const e of await call(socket, 'events.tail', { limit: flags.limit || 30 })) process.stdout.write(`${new Date(e.ts).toISOString()} ${e.kind} ${JSON.stringify(e.detail)}\n`); socket.destroy(); break; }
    case 'payload': { const { socket } = await client(); log(await call(socket, 'payload.list', { state: flags.state, limit: flags.limit })); socket.destroy(); break; }
    case 'pull': { const { socket } = await client(); log(await call(socket, 'payload.pull', { id: flags.id || flags.mid || flags._[0] })); socket.destroy(); break; }
    case 'queue': { const { socket } = await client(); log(await call(socket, 'queue.list', { state: flags.state, limit: flags.limit })); socket.destroy(); break; }
    case 'link': { const { socket } = await client(); if (flags.open) log(await call(socket, 'link.open', { machine: flags.open })); else if (flags.close) log(await call(socket, 'link.close', { machine: flags.close })); else log((await call(socket, 'status')).links); socket.destroy(); break; }
    case 'card': { if (flags.publish) { const { socket } = await client(); log(await call(socket, 'card.publish', { to: flags.to || 'all' })); socket.destroy(); } else  { const cfg = loadConfig(overrides()); log(new StarlingNode(cfg).card()); process.exit(0); } break; }
    case 'scan': { const cfg = loadConfig(overrides()); const identity = loadOrCreateIdentity(join(cfg.home, 'keys')); const subs = (flags.subnet ? [].concat(flags.subnet) : cfg.discovery?.scan || []); if (!subs.length) die('用法: starling scan --subnet 192.168.50 [--subnet …] [--port 4820]'); const found = await Discovery.scan({ subnets: subs, port: Number(flags.port) || cfg.listen.port, identity, machine: cfg.machine, role: cfg.role, caps: [], timeoutMs: Number(flags.timeout) || 500, log: () => {}, allowPubkey: (m) => cfg.peers?.[m]?.pubkey || (m === cfg.machine ? identity.publicKeyHex : null) }); for (const f of found) process.stdout.write(JSON.stringify(f) + '\n'); if (!found.length) process.stdout.write('(none found in ' + subs.join(',') + ')\n'); break; }
    case 'discover': { const secs = Number(flags.seconds) || Number(flags._[0]) || 8; const seen = []; const rows = await Discovery.listen({ seconds: secs, log: () => {}, onBeacon: (i) => { seen.push(i); process.stdout.write(JSON.stringify(i) + '\n'); }, ifFilter: flags.if ? flags.if.split(',') : null }); if (!seen.length) process.stdout.write('(no beacons in ' + secs + 's)\n'); break; }
    case 'bind': { const { socket } = await client(); log(await call(socket, 'bind', { role: flags.role, sessionId: flags.session, push: flags.push !== 'false', caps: flags.caps ? flags.caps.split(',') : undefined })); socket.destroy(); break; }
    default: return printHelp();
  }
}
function printHelp() { process.stdout.write(`starling <cmd> [flags]
  init [--home DIR] [--machine NAME] [--role ROLE] [--host 0.0.0.0] [--port N] [--public tcp://ip:port] [--scan 192.168.50]
  start [--relay] [--detach] [--home DIR] [--machine NAME] [--role ROLE] [--socket PATH]
  status | peers [--add NAME --pubkey HEX [--address tcp://host:port] [--roles a,b] [--caps a,b] | --remove NAME] | queue [--state S] | log [--limit N]
  send --to MACHINE|role:R|cap:C [--to-role R] [--type note|ask|reply|data|task] [--subject S] [--body TEXT] [--at ISO] [--wait S] [--expect ack|reply] [--task JSON] [--re MID] [--file PATH]（--file：把本机文件复制进出站载荷区并生成 data 指针，由对端经链路自动拉取）
  inbox [--role R] [--state pending|pushed|deferred|delivered] [--ack [--id MID] [--delivered-to X]] [--limit N]
  scan [--subnet 192.168.50 | --subnet a.b.c.d] [--port N] [--timeout MS]   主动扫描网段（真实 SL/1 握手探测）
  log | events [--limit N]   守护进程事件（逐行 ISO kind {json}，新事件在后）
  payload [--state pending|pulling|ready|failed] [--limit N]   载荷拉取状态
  pull --id MID   对收件箱里的 data 指针手动拉取（或重试）
  link --open MACHINE | --close MACHINE
  card [--publish [--to MACHINE]]
  bind --role R [--session ID][--push false][--caps a,b]
  discover [--seconds N] [--if eth0,wlan0]   监听 LAN 发现信标（只收不发）` + '\n'); }
main().catch((e) => { process.stderr.write('error: ' + e.message + '\n'); process.exit(1); });
