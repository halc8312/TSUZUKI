import type { App } from './app.js';
import type { Row } from './db.js';
import { HttpError, id, now, parse } from './util.js';

export type State = 'preparing' | 'running' | 'your_turn' | 'stopped' | 'sleeping' | 'complete' | 'partial' | 'failed' | 'shelved';
export const STATE_LABEL: Record<State, string> = {
  preparing: '準備中', running: '進行中', your_turn: 'あなたの番', stopped: '止めています', sleeping: '寝かせています',
  complete: '完成', partial: '一部完成', failed: 'できなかった', shelved: 'しまった',
};
const T: Record<State, State[]> = {
  preparing: ['running', 'stopped', 'shelved'],
  running: ['your_turn', 'stopped', 'complete', 'partial', 'failed', 'sleeping', 'shelved'],
  your_turn: ['running', 'sleeping', 'stopped', 'complete', 'partial', 'failed', 'shelved'],
  stopped: ['running', 'partial', 'failed', 'shelved', 'sleeping'],
  sleeping: ['running', 'your_turn', 'stopped', 'shelved'],
  complete: ['running', 'your_turn', 'shelved', 'stopped', 'sleeping'],
  partial: ['running', 'your_turn', 'shelved', 'stopped', 'sleeping', 'complete'],
  failed: ['running', 'your_turn', 'shelved', 'stopped', 'sleeping'],
  shelved: ['running', 'preparing', 'your_turn', 'stopped', 'sleeping', 'complete', 'partial', 'failed'],
};

export interface Condition { id: string; text: string; kind: 'compare' | 'decide' | 'deliverable' | 'free'; aspects?: string[]; assumed?: boolean; done?: boolean }
export interface Milestone { id: string; title: string; condIds: string[]; status?: 'todo' | 'done'; reportedAt?: number }
export interface Goal {
  purpose: string; conditions: Condition[]; donts: string[]; deadline: string | null; milestones: Milestone[];
  scope: { allow?: string[]; deny?: string[]; recency?: string };
  decision: { subjectId: string; reason: string } | null;
  assumptions: string[];
}
export const emptyGoal = (): Goal => ({ purpose: '', conditions: [], donts: [], deadline: null, milestones: [], scope: {}, decision: null, assumptions: [] });

export class Cases {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  row(caseId: string): Row {
    const c = this.db.get('SELECT * FROM cases WHERE id=?', caseId);
    if (!c) throw new HttpError(404, '案件が見つかりません');
    return c;
  }
  goal(caseId: string): Goal { return { ...emptyGoal(), ...parse<Partial<Goal>>(this.row(caseId).goal, {}) }; }
  settings(caseId: string): any { return parse<any>(this.row(caseId).settings, {}); }
  setSettings(caseId: string, s: any) { this.db.run('UPDATE cases SET settings=?, updated=? WHERE id=?', JSON.stringify(s), now(), caseId); }

  create(title: string, size: 'short' | 'long', goal: Goal): string {
    const cid = id('k_');
    this.db.run('INSERT INTO cases(id,title,state,size,goal,settings,created,updated,last_opened) VALUES(?,?,?,?,?,?,?,?,?)',
      cid, title, 'preparing', size, JSON.stringify(goal), JSON.stringify({}), now(), now(), now());
    return cid;
  }

  event(caseId: string, type: string, body: any): string {
    const eid = id('ev_');
    const at = now();
    this.db.run('INSERT INTO events(id,case_id,at,type,body) VALUES(?,?,?,?,?)', eid, caseId, at, type, JSON.stringify(body));
    this.db.run('UPDATE cases SET updated=? WHERE id=?', at, caseId);
    this.app.bus.publish(caseId, { id: eid, type, at, body });
    return eid;
  }
  events(caseId: string): { id: string; at: number; type: string; body: any }[] {
    return this.db.all('SELECT * FROM events WHERE case_id=? ORDER BY at, rowid', caseId).map(e => ({ id: e.id, at: e.at, type: e.type, body: parse<any>(e.body, {}) }));
  }

