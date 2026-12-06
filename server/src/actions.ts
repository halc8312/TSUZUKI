import type { App } from './app.js';
import type { Row } from './db.js';
import { HttpError, id, now, parse } from './util.js';
import net from 'node:net';
import tls from 'node:tls';

export type ActionState = 'draft' | 'pending' | 'executed' | 'unknown' | 'dropped';
export const ACTION_LABEL: Record<ActionState, string> = { draft: '下書き', pending: '確認待ち', executed: '実行済み', unknown: '結果不明', dropped: 'やめた' };

export interface ExecResult { status: 'ok' | 'unknown' | 'error'; detail?: string }
export interface Connector {
  kind: string; label: string; outward: boolean; reversible: boolean;
  connected(): boolean; notConnectedText: string;
  execute(a: Row): Promise<ExecResult>;
  undo?(a: Row): Promise<void>;
  check?(a: Row): Promise<'done' | 'not_done' | 'unknown'>;
}

/** 最小のSMTPクライアント（暗黙のTLS 465 または平文。テスト用に平文を許す） */
export async function smtpSend(cfg: { host: string; port: number; secure: boolean; user?: string; pass?: string; from: string }, to: string, subject: string, body: string): Promise<ExecResult> {
  return new Promise<ExecResult>((resolve) => {
    const sock: net.Socket = cfg.secure ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host }) : net.connect(cfg.port, cfg.host);
    let buf = '', stage = 'greet', dataSent = false, done = false;
    const finish = (r: ExecResult) => { if (done) return; done = true; sock.destroy(); resolve(r); };
    const send = (s: string) => sock.write(s + '\r\n');
    const b64 = (s: string) => Buffer.from(s).toString('base64');
    const timer = setTimeout(() => finish(dataSent ? { status: 'unknown', detail: '送信後に応答がありませんでした' } : { status: 'error', detail: 'SMTPサーバーが応答しません' }), 20000);
    sock.on('error', e => finish(dataSent ? { status: 'unknown', detail: `送信後に接続が切れました：${e.message}` } : { status: 'error', detail: e.message }));
    sock.on('close', () => { clearTimeout(timer); finish(dataSent ? { status: 'unknown', detail: '送信後に接続が切れました' } : { status: 'error', detail: '接続が切れました' }); });
    sock.on('data', d => {
      buf += d.toString();
      while (true) {
        const m = buf.match(/^(\d{3})([ -])[^\r\n]*\r\n/);
        if (!m) break;
        buf = buf.slice(m[0].length);
        if (m[2] === '-') continue;
        const code = Number(m[1]);
        const bad = code >= 400;
        if (bad && stage !== 'data-sent') return finish({ status: 'error', detail: `SMTPエラー ${code}` });
        switch (stage) {
          case 'greet': stage = 'ehlo'; send('EHLO tsuzuki.local'); break;
          case 'ehlo': if (cfg.user) { stage = 'auth'; send('AUTH LOGIN'); } else { stage = 'from'; send(`MAIL FROM:<${cfg.from}>`); } break;
          case 'auth': stage = 'user'; send(b64(cfg.user!)); break;
          case 'user': stage = 'pass'; send(b64(cfg.pass ?? '')); break;
          case 'pass': stage = 'from'; send(`MAIL FROM:<${cfg.from}>`); break;
          case 'from': stage = 'rcpt'; send(`RCPT TO:<${to}>`); break;
          case 'rcpt': stage = 'data'; send('DATA'); break;
          case 'data': {
            stage = 'data-sent'; dataSent = true;
            const msg = `From: ${cfg.from}\r\nTo: ${to}\r\nSubject: =?UTF-8?B?${b64(subject)}?=\r\nMIME-Version: 1.0\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(body).replace(/(.{76})/g, '$1\r\n')}\r\n.`;
            send(msg); break;
          }
          case 'data-sent': if (bad) return finish({ status: 'error', detail: `SMTPエラー ${code}` }); stage = 'quit'; send('QUIT'); finish({ status: 'ok' }); break;
        }
      }
    });
  });
}

