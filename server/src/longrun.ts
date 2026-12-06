import type { App } from './app.js';
import type { Row } from './db.js';
import { HttpError, id, now, parse } from './util.js';
import type { Goal, Milestone } from './cases.js';

const AWAY_MS = Number(process.env.TSUZUKI_AWAY_MS ?? 3 * 24 * 3600 * 1000);       // おかえりカードを出す不在の長さ（仮置き：3日）
const NUDGE_MS = Number(process.env.TSUZUKI_NUDGE_MS ?? 14 * 24 * 3600 * 1000);    // 放置とみなす長さ（仮置き：14日）

/** 長い目標：節目、寝かせる、おかえり、放置の問い、目標札の変更提案 */
export class Longrun {
  constructor(private app: App) {}
  private get db() { return this.app.db; }
  private get cases() { return this.app.cases; }

  // ── 節目（G-8, G-13） ──
  milestoneStatus(caseId: string, ev = this.cases.evaluate(caseId)): (Milestone & { status: 'todo' | 'done' })[] {
    const g = this.cases.goal(caseId);
    return g.milestones.map(m => ({ ...m, status: m.condIds.length && m.condIds.every(cid => ev.items.find(i => i.id === cid)?.status === 'done') ? 'done' as const : 'todo' as const }));
  }
  /** 実行のあと、新しく済んだ節目を節目カードで報告する */
  afterRun(caseId: string, ev: ReturnType<Cases['evaluate']>, notes: string[]) {
    const g = this.cases.goal(caseId);
    if (!g.milestones.length) return;
    const st = this.milestoneStatus(caseId, ev);
    let changed = false;
    st.forEach((m, i) => {
      const orig = g.milestones[i];
      if (m.status === 'done' && !orig.reportedAt) {
        orig.reportedAt = now(); changed = true;
        const card = this.app.runner.completionCard(caseId, ev, notes);
        const monthly = this.isMonthScale(g);
        this.cases.event(caseId, 'milestone', {
          ...card, label: `節目${i + 1} 済`, title: m.title, milestoneId: m.id,
          lead: `節目「${m.title}」が済みました。${card.certaintyLine}`,
          // 月単位の目標では、問いにせず一行だけ添える（G-13）
          checkLine: monthly ? '目標はこのままでよいか、目標札から直せます' : null,
          next: st[i + 1] ? `次の節目：${st[i + 1].title}` : '最後の節目です',
        });
      }
    });
    if (changed) this.db.run('UPDATE cases SET goal=? WHERE id=?', JSON.stringify(g), caseId);
  }
  isMonthScale(g: Goal): boolean {
    if (!g.deadline) return g.milestones.length >= 3;
    const d = Date.parse(g.deadline);
    return Number.isFinite(d) && d - now() > 25 * 24 * 3600 * 1000;
  }
  /** 本人が条件を済ませたと伝える（自由な条件） */
  setConditionDone(caseId: string, condId: string, done: boolean) {
    const g = this.cases.goal(caseId);
    const c = g.conditions.find(x => x.id === condId);
    if (!c) throw new HttpError(404, '条件が見つかりません');
    if (c.kind !== 'free') throw new HttpError(409, 'この条件は調査の結果から判定されます');
    c.done = done;
    this.cases.updateGoal(caseId, g, 'user', `条件「${c.text}」を${done ? '済' : '未'}にした`);
    const ev = this.cases.evaluate(caseId);
    this.afterRun(caseId, ev, []);
    const row = this.cases.row(caseId);
    if (['your_turn', 'partial'].includes(row.state) && ev.outcome === 'complete') {
      this.cases.setState(caseId, 'complete');
      this.cases.event(caseId, 'complete', this.app.runner.completionCard(caseId, ev));
    }
  }
  /** 長い目標で、人の作業待ちの条件が残っているか */
  waitingOnUser(caseId: string): boolean {
    const c = this.cases.row(caseId);
    if (c.size !== 'long') return false;
    return this.cases.evaluate(caseId).items.some(i => i.kind === 'free' && i.status === 'todo');
  }
  syncWake(_caseId: string) { /* 起床の予約は sleep() が持つ */ }