  setState(caseId: string, to: State, reason?: string, extra: Record<string, unknown> = {}) {
    const c = this.row(caseId);
    const from = c.state as State;
    if (from !== to && !T[from]?.includes(to)) throw new HttpError(409, `「${STATE_LABEL[from]}」から「${STATE_LABEL[to]}」にはできません`);
    this.db.run('UPDATE cases SET state=?, state_reason=?, prev_state=?, updated=? WHERE id=?', to, reason ?? null, to === 'shelved' ? from : c.prev_state, now(), caseId);
    this.app.bus.publish(caseId, { type: 'state', at: now(), body: { state: to, label: STATE_LABEL[to], reason, ...extra } });
  }

  /** 目標札の変更。履歴に残る。変更できるのは本人だけ（AIは提案まで） */
  updateGoal(caseId: string, next: Goal, by: 'user' | 'user_via_instruction' | 'user_adopted_proposal', summary: string): number {
    const before = this.goal(caseId);
    const hid = id('gh_');
    this.db.run('INSERT INTO goal_history(id,case_id,at,by,summary,before,after) VALUES(?,?,?,?,?,?,?)', hid, caseId, now(), by, summary, JSON.stringify(before), JSON.stringify(next));
    this.db.run('UPDATE cases SET goal=?, updated=? WHERE id=?', JSON.stringify(next), now(), caseId);
    this.app.bus.publish(caseId, { type: 'goal', at: now(), body: { summary } });
    return this.db.get('SELECT COUNT(*) AS n FROM goal_history WHERE case_id=?', caseId)!.n;
  }
  /** 導かれた値（推奨など）の保存。履歴には載せない */
  updateGoalSilently(caseId: string, next: Goal) {
    this.db.run('UPDATE cases SET goal=? WHERE id=?', JSON.stringify(next), caseId);
  }
  goalHistory(caseId: string) {
    return this.db.all('SELECT id,at,by,summary FROM goal_history WHERE case_id=? ORDER BY at', caseId);
  }
  /** 途中で変更があったか（完了カードに表示） */
  changedMidway(caseId: string): string[] {
    return this.db.all(`SELECT summary FROM goal_history WHERE case_id=? AND by != 'initial' ORDER BY at`, caseId).map(r => r.summary);
  }
  undoGoal(caseId: string, historyId: string) {
    const h = this.db.get('SELECT * FROM goal_history WHERE id=? AND case_id=?', historyId, caseId);
    if (!h) throw new HttpError(404, '履歴が見つかりません');
    this.db.run('UPDATE cases SET goal=?, updated=? WHERE id=?', h.before, now(), caseId);
    this.db.run('INSERT INTO goal_history(id,case_id,at,by,summary,before,after) VALUES(?,?,?,?,?,?,?)', id('gh_'), caseId, now(), 'user', `取り消し：${h.summary}`, h.after, h.before);
  }

  // ── 進み具合（件数と状態だけ） ──
  progress(caseId: string) {
    const subs = this.db.all('SELECT * FROM subjects WHERE case_id=? AND excluded=0 ORDER BY ord', caseId);
    const by = (s: string) => subs.filter(x => x.status === s).length;
    const parts: string[] = [];
    const done = by('done'), reading = by('reading'), unread = by('unreadable') + by('no_source');
    if (done) parts.push(`${done}件済`);
    if (reading) parts.push(`${reading}件調査中`);
    if (by('pending')) parts.push(`${by('pending')}件待ち`);
    if (unread) parts.push(`${unread}件読めず`);
    return {
      total: subs.length, done, reading, unreadable: unread, pending: by('pending'),
      line: subs.length ? `${subs.length}件中${parts.join('、')}` : '',
      subjects: subs.map(s => ({ id: s.id, name: s.name, status: s.status, note: s.note })),
    };
  }