export class Actions {
  connectors: Record<string, Connector>;
  constructor(private app: App) {
    const db = () => this.app.db;
    this.connectors = {
      task: {
        kind: 'task', label: 'タスク', outward: false, reversible: true, connected: () => true, notConnectedText: '',
        execute: async a => { db().run('INSERT INTO tasks(id,title,due,case_id,done,created) VALUES(?,?,?,?,0,?)', id('t_'), a.summary, parse<any>(a.body, {}).due ?? null, a.case_id, now()); db().run('UPDATE actions SET result=? WHERE id=?', JSON.stringify({ taskCreated: true }), a.id); return { status: 'ok' }; },
        undo: async a => { db().run('DELETE FROM tasks WHERE case_id=? AND title=?', a.case_id, a.summary); },
        check: async a => (db().get('SELECT 1 FROM tasks WHERE case_id=? AND title=?', a.case_id, a.summary) ? 'done' : 'not_done'),
      },
      event: {
        kind: 'event', label: '予定', outward: false, reversible: true, connected: () => false, notConnectedText: '予定はまだつながっていません。つなぐと、ここに候補日を仮置きできます',
        execute: async () => ({ status: 'error', detail: '予定はつながっていません' }),
      },
      mail: {
        kind: 'mail', label: 'メール', outward: true, reversible: false,
        connected: () => !!process.env.SMTP_HOST, notConnectedText: 'メールはまだつながっていません。つなぐと、確認のうえで送れます',
        execute: async a => {
          const b = parse<any>(a.body, {});
          return smtpSend({ host: process.env.SMTP_HOST!, port: Number(process.env.SMTP_PORT ?? 465), secure: process.env.SMTP_SECURE !== '0', user: process.env.SMTP_USER, pass: process.env.SMTP_PASS, from: process.env.SMTP_FROM ?? process.env.SMTP_USER ?? 'tsuzuki@localhost' }, a.target, b.subject ?? a.summary, b.text ?? '');
        },
        check: async () => 'unknown', // 送信済みトレイを読む手段がないため、確かめられない
      },
    };
  }
  private get db() { return this.app.db; }

  view(a: Row) {
    const b = parse<any>(a.body, {});
    return {
      id: a.id, caseId: a.case_id, kind: a.kind, kindLabel: this.connectors[a.kind]?.label ?? a.kind, target: a.target, summary: a.summary, body: b, state: a.state as ActionState, stateLabel: ACTION_LABEL[a.state as ActionState],
      createdAt: a.created, updatedAt: a.updated, result: parse(a.result, null), note: b.note ?? null, canUndo: a.state === 'executed' && !!this.connectors[a.kind]?.undo,
    };
  }
  list(caseId: string) { return this.db.all('SELECT * FROM actions WHERE case_id=? ORDER BY created', caseId).map(a => this.view(a)); }
  connectorStatus() { return Object.values(this.connectors).map(c => ({ kind: c.kind, label: c.label, connected: c.connected(), text: c.connected() ? null : c.notConnectedText })); }

