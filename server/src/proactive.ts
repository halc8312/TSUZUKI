import type { App } from './app.js';
import type { Row } from './db.js';
import { KINDS, KIND_LABEL, type Kind, type Mode } from './delegation.js';
import { HttpError, id, norm, now, parse } from './util.js';
import { NotConnected } from './llm.js';

const MAX_PER_SCENE = 3;

export class Proactive {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  view(p: Row) {
    return {
      id: p.id, caseId: p.case_id, kind: p.kind as string, kindLabel: KIND_LABEL[p.kind as Kind] ?? '寄り道', title: p.title, why: p.why, effect: p.effect,
      condId: p.cond_id, state: p.state, prepared: !!p.prepared, preparedNote: parse<any>(p.payload, {}).preparedNote ?? null, detour: !!p.sideline, createdAt: p.created,
    };
  }
  open(caseId: string) {
    return this.db.all(`SELECT * FROM proposals WHERE case_id=? AND state='open' ORDER BY created DESC`, caseId).map(p => this.view(p));
  }

  private validCond(caseId: string, condId: string | undefined): string | null {
    if (!condId) return null;
    if (condId === 'purpose') return condId;
    const g = this.app.cases.goal(caseId);
    if (g.conditions.some(c => c.id === condId) || g.milestones.some(m => m.id === condId)) return condId;
    return null;
  }
  private effectLabel(caseId: string, condId: string): string {
    const g = this.app.cases.goal(caseId);
    if (condId === 'purpose') return '目的';
    const i = g.conditions.findIndex(c => c.id === condId);
    if (i >= 0) return `条件${'①②③④⑤⑥⑦⑧⑨'[i] ?? i + 1} ${g.conditions[i].text}`;
    return g.milestones.find(m => m.id === condId)?.title ?? '';
  }

  /** 提案を登録する。理由と効く場所がないもの、目標に結び付かないものは捨てる（P-1）。1場面は最大3つ（P-2） */
  async register(caseId: string, cands: { kind: Kind | 'detour'; title: string; why?: string; effect?: string; condId?: string; payload?: any }[]): Promise<Row[]> {
    const dg = this.app.delegation.effective(caseId);
    const out: Row[] = [];
    const openNow = this.db.get(`SELECT COUNT(*) AS n FROM proposals WHERE case_id=? AND state='open' AND sideline=0`, caseId)!.n as number;
    let room = Math.max(0, MAX_PER_SCENE - openNow);
    for (const c of cands) {
      const detour = c.kind === 'detour';
      if (!detour && !KINDS.includes(c.kind as Kind)) continue;
      if (!detour && dg.proactive[c.kind as Kind].mode === 'off') continue;
      if (!c.title?.trim() || !c.why?.trim()) continue;
      const cond = detour ? (this.validCond(caseId, c.condId) ?? 'purpose') : this.validCond(caseId, c.condId);
      if (!cond) continue;
      if (this.db.get(`SELECT 1 FROM proposals WHERE case_id=? AND kind=? AND (title=? OR (state IN ('open','taken') AND cond_id=? AND kind != 'detour'))`, caseId, c.kind, c.title, cond) && !detour) continue;
      if (this.db.get('SELECT 1 FROM proposals WHERE case_id=? AND title=?', caseId, c.title)) continue;
      if (!detour) { if (room <= 0) continue; room--; }
      const pid = id('pr_');
      this.db.run('INSERT INTO proposals(id,case_id,kind,title,why,effect,cond_id,payload,state,created,prepared,sideline) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
        pid, caseId, c.kind, c.title.trim(), c.why.trim(), (c.effect?.trim() || this.effectLabel(caseId, cond)), cond, JSON.stringify(c.payload ?? {}), 'open', now(), c.payload?.prepared ? 1 : 0, detour ? 1 : 0);
      const row = this.db.get('SELECT * FROM proposals WHERE id=?', pid)!;
      out.push(row);
      this.app.cases.event(caseId, detour ? 'detour' : 'proposal', { ...this.view(row) });
      if (!detour && dg.proactive[c.kind as Kind].mode === 'notify')
        await this.app.notifier.push({ caseId, kind: 'proposal', title: this.app.notifier.caseTitle(caseId), body: c.title.trim() });
    }
    return out;
  }