  // ── 目標札の条件の判定（コードで決める。AIの自己申告は使わない） ──
  evaluate(caseId: string) {
    const goal = this.goal(caseId);
    const subs = this.db.all('SELECT * FROM subjects WHERE case_id=? AND excluded=0 ORDER BY ord', caseId);
    const aspects = this.db.all('SELECT * FROM aspects WHERE case_id=? AND excluded=0 ORDER BY ord', caseId);
    const cells = this.db.all('SELECT * FROM cells WHERE case_id=?', caseId);
    const items = goal.conditions.map(cond => {
      let status: 'done' | 'todo' | 'unconfirmed' = 'todo', detail = '';
      if (cond.kind === 'compare') {
        const as = cond.aspects?.length ? aspects.filter(a => cond.aspects!.includes(a.name)) : aspects;
        const attempted = subs.length > 0 && subs.every(s => ['done', 'unreadable', 'no_source'].includes(s.status));
        const target = cells.filter(c => subs.some(s => s.id === c.subject_id) && as.some(a => a.id === c.aspect_id));
        if (!attempted || !as.length) { status = 'todo'; detail = subs.length ? this.progress(caseId).line : '対象がありません'; }
        else {
          const bad = target.filter(c => !['ok', 'user'].includes(c.mark));
          const miss = subs.length * as.length - target.length;
          if (!bad.length && !miss) { status = 'done'; }
          else {
            status = 'unconfirmed';
            const n = (m: string) => bad.filter(c => c.mark === m).length + (m === 'unconfirmed' ? miss : 0);
            detail = [n('unconfirmed') ? `未確認${n('unconfirmed')}` : '', n('inferred') ? `推測${n('inferred')}` : '', n('conflict') ? `食い違い${n('conflict')}` : '', n('detached') ? `根拠が外れた${n('detached')}` : ''].filter(Boolean).join('、');
          }
        }
      } else if (cond.kind === 'decide') {
        const d = goal.decision;
        if (d && subs.some(s => s.id === d.subjectId)) { status = 'done'; detail = subs.find(s => s.id === d.subjectId)!.name; }
      } else if (cond.kind === 'deliverable') {
        const doc = this.db.get(`SELECT * FROM artifacts WHERE case_id=? AND kind='doc' AND parent_id IS NULL`, caseId);
        if (doc && this.app.artifacts.docBlocks(doc).length) status = 'done';
      } else if (cond.done) status = 'done';
      return { id: cond.id, text: cond.text, kind: cond.kind, assumed: !!cond.assumed, status, detail };
    });
    const live = cells.filter(c => subs.some(s => s.id === c.subject_id) && aspects.some(a => a.id === c.aspect_id));
    const certainty = { ok: 0, inferred: 0, unconfirmed: 0, conflict: 0, detached: 0, user: 0 } as Record<string, number>;
    for (const c of live) certainty[c.mark] = (certainty[c.mark] ?? 0) + 1;
    const hasValue = live.some(c => c.value);
    let outcome: 'complete' | 'partial' | 'failed' = 'partial';
    if (items.length && items.every(i => i.status === 'done')) outcome = 'complete';
    else if (!items.some(i => i.status !== 'todo') && !hasValue) outcome = 'failed';
    return { items, certainty, outcome, doneCount: items.filter(i => i.status === 'done').length, total: items.length };
  }

  // ── 画面用の一括取得 ──
  view(caseId: string) {
    const c = this.row(caseId);
    const goal = this.goal(caseId);
    const ev = this.evaluate(caseId);
    return {
      id: c.id, title: c.title, state: c.state as State, stateLabel: STATE_LABEL[c.state as State], stateReason: c.state_reason, size: c.size,
      goal, conditions: ev.items, conditionLine: `条件 ${ev.total}つ中${ev.doneCount}つ済`, certainty: ev.certainty,
      progress: this.progress(caseId), resume: parse(c.resume, null), wake: parse(c.wake, null),
      settings: parse(c.settings, {}), tracking: parse(c.tracking, null), createdAt: c.created, updatedAt: c.updated,
      assumptions: goal.assumptions,
      midwayChanges: this.changedMidway(caseId),
    };
  }
}