  private grantMatches(kind: string, target: string): boolean {
    return !!this.db.get('SELECT 1 FROM grants WHERE kind=? AND target=?', kind, target);
  }
  /** 行動カードをつくる。任せ方に従い、確認なしで実行するか、確認待ちにするかを決める（A-1〜A-4） */
  async create(caseId: string, kind: string, target: string, summary: string, body: any): Promise<ReturnType<Actions['view']>> {
    const conn = this.connectors[kind];
    if (!conn) throw new HttpError(400, 'この種類の行動は扱えません');
    if (!conn.connected()) {
      this.app.cases.event(caseId, 'notice', { text: conn.notConnectedText, unconnected: kind });
      throw new HttpError(409, conn.notConnectedText);
    }
    const mode = this.app.delegation.effective(caseId).act[kind] ?? 'confirm';
    if (mode === 'never') throw new HttpError(403, `${conn.label}の行動は「しない」に設定されています`);
    const aid = id('ac_');
    let state: ActionState = mode === 'draft' ? 'draft' : 'pending';
    let note: string | null = mode === 'draft' ? '任せ方が「下書きまで」のため、実行はしません' : null;
    let auto = false;
    if (mode !== 'draft') {
      if (!conn.outward && conn.reversible) auto = true;                       // 自分の領域内で取り消せる行動は確認しない（A-2）
      else if (mode === 'auto') {
        if (this.grantMatches(kind, target)) auto = true;
        else { note = this.db.get('SELECT 1 FROM grants WHERE kind=?', kind) ? '許可済みの範囲と宛先が違うため、確認をお願いします' : null; }
      }
    }
    this.db.run('INSERT INTO actions(id,case_id,kind,target,summary,body,state,created,updated,approx_key) VALUES(?,?,?,?,?,?,?,?,?,?)', aid, caseId, kind, target, summary, JSON.stringify({ ...body, note }), state, now(), now(), `${kind}|${target}`);
    this.app.cases.event(caseId, 'action', { actionId: aid });
    if (auto) return this.execute(aid);
    if (state === 'pending') await this.app.notifier.push({ caseId, kind: 'your_turn', title: this.app.notifier.caseTitle(caseId), body: `${conn.label}の確認をお願いします：${summary}` });
    return this.view(this.mustGet(aid));
  }
  edit(aid: string, p: { target?: string; summary?: string; body?: any }) {
    const a = this.mustGet(aid);
    if (!['draft', 'pending'].includes(a.state)) throw new HttpError(409, '実行後は直せません');
    const b = { ...parse<any>(a.body, {}), ...(p.body ?? {}) };
    this.db.run('UPDATE actions SET target=?, summary=?, body=?, updated=?, approx_key=? WHERE id=?', p.target ?? a.target, p.summary ?? a.summary, JSON.stringify(b), now(), `${a.kind}|${p.target ?? a.target}`, aid);
    return this.view(this.mustGet(aid));
  }
  /** 送信・実行。確認ずみ（本人が押した）か、範囲内の自動実行 */
  async execute(aid: string) {
    const a = this.mustGet(aid);
    if (a.state === 'executed') return this.view(a);
    if (a.state === 'draft' && parse<any>(a.body, {}).note?.includes('下書きまで')) throw new HttpError(409, '任せ方が「下書きまで」のため、実行できません');
    if (a.state === 'unknown') throw new HttpError(409, '結果不明です。確かめるか、もう一度行うかを選んでください');
    const conn = this.connectors[a.kind];
    let res: ExecResult;
    try { res = await conn.execute(a); } catch (e: any) { res = { status: 'unknown', detail: e?.message }; }
    if (res.status === 'ok') this.db.run(`UPDATE actions SET state='executed', updated=?, result=COALESCE(result,?) WHERE id=?`, now(), JSON.stringify({ ok: true, at: now() }), aid);
    else if (res.status === 'unknown') {
      const b = parse<any>(a.body, {});
      this.db.run(`UPDATE actions SET state='unknown', updated=?, result=?, body=? WHERE id=?`, now(), JSON.stringify({ unknown: true, detail: res.detail }),
        JSON.stringify({ ...b, note: `${conn.label}が実行されたか確認できません。重ねて行うと二重になる恐れがあります` }), aid);
    }
    else { this.db.run(`UPDATE actions SET updated=?, result=? WHERE id=?`, now(), JSON.stringify({ error: res.detail }), aid); throw new HttpError(502, `実行できませんでした：${res.detail ?? ''}`); }
    const after = this.mustGet(aid);
    this.app.cases.event(a.case_id, 'action', { actionId: aid });
    if (after.state === 'executed') this.maybeOfferGrant(after);
    return this.view(after);
  }
  /** 結果不明のあとの選択（A-5）。check=確かめる／retry=もう一度行う／drop=やめる */
  async resolveUnknown(aid: string, choice: 'check' | 'retry' | 'drop') {
    const a = this.mustGet(aid);
    if (a.state !== 'unknown') throw new HttpError(409, '結果不明の行動だけ選べます');
    if (choice === 'drop') { this.db.run(`UPDATE actions SET state='dropped', updated=? WHERE id=?`, now(), aid); return this.view(this.mustGet(aid)); }
    if (choice === 'check') {
      const r = await (this.connectors[a.kind].check?.(a) ?? Promise.resolve('unknown' as const));
      if (r === 'done') this.db.run(`UPDATE actions SET state='executed', updated=? WHERE id=?`, now(), aid);
      else if (r === 'not_done') this.db.run(`UPDATE actions SET state='pending', updated=? WHERE id=?`, now(), aid);
      else { const b = parse<any>(a.body, {}); this.db.run('UPDATE actions SET body=? WHERE id=?', JSON.stringify({ ...b, note: '確かめる手段がありません。重ねて送ると二重になる恐れがあります' }), aid); }
      return this.view(this.mustGet(aid));
    }
    this.db.run(`UPDATE actions SET state='pending', updated=? WHERE id=?`, now(), aid);
    return this.execute(aid);
  }
  async undo(aid: string) {
    const a = this.mustGet(aid);
    const c = this.connectors[a.kind];
    if (a.state !== 'executed' || !c.undo) throw new HttpError(409, '取り消せない行動です');
    await c.undo(a);
    this.db.run(`UPDATE actions SET state='dropped', updated=? WHERE id=?`, now(), aid);
    return this.view(this.mustGet(aid));
  }
  drop(aid: string) { this.mustGet(aid); this.db.run(`UPDATE actions SET state='dropped', updated=? WHERE id=?`, now(), aid); }
  private mustGet(aid: string): Row { const a = this.db.get('SELECT * FROM actions WHERE id=?', aid); if (!a) throw new HttpError(404, '行動が見つかりません'); return a; }