  // ── 寝かせる・起こす（G-9） ──
  sleep(caseId: string, cond: { until?: string; event?: 'tracking' | 'signal' | 'manual'; text?: string }) {
    const c = this.cases.row(caseId);
    if (!cond.until && !cond.event) throw new HttpError(400, '起こす日付か出来事を指定してください');
    let at: number | null = null;
    if (cond.until) { at = Date.parse(cond.until); if (!Number.isFinite(at)) throw new HttpError(400, '日付が正しくありません'); if (at <= now()) throw new HttpError(400, '起こす日付は未来にしてください'); }
    this.app.runner.stop(caseId, '寝かせました');
    const cur = this.cases.row(caseId).state;
    if (cur !== 'sleeping') this.cases.setState(caseId, 'sleeping', '寝かせました');
    const token = id('w_');
    const wake = { until: at, event: cond.event ?? null, text: cond.text ?? null, token, setAt: now() };
    this.db.run('UPDATE cases SET wake=?, nudged=0 WHERE id=?', JSON.stringify(wake), caseId);
    this.db.run(`DELETE FROM jobs WHERE case_id=? AND kind='wake'`, caseId);
    if (at) this.db.run('INSERT INTO jobs(id,kind,case_id,run_at,payload,state) VALUES(?,?,?,?,?,?)', id('j_'), 'wake', caseId, at, '{}', 'queued');
    const when = cond.until ? `${new Date(at!).toLocaleDateString('ja-JP', { month: 'long', day: 'numeric' })}まで` : (cond.text ?? '出来事');
    this.cases.event(caseId, 'sleep', { text: `${when}寝かせます。その時に、ここから再開できる形でお知らせします`, wake, mailNote: cond.event === 'signal' ? 'メールはまだつながっていません。届いたらここの［起こす］か、合図のURLで起こせます' : null });
    void c;
    return wake;
  }
  /** 起こす。起きたときは通知する */
  async wake(caseId: string, reason: string) {
    const c = this.cases.row(caseId);
    if (c.state !== 'sleeping') return false;
    this.db.run(`DELETE FROM jobs WHERE case_id=? AND kind='wake'`, caseId);
    this.db.run('UPDATE cases SET wake=NULL WHERE id=?', caseId);
    this.cases.setState(caseId, 'your_turn', reason);
    this.cases.event(caseId, 'woke', { text: `起きました：${reason}`, ...this.welcomeBack(caseId, true) });
    await this.app.notifier.push({ caseId, kind: 'your_turn', title: c.title, body: `起きました：${reason}` });
    // 追跡中の変化などで仕事が残っているなら進める
    if (this.cases.progress(caseId).pending > 0) { this.cases.setState(caseId, 'running'); this.app.runner.start(caseId); }
    return true;
  }
  /** 外からの合図（URL）で起こす */
  async signal(token: string) {
    const rows = this.db.all(`SELECT id, wake FROM cases WHERE state='sleeping'`);
    const r = rows.find(x => parse<any>(x.wake, {}).token === token);
    if (!r) throw new HttpError(404, '合図の先が見つかりません');
    await this.wake(r.id, parse<any>(r.wake, {}).text ?? '合図が届きました');
  }
  /** 日付の起床・放置の問い・追跡を、定期的に確かめる */
  async tick(at = now()) {
    for (const j of this.db.all(`SELECT * FROM jobs WHERE state='queued' AND kind='wake' AND run_at<=?`, at)) {
      this.db.run(`UPDATE jobs SET state='done' WHERE id=?`, j.id);
      await this.wake(j.case_id, '約束の日になりました');
    }
    for (const c of this.db.all(`SELECT * FROM cases WHERE state='your_turn' AND nudged=0 AND updated<?`, at - NUDGE_MS)) {
      // 催促は一度だけ。以後は繰り返さない（G-11）
      this.db.run('UPDATE cases SET nudged=1 WHERE id=?', c.id);
      this.cases.event(c.id, 'nudge', { text: 'この目標はしばらく動いていません。寝かせますか、ここで終えますか', options: ['寝かせる', '終える'] });
      await this.app.notifier.push({ caseId: c.id, kind: 'your_turn', title: c.title, body: 'この目標はしばらく動いていません。寝かせますか、ここで終えますか' });
    }
    await this.app.tracker.tick(at);
    await this.app.notifier.flush(at);
  }