  /** 区切りのあとに、①次の一歩 ②抜けの指摘（段階2では③も）を考えて出す */
  async generate(caseId: string, trigger: string): Promise<Row[]> {
    const dg = this.app.delegation.effective(caseId);
    const kinds = (['next', 'gap', 'obstacle'] as Kind[]).filter(k => dg.proactive[k].mode !== 'off');
    if (!kinds.length) return [];
    const goal = this.app.cases.goal(caseId), ev = this.app.cases.evaluate(caseId);
    let res: { proposals?: any[] };
    try {
      res = await this.app.llm.callJson('proactive', {
        task: 'proposals', prompt:
          `${this.app.memory.forPrompt(caseId, '先回り')}あなたは本人の目標を手放さない助手です。次の状況から、本人が頼む前に用意しておくとよい提案を最大3つ考えてください。\n` +
          `種類：next=済んだ結果から自然に続く作業／gap=目標に必要だが条件に入っていないこと／obstacle=期限や順序の先の障害（期限があるときだけ）。使ってよいのは ${kinds.join(', ')} です。\n` +
          `規則：どの提案も cond_id に目標札の条件のid（または purpose）を持ち、why に「なぜ今か」、effect に「目標のどこに効くか」を一行で書く。目標に結び付かない提案は出さない。\n` +
          `目標：${goal.purpose}\n期限：${goal.deadline ?? 'なし'}\n条件：${JSON.stringify(ev.items.map(i => ({ id: i.id, text: i.text, status: i.status })))}\nきっかけ：${trigger}\n` +
          `形式：{"proposals":[{"kind":"next","title":"…","why":"…","effect":"…","cond_id":"…","instruction":"採用したときに実行する指示"}]}`,
      }, { caseId });
    } catch (e) { if (e instanceof NotConnected) return []; throw e; }
    const cands = (res.proposals ?? []).filter(p => kinds.includes(p.kind)).map(p => ({
      kind: p.kind as Kind, title: String(p.title ?? ''), why: p.why, effect: p.effect, condId: p.cond_id, payload: { instruction: p.instruction ?? p.title },
    }));
    return this.register(caseId, cands);
  }

  // ── 採用・見送り・減らす ──
  async take(proposalId: string) {
    const p = this.mustGet(proposalId);
    this.db.run(`UPDATE proposals SET state='taken' WHERE id=?`, proposalId);
    this.db.run('UPDATE proposal_stats SET declined_streak=0 WHERE kind=?', p.kind);
    const payload = parse<any>(p.payload, {});
    if (p.kind === 'handoff') return { kind: 'handoff', next: 'choose_scope' };
    if (payload.goalPatch) { this.app.longrun.applyGoalPatch(p.case_id, payload.goalPatch); this.cases_event_adopted(p, 'goal'); return { kind: 'goal_change' }; }
    if (p.prepared && payload.prepared) {
      const r = await this.app.tracker.adoptPrepared(p.case_id, payload.prepared);
      this.app.cases.event(p.case_id, 'adopted', { proposalId, title: p.title, applied: r });
      return { kind: 'prepared', applied: r };
    }
    if (p.kind === 'link') {
      const r = await this.app.tracker.adoptLink(p.case_id, payload);
      return { kind: 'link', ...r };
    }
    if (payload.instruction && !p.sideline) {
      const r = await this.app.runner.instruct(p.case_id, payload.instruction, { fromProposal: true, mode: 'in_goal' });
      return { ...r, kind: 'instruct' as const };
    }
    return { kind: 'noted' };
  }
  private cases_event_adopted(p: Row, what: string) { this.app.cases.event(p.case_id, 'adopted', { proposalId: p.id, title: p.title, applied: what }); }
  later(proposalId: string) { this.mustGet(proposalId); this.db.run(`UPDATE proposals SET state='snoozed' WHERE id=?`, proposalId); }
  /** 「今回は不要」。同じ種類が2回続けて断られたら、その種類を一段控えめにして一度だけ知らせる（P-6） */
  dismiss(proposalId: string) {
    const p = this.mustGet(proposalId);
    this.db.run(`UPDATE proposals SET state='dismissed' WHERE id=?`, proposalId);
    this.app.tracker.discardPrepared(p);
    if (p.kind === 'detour') return { downgraded: null };
    this.db.run('INSERT INTO proposal_stats(kind,case_id,declined_streak) VALUES(?,?,1) ON CONFLICT(kind,case_id) DO UPDATE SET declined_streak=declined_streak+1', p.kind, '');
    const s = this.db.get('SELECT declined_streak AS n FROM proposal_stats WHERE kind=? AND case_id=?', p.kind, '')!;
    if (s.n >= 2) {
      const lowered = this.lowerKind(p.kind as Kind);
      this.db.run('UPDATE proposal_stats SET declined_streak=0 WHERE kind=?', p.kind);
      if (lowered) {
        this.app.cases.event(p.case_id, 'notice', { text: 'この種類の提案を控えめにしました。任せ方から戻せます', kind: p.kind, to: lowered });
        return { downgraded: lowered };
      }
    }
    return { downgraded: null };
  }
  private lowerKind(k: Kind): Mode | null {
    const d = this.app.delegation.global();
    const cur = d.proactive[k].mode;
    const next: Mode | null = cur === 'notify' ? 'show' : cur === 'show' ? 'off' : null;
    if (!next) return null;
    d.proactive[k].mode = next; this.app.delegation.save(d);
    return next;
  }
  /** 長押しの「この種類は減らす」 */
  reduce(proposalId: string) {
    const p = this.mustGet(proposalId);
    this.db.run(`UPDATE proposals SET state='dismissed' WHERE id=?`, proposalId);
    return { lowered: this.lowerKind(p.kind as Kind) };
  }
  /** 長押しの「この目標では出さない」 */
  offHere(proposalId: string) {
    const p = this.mustGet(proposalId);
    this.db.run(`UPDATE proposals SET state='dismissed' WHERE id=?`, proposalId);
    this.app.delegation.patchCaseOverride(p.case_id, { proactive: { [p.kind]: { mode: 'off' } } });
  }
  private mustGet(pid: string): Row {
    const p = this.db.get('SELECT * FROM proposals WHERE id=?', pid);
    if (!p) throw new HttpError(404, '提案が見つかりません');
    return p;
  }