  /** 範囲つきの許可（A-4）：同じ宛先・同じ種類が続いたら一度だけ提案する */
  private maybeOfferGrant(a: Row) {
    const c = this.connectors[a.kind];
    if (!c.outward || this.grantMatches(a.kind, a.target)) return;
    const n = this.db.get(`SELECT COUNT(*) AS n FROM actions WHERE approx_key=? AND state='executed'`, a.approx_key)!.n as number;
    const asked = this.db.get('SELECT v FROM meta WHERE k=?', `grant_asked:${a.approx_key}`);
    if (n >= 2 && !asked) {
      this.db.setMeta(`grant_asked:${a.approx_key}`, '1');
      this.app.cases.event(a.case_id, 'grant_offer', { kind: a.kind, target: a.target, text: `今後、${c.label}は「${a.target}」宛てなら確認なしにしますか` });
    }
  }
  grant(kind: string, target: string) {
    if (!this.connectors[kind]) throw new HttpError(400, '種類が正しくありません');
    if (!this.grantMatches(kind, target)) this.db.run('INSERT INTO grants(id,kind,target,created) VALUES(?,?,?,?)', id('g_'), kind, target, now());
  }
  revoke(grantId: string) { this.db.run('DELETE FROM grants WHERE id=?', grantId); }
  grants() { return this.db.all('SELECT * FROM grants ORDER BY created'); }

  /** 完了カード・節目カードの「次の一手」を、行動カードとして出す（A-1） */
  async proposeNext(caseId: string) {
    const goal = this.app.cases.goal(caseId);
    const avail = Object.values(this.connectors);
    const out = await this.app.llm.callJson<{ actions?: { kind: string; target: string; summary: string; text?: string; subject?: string; due?: string }[] }>('plan', {
      task: 'next_actions', prompt:
        `目標の結果を受けて、外へ出す次の一手を最大3つ考えてください。種類：task=自分のタスク追加／event=予定の登録／mail=メール（相手に届く）。\n目的：${goal.purpose}\n結論：${goal.decision ? JSON.stringify(goal.decision) : 'なし'}\n` +
        `形式：{"actions":[{"kind":"task","target":"自分","summary":"何を","text":"本文（mail のとき）","subject":"件名（mail のとき）"}]}。宛先がわからないメールは作らない。`,
    }, { caseId });
    const made: any[] = [];
    for (const a of (out.actions ?? []).slice(0, 3)) {
      const conn = avail.find(c => c.kind === a.kind);
      if (!conn || !a.summary) continue;
      try { made.push(await this.create(caseId, a.kind, a.target || '自分', a.summary, { text: a.text, subject: a.subject, due: a.due })); }
      catch (e: any) { if (!(e instanceof HttpError)) throw e; }
    }
    return made;
  }
}