  // ── おかえりカード（G-10） ──
  welcomeBack(caseId: string, force = false) {
    const c = this.cases.row(caseId);
    const away = now() - (c.last_opened ?? c.created);
    if (!force && away < AWAY_MS) return { show: false };
    const g = this.cases.goal(caseId);
    const ev = this.cases.evaluate(caseId);
    const ms = this.milestoneStatus(caseId, ev);
    const open = this.cases.events(caseId).filter(e => e.type === 'question' && !e.body.answered);
    const stuck = c.state === 'stopped' || c.state === 'your_turn' || c.state === 'sleeping' ? (c.state_reason ?? null) : null;
    const next = this.app.proactive.open(caseId)[0]?.title ?? ev.items.find(i => i.status !== 'done')?.text ?? null;
    const done = ms.length ? `節目${ms.length}つ中${ms.filter(m => m.status === 'done').length}つが済み` : `条件${ev.total}つ中${ev.doneCount}つが済み`;
    return {
      show: true, goal: g.purpose, done, doneItems: ev.items.filter(i => i.status === 'done').map(i => i.text), stuck, next,
      line: `おかえりなさい。${done}${open.length ? `、あなたの判断を${open.length}つ待っています` : ''}`,
    };
  }
  opened(caseId: string) { this.db.run('UPDATE cases SET last_opened=? WHERE id=?', now(), caseId); }

  // ── 目標札の変更を提案（G-12）。採否は本人が決める ──
  async proposeGoalChange(caseId: string): Promise<Row | null> {
    const g = this.cases.goal(caseId), ev = this.cases.evaluate(caseId);
    if (!g.deadline && !g.milestones.length) return null;
    const r = await this.app.llm.callJson<any>('proactive', {
      task: 'goal_change', prompt:
        `期限や進み具合に対して、目標の範囲が合っているか見てください。合っていなければ、目標札の変更案を1つだけ出してください。\n目的：${g.purpose}\n期限：${g.deadline ?? 'なし'}\n条件：${JSON.stringify(ev.items)}\n節目：${JSON.stringify(g.milestones)}\n` +
        `形式：{"change":null} または {"change":{"title":"提案の題","why":"なぜ今か","patch":{"purpose":"…","remove_conditions":["id"],"add_conditions":[{"text":"…","kind":"free"}],"deadline":"…"}}}`,
    }, { caseId });
    if (!r.change?.patch) return null;
    const [row] = await this.app.proactive.register(caseId, [{
      kind: 'obstacle', title: r.change.title, why: r.change.why, effect: '目標札', condId: 'purpose', payload: { goalPatch: r.change.patch },
    }]);
    return row ?? null;
  }
  applyGoalPatch(caseId: string, patch: any, by: 'user_adopted_proposal' = 'user_adopted_proposal') {
    const g = structuredClone(this.cases.goal(caseId));
    const parts: string[] = [];
    if (patch.purpose) { g.purpose = patch.purpose; parts.push('目的を変更'); }
    if (patch.deadline !== undefined && patch.deadline !== g.deadline) { g.deadline = patch.deadline; parts.push('期限を変更'); }
    for (const cid of patch.remove_conditions ?? []) { const i = g.conditions.findIndex(c => c.id === cid); if (i >= 0) { parts.push(`条件「${g.conditions[i].text}」を外した`); g.conditions.splice(i, 1); for (const m of g.milestones) m.condIds = m.condIds.filter(x => x !== cid); } }
    for (const nc of patch.add_conditions ?? []) if (nc?.text) { g.conditions.push({ id: `c${g.conditions.length + 1}_${Math.random().toString(36).slice(2, 5)}`, text: nc.text, kind: nc.kind ?? 'free' }); parts.push(`条件「${nc.text}」を追加`); }
    if (!parts.length) return;
    this.cases.updateGoal(caseId, g, by, parts.join('、'));
  }
}
type Cases = import('./cases.js').Cases;
