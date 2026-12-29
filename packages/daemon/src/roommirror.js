import { readdirSync, readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { verifyEnvelope } from '../../core/src/envelope.js';

/** 房间文件镜像（存储携带转发兜底）：任何同步文件夹（Syncthing/git/rsync/sshfs）都可作"接触计划外的慢速链路"。
 *  布局：<dir>/<machine>/inbox/<mid>.json（机器记录）＋<mid>.md（人读审计）；ack 也是一封 ack 类型信封，经同一文件夹回程。
 *  类比：DTN 的 bundle 落盘等待下一次"接触"（同步）。 */
export class RoomMirror {
  constructor({ dir, machine, verifyPubkey, log }) { this.dir = dir; this.machine = machine; this.verifyPubkey = verifyPubkey; this.log = log; }
  #inboxDir(machine) { return join(this.dir, machine, 'inbox'); }
  /** 把信封落盘到对端收件目录（幂等：同 mid 覆盖写）。返回写入路径。 */
  put(envelope, roomText) {
    const d = this.#inboxDir(envelope.to); mkdirSync(d, { recursive: true });
    const tmp = join(d, envelope.mid + '.json.tmp');
    writeFileSync(tmp, JSON.stringify(envelope), { mode: 0o644 }); renameSync(tmp, join(d, envelope.mid + '.json'));
    writeFileSync(join(d, envelope.mid + '.md'), roomText, { mode: 0o644 });
    return join(d, envelope.mid + '.json');
  }
  /** 扫描本机收件目录，返回校验通过的新信封（已移到 done/）。 */
  scan(knownMid) {
    const d = this.#inboxDir(this.machine); if (!existsSync(d)) return [];
    const out = [];
    for (const f of readdirSync(d)) {
      if (!f.endsWith('.json') || f.endsWith('.tmp')) continue;
      const p = join(d, f);
      try {
        if (statSync(p).size > 256 * 1024) continue;
        const env = JSON.parse(readFileSync(p, 'utf8'));
        if (!env.mid || knownMid(env.mid)) { this.#move(p); continue; }
        const pub = this.verifyPubkey(env.from);
        if (!pub || !verifyEnvelope(env, pub).ok) { this.log('warn', 'room mirror: bad signature', { mid: env.mid, from: env.from }); this.#move(p, 'bad'); continue; }
        out.push(env); this.#move(p);
      } catch (e) { this.log('debug', 'room mirror read', { f, error: e.message }); }
    }
    return out;
  }
  #move(p, sub = 'done') { const dd = join(p, '..', '..', sub); try { mkdirSync(dd, { recursive: true }); renameSync(p, join(dd, p.split('/').pop())); } catch {} }
}