import type { App } from './app.js';
import { id, now, parse } from './util.js';
import { createPrivateKey, sign } from 'node:crypto';
import http2 from 'node:http2';

export interface Push { caseId: string | null; kind: string; title: string; body: string; actions?: { id: string; label: string }[]; groupKey?: string }

/** 通知は「あなたの番」と、任せ方で通知にした先回りだけ（N-1）。同じ案件の重なりは1件にまとめ（N-4）、静かな時間は明けにまとめる（N-3） */
export class Notifier {
  sender: (deviceToken: string, payload: any) => Promise<boolean>;
  constructor(private app: App) { this.sender = (t, p) => this.apns(t, p); }
  private get db() { return this.app.db; }

  quiet(at = new Date()): { active: boolean; endsAt: number | null } {
    const q = this.db.pref<{ from: string; to: string } | null>('quiet', null);
    if (!q) return { active: false, endsAt: null };
    const [fh, fm] = q.from.split(':').map(Number), [th, tm] = q.to.split(':').map(Number);
    const mins = at.getHours() * 60 + at.getMinutes(), f = fh * 60 + fm, t = th * 60 + tm;
    const active = f <= t ? mins >= f && mins < t : mins >= f || mins < t;
    if (!active) return { active: false, endsAt: null };
    const end = new Date(at); end.setHours(th, tm, 0, 0);
    if (end.getTime() <= at.getTime()) end.setDate(end.getDate() + 1);
    return { active: true, endsAt: end.getTime() };
  }

  async push(p: Push): Promise<string> {
    const q = this.quiet();
    const nid = id('n_');
    const gk = p.groupKey ?? (p.caseId ?? 'global');
    this.db.run('INSERT INTO notifications(id,at,case_id,kind,title,body,status,group_key,deliver_at) VALUES(?,?,?,?,?,?,?,?,?)',
      nid, now(), p.caseId, p.kind, p.title, JSON.stringify({ body: p.body, actions: p.actions ?? [{ id: 'view', label: '見る' }, { id: 'later', label: 'あとで' }] }), q.active ? 'held' : 'pending', gk, q.active ? q.endsAt : now() + 1500);
    return nid;
  }

  /** 送る時刻になったものを、案件ごとに1件にまとめて送る */
  async flush(at = now()) {
    if (this.quiet(new Date(at)).active) return 0;
    const due = this.db.all(`SELECT * FROM notifications WHERE status IN ('pending','held') AND deliver_at<=? ORDER BY at`, at);
    const groups = new Map<string, typeof due>();
    for (const n of due) groups.set(n.group_key, [...(groups.get(n.group_key) ?? []), n]);
    let sent = 0;
    for (const [, ns] of groups) {
      const last = ns[ns.length - 1];
      const body = parse<any>(last.body, {});
      const title = ns.length > 1 ? `${this.caseTitle(last.case_id)}：${ns.length}件の更新` : last.title;
      const text = ns.length > 1 ? ns.map(n => parse<any>(n.body, {}).body).join(' / ') : body.body;
      const payload = { title, body: text, caseId: last.case_id, kind: last.kind, actions: body.actions };
      this.app.bus.publish(last.case_id, { type: 'notify', at: now(), body: payload });
      const devices = this.db.all('SELECT * FROM devices WHERE revoked=0 AND apns_token IS NOT NULL');
      for (const d of devices) { try { await this.sender(d.apns_token, payload); } catch { /* 届かなくても通知欄には残る */ } }
      for (const n of ns) this.db.run(`UPDATE notifications SET status='sent' WHERE id=?`, n.id);
      sent++;
    }
    return sent;
  }
  caseTitle(caseId: string | null) { return caseId ? this.db.get('SELECT title FROM cases WHERE id=?', caseId)?.title ?? '' : ''; }
  list() {
    return this.db.all('SELECT * FROM notifications ORDER BY at DESC LIMIT 50').map(n => ({ id: n.id, at: n.at, caseId: n.case_id, kind: n.kind, title: n.title, status: n.status, ...parse<any>(n.body, {}) }));
  }
  apnsConfigured() { return !!(process.env.APNS_KEY_P8 && process.env.APNS_KEY_ID && process.env.APNS_TEAM_ID && process.env.APNS_TOPIC); }

  /** APNsへ送る。設定がなければ送らない（「未接続」として画面に出す） */
  private async apns(deviceToken: string, payload: any): Promise<boolean> {
    if (!this.apnsConfigured()) return false;
    const key = createPrivateKey(process.env.APNS_KEY_P8!.replace(/\\n/g, '\n'));
    const b64 = (o: any) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const head = b64({ alg: 'ES256', kid: process.env.APNS_KEY_ID }), claims = b64({ iss: process.env.APNS_TEAM_ID, iat: Math.floor(Date.now() / 1000) });
    const sig = sign('sha256', Buffer.from(`${head}.${claims}`), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');
    const host = process.env.APNS_SANDBOX === '1' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
    return new Promise<boolean>((resolve, reject) => {
      const c = http2.connect(host);
      c.on('error', reject);
      const req = c.request({ ':method': 'POST', ':path': `/3/device/${deviceToken}`, authorization: `bearer ${head}.${claims}.${sig}`, 'apns-topic': process.env.APNS_TOPIC!, 'apns-push-type': 'alert' });
      let status = 0;
      req.on('response', h => { status = Number(h[':status']); });
      req.on('end', () => { c.close(); resolve(status === 200); });
      req.on('error', e => { c.close(); reject(e); });
      req.end(JSON.stringify({ aps: { alert: { title: payload.title, body: payload.body }, sound: 'default', category: 'TSUZUKI_ACTION' }, caseId: payload.caseId }));
    });
  }
}