  // ── ⑥ 直しの引き継ぎ（M-4）：同じ直しが2回続いたときだけ、一度だけ尋ねる ──
  async checkRepeatedEdit(caseId: string) {
    const logs = this.db.all('SELECT * FROM edit_log WHERE case_id=? ORDER BY at DESC LIMIT 3', caseId);
    if (logs.length < 2) return;
    const [a, b] = [parse<any>(logs[0].summary, {}), parse<any>(logs[1].summary, {})];
    let v: { same?: boolean; rule?: string };
    try {
      v = await this.app.llm.callJson('verify', {
        task: 'same_edit', prompt:
          `本人が成果物に加えた2つの直しが、同じ方針（好みや書き方の規則）によるものか判定してください。\n直し1：「${b.before}」→「${b.after}」\n直し2：「${a.before}」→「${a.after}」\n形式：{"same":true,"rule":"一文の規則（例：結論を先頭に書く）"}。同じでなければ same を false に。`,
      }, { caseId });
    } catch { return; }
    if (!v.same || !v.rule) return;
    const key = norm(v.rule);
    if (this.db.get(`SELECT 1 FROM proposals WHERE kind='handoff' AND payload LIKE ?`, `%${key}%`)) return; // 一度だけ尋ねる
    await this.register(caseId, [{
      kind: 'handoff', title: `「${v.rule}」という直しが続いています。次から最初にそうしますか`,
      why: '同じ種類の直しが2回続きました', effect: '目的', condId: 'purpose', payload: { rule: v.rule, key },
    }]);
  }
  /** 引き継ぎの答え。always=いつも／kind=この種類だけ／never=覚えない */
  answerHandoff(proposalId: string, choice: 'always' | 'kind' | 'never'): any {
    const p = this.mustGet(proposalId);
    const payload = parse<any>(p.payload, {});
    this.db.run(`UPDATE proposals SET state='taken' WHERE id=?`, proposalId);
    if (payload.templateReflect) {
      if (choice === 'never') return null;
      return this.app.templates.reflect(payload.templateId, payload.before, payload.after);
    }
    if (choice === 'never') return null;
    const m = this.app.memory.add(choice === 'always' ? 'always' : 'case', p.case_id, payload.rule, 'inferred');
    return this.app.memory.view(m);
  }
}
