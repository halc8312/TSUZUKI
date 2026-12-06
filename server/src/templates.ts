import type { App } from './app.js';
import type { Row } from './db.js';
import { emptyGoal, type Condition, type Goal } from './cases.js';
import { HttpError, id, now, parse } from './util.js';

export interface TemplateSpec {
  purposeTemplate: string; size: 'short' | 'long';
  conditions: { text: string; kind: Condition['kind']; aspects?: string[] }[];
  aspects: string[]; donts: string[]; rules: string[];
  inputs: { key: string; label: string; list?: boolean }[];
  outline: { key: string; kind: 'h' | 'p' | 'li' }[];
  exemplarIds: string[];
}

/** 型（T-1〜3）、パネル（T-4〜6）、見本（M-6） */
export class Templates {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  view(t: Row) {
    const spec = parse<TemplateSpec>(t.spec, {} as any);
    return {
      id: t.id, name: t.name, fromCase: t.from_case, uses: t.uses, spec, isPanel: !!t.panel, panelSpec: t.panel ? parse(t.panel_spec, null) : null,
      offerPanel: t.uses >= 4 && !t.panel && !t.panel_offered, createdAt: t.created,
    };
  }
  list() { return this.db.all('SELECT * FROM templates WHERE archived=0 ORDER BY uses DESC, created DESC').map(t => this.view(t)); }
  get(tid: string): Row { const t = this.db.get('SELECT * FROM templates WHERE id=? AND archived=0', tid); if (!t) throw new HttpError(404, '型が見つかりません'); return t; }

  /** T-1：完了カードから型にする前の確認。毎回変えるもの／引き継ぐもの／引き継がないもの */
  async preview(caseId: string) {
    const c = this.app.cases.row(caseId);
    if (!['complete', 'partial'].includes(c.state)) throw new HttpError(409, '完了した案件だけ型にできます');
    const g = this.app.cases.goal(caseId);
    const subs = this.db.all('SELECT name FROM subjects WHERE case_id=? AND excluded=0 ORDER BY ord', caseId).map(s => s.name);
    const aspects = this.db.all('SELECT name FROM aspects WHERE case_id=? AND excluded=0 ORDER BY ord', caseId).map(a => a.name);
    const doc = this.db.get(`SELECT * FROM artifacts WHERE case_id=? AND kind='doc' AND parent_id IS NULL`, caseId);
    const outline = doc ? this.app.artifacts.docBlocks(doc).filter(b => b.key).map(b => ({ key: (b.key ?? '').replace(/^s:.*/, 's:{対象}'), kind: b.kind })) : [];
    const uniq = outline.filter((o, i) => outline.findIndex(x => x.key === o.key) === i);
    // 目的・条件の文から具体名を一般化する（失敗したら元の文のまま）
    let purposeTemplate = g.purpose, condTexts = g.conditions.map(x => x.text);
    try {
      const r = await this.app.llm.callJson<{ purpose?: string; conditions?: string[] }>('plan', {
        task: 'template_spec', prompt:
          `次の目標札を、型（使い回す手順）にするために一般化してください。毎回変わる題材は {topic}、対象は {subjects} に置き換え、日付・相手先・結論は含めない。\n目的：${g.purpose}\n条件：${JSON.stringify(condTexts)}\n対象の例：${JSON.stringify(subs)}\n形式：{"purpose":"…","conditions":["…"]}`,
      }, { caseId });
      if (r.purpose) purposeTemplate = r.purpose;
      if (r.conditions?.length === condTexts.length) condTexts = r.conditions;
    } catch { /* 一般化できなくても型にはできる */ }
    const caseRules = this.db.all(`SELECT text FROM memories WHERE deleted=0 AND paused=0 AND scope=?`, caseId).map(m => m.text);
    const actions = this.db.all('SELECT DISTINCT target FROM actions WHERE case_id=?', caseId).map(a => a.target);
    const spec: TemplateSpec = {
      purposeTemplate, size: (c.size === 'long' ? 'long' : 'short'),
      conditions: g.conditions.map((x, i) => ({ text: condTexts[i], kind: x.kind, aspects: x.aspects })),
      aspects, donts: g.donts, rules: caseRules,
      inputs: [{ key: 'topic', label: '題材' }, { key: 'subjects', label: '対象', list: true }],
      outline: uniq, exemplarIds: [],
    };
    return {
      name: g.purpose.slice(0, 24),
      changePerRun: [`題材：${g.purpose}`, `対象：${subs.join('、') || '（なし）'}`, '資料'],
      carry: [`観点：${aspects.join('、') || '（なし）'}`, `条件の型：${condTexts.join(' / ')}`, `文書の並べ方：${uniq.map(o => o.key).join('、') || '（なし）'}`, ...caseRules.map(r => `自分のルール：${r}`)],
      dontCarry: [g.deadline ? `日付：${g.deadline}` : '日付', actions.length ? `相手先：${actions.join('、')}` : '相手先', g.decision ? `結論：${this.db.get('SELECT name FROM subjects WHERE id=?', g.decision.subjectId)?.name ?? ''}` : '結論', '調べた値と根拠'],
      spec,
    };
  }
  async save(caseId: string, name: string, spec: TemplateSpec): Promise<Row> {
    const tid = id('tp_');
    this.db.run('INSERT INTO templates(id,name,from_case,spec,uses,created) VALUES(?,?,?,?,0,?)', tid, name, caseId, JSON.stringify(spec), now());
    return this.get(tid);
  }
  patch(tid: string, p: { name?: string; spec?: Partial<TemplateSpec> }) {
    const t = this.get(tid);
    const spec = { ...parse<TemplateSpec>(t.spec, {} as any), ...(p.spec ?? {}) };
    this.db.run('UPDATE templates SET name=?, spec=? WHERE id=?', p.name ?? t.name, JSON.stringify(spec), tid);
    return this.view(this.get(tid));
  }
  /** 型や、パネルを外しても、過去の案件は残る（T-6） */
  remove(tid: string) { this.get(tid); this.db.run('UPDATE templates SET archived=1, panel=0 WHERE id=?', tid); }

  /** T-2：入力を差し替えて新しい案件を始める。前回の日付・相手先・結論・値は引き継がない */
  async fromTemplate(tid: string, inputs: { topic?: string; subjects?: string[] }): Promise<string> {
    const t = this.get(tid);
    const spec = parse<TemplateSpec>(t.spec, {} as any);
    const fill = (s: string) => s.replaceAll('{topic}', inputs.topic ?? '').replaceAll('{subjects}', (inputs.subjects ?? []).join('、'));
    const goal: Goal = {
      ...emptyGoal(), purpose: fill(spec.purposeTemplate), donts: spec.donts ?? [],
      conditions: spec.conditions.map((c, i) => ({ id: `c${i + 1}`, text: fill(c.text), kind: c.kind, aspects: c.aspects, assumed: false })),
      assumptions: [`型「${t.name}」から始めました`],
    };
    const cid = this.app.cases.create(fill(spec.purposeTemplate).slice(0, 30) || t.name, spec.size, goal);
    this.db.run('UPDATE cases SET template_id=? WHERE id=?', tid, cid);
    this.db.run('INSERT INTO goal_history(id,case_id,at,by,summary,before,after) VALUES(?,?,?,?,?,?,?)', id('gh_'), cid, now(), 'initial', '型から目標札をつくった', '{}', JSON.stringify(goal));
    (inputs.subjects ?? []).forEach((s, i) => this.db.run('INSERT INTO subjects(id,case_id,name,status,ord) VALUES(?,?,?,?,?)', id('s_'), cid, s, 'pending', i));
    spec.aspects.forEach((a, i) => this.db.run('INSERT INTO aspects(id,case_id,name,ord) VALUES(?,?,?,?)', id('x_'), cid, a, i));
    for (const r of spec.rules ?? []) { try { this.app.memory.add('case', cid, r, 'user'); } catch { /* 消された項目 */ } }
    if (spec.exemplarIds?.length) { const s = this.app.cases.settings(cid); s.exemplarIds = spec.exemplarIds; this.app.cases.setSettings(cid, s); }
    this.app.cases.event(cid, 'goalcard', { text: `型「${t.name}」で始めます。日付・相手先・結論は引き継いでいません`, assumptions: goal.assumptions });
    this.db.run('UPDATE templates SET uses=uses+1 WHERE id=?', tid);
    const uses = this.db.get('SELECT uses, panel, panel_offered FROM templates WHERE id=?', tid)!;
    if (uses.uses >= 4 && !uses.panel && !uses.panel_offered) {            // T-4：パネル化の提案は一度だけ
      this.db.run('UPDATE templates SET panel_offered=1 WHERE id=?', tid);
      this.app.cases.event(cid, 'panel_offer', { templateId: tid, text: `この型を${uses.uses}回使いました。専用のパネルにしますか` });
    }
    return cid;
  }

  // ── パネル（T-5） ──
  makePanel(tid: string) {
    const t = this.get(tid);
    const spec = parse<TemplateSpec>(t.spec, {} as any);
    const panelSpec = { fields: spec.inputs.map(i => ({ ...i, kind: i.list ? 'list' : 'text' })), columns: spec.aspects };
    this.db.run('UPDATE templates SET panel=1, panel_spec=?, panel_offered=1 WHERE id=?', JSON.stringify(panelSpec), tid);
    return this.view(this.get(tid));
  }
  removePanel(tid: string) { this.get(tid); this.db.run('UPDATE templates SET panel=0 WHERE id=?', tid); }
  panels() { return this.list().filter(t => t.isPanel); }
  /** 一画面：入力欄・前回までの結果・今回の結果 */
  panelView(tid: string) {
    const t = this.get(tid);
    if (!t.panel) throw new HttpError(404, 'パネルではありません');
    const cases = this.db.all(`SELECT id,title,state FROM cases WHERE template_id=? ORDER BY created DESC, rowid DESC`, tid);
    const summarize = (c: Row) => ({ caseId: c.id, title: c.title, state: c.state, ...this.resultOf(c.id) });
    const current = cases[0] && ['running', 'preparing', 'your_turn'].includes(cases[0].state) ? cases[0] : null;
    const prevList = cases.filter(c => c !== current && ['complete', 'partial', 'failed'].includes(c.state));
    return { template: this.view(t), previous: prevList[0] ? summarize(prevList[0]) : null, history: prevList.slice(1, 5).map(c => ({ caseId: c.id, title: c.title, state: c.state })), current: current ? summarize(current) : null };
  }
  private resultOf(caseId: string) {
    const table = this.db.get(`SELECT * FROM artifacts WHERE case_id=? AND kind='table'`, caseId);
    const g = this.app.cases.goal(caseId);
    return { table: table ? this.app.artifacts.renderTable(table) : null, decision: g.decision ? this.db.get('SELECT name FROM subjects WHERE id=?', g.decision.subjectId)?.name ?? null : null, progress: this.app.cases.progress(caseId).line };
  }
  async runPanel(tid: string, inputs: { topic?: string; subjects?: string[] }) {
    const cid = await this.fromTemplate(tid, inputs);
    this.app.cases.setState(cid, 'running');
    this.app.runner.start(cid);
    return cid;
  }
  /** 言葉で頼んで、項目を足す・直す */
  async editPanel(tid: string, text: string) {
    const t = this.get(tid);
    if (!t.panel) throw new HttpError(404, 'パネルではありません');
    const spec = parse<TemplateSpec>(t.spec, {} as any);
    const ps = parse<any>(t.panel_spec, { fields: [], columns: [] });
    const r = await this.app.llm.callJson<{ add_columns?: string[]; remove_columns?: string[]; rename?: { from: string; to: string }[]; add_fields?: { key: string; label: string }[] }>('plan', {
      task: 'panel_edit', prompt: `パネルの項目を、指示どおりに直してください。\n今の結果の列：${JSON.stringify(ps.columns)}\n入力欄：${JSON.stringify(ps.fields)}\n指示：${text}\n形式：{"add_columns":[],"remove_columns":[],"rename":[{"from":"","to":""}],"add_fields":[{"key":"","label":""}]}`,
    });
    for (const n of r.add_columns ?? []) if (!ps.columns.includes(n)) { ps.columns.push(n); spec.aspects.push(n); }
    for (const n of r.remove_columns ?? []) { ps.columns = ps.columns.filter((x: string) => x !== n); spec.aspects = spec.aspects.filter(x => x !== n); }
    for (const rn of r.rename ?? []) { ps.columns = ps.columns.map((x: string) => x === rn.from ? rn.to : x); spec.aspects = spec.aspects.map(x => x === rn.from ? rn.to : x); }
    for (const f of r.add_fields ?? []) if (f.key && !ps.fields.some((x: any) => x.key === f.key)) { ps.fields.push({ ...f, kind: 'text' }); spec.inputs.push({ key: f.key, label: f.label }); }
    this.db.run('UPDATE templates SET spec=?, panel_spec=? WHERE id=?', JSON.stringify(spec), JSON.stringify(ps), tid);
    return this.panelView(tid);
  }

  // ── 型で作った案件での直しを、型へ反映するか（T-3） ──
  async offerReflect(caseId: string, before: string, after: string) {
    const c = this.app.cases.row(caseId);
    if (!c.template_id || before === after) return;
    if (this.db.get(`SELECT 1 FROM proposals WHERE case_id=? AND kind='handoff' AND payload LIKE '%templateReflect%'`, caseId)) return;
    await this.app.proactive.register(caseId, [{
      kind: 'handoff', title: 'この直しを、型にも反映しますか', why: '型で作った案件で、本人が直しました', effect: '目的', condId: 'purpose',
      payload: { templateReflect: true, templateId: c.template_id, before: before.slice(0, 300), after: after.slice(0, 300) },
    }]);
  }
  async reflect(tid: string, before: string, after: string) {
    const t = this.get(tid);
    const spec = parse<TemplateSpec>(t.spec, {} as any);
    let rule = `直しの例：「${before.slice(0, 60)}」→「${after.slice(0, 60)}」`;
    try { const r = await this.app.llm.callJson<{ rule?: string }>('verify', { task: 'edit_rule', prompt: `次の直しから、次回以降に守る一文の規則を作ってください。\n前：${before}\n後：${after}\n形式：{"rule":"…"}` }); if (r.rule) rule = r.rule; } catch { /* 直しの例のまま保存する */ }
    spec.rules = [...(spec.rules ?? []), rule];
    this.db.run('UPDATE templates SET spec=? WHERE id=?', JSON.stringify(spec), tid);
    return rule;
  }

  // ── 見本（M-6） ──
  saveExemplar(artifactId: string, blockIds: string[], name: string): Row {
    const a = this.app.artifacts.get(artifactId);
    if (a.kind !== 'doc') throw new HttpError(400, '文書の一部を見本にできます');
    const text = this.app.artifacts.docBlocks(a).filter(b => !blockIds.length || blockIds.includes(b.id)).map(b => `${b.kind === 'h' ? '## ' : b.kind === 'li' ? '- ' : ''}${b.text}`).join('\n');
    const eid = id('ex_');
    this.db.run('INSERT INTO exemplars(id,name,text,from_case,from_artifact,created) VALUES(?,?,?,?,?,?)', eid, name, text, a.case_id, a.id, now());
    return this.db.get('SELECT * FROM exemplars WHERE id=?', eid)!;
  }
  exemplars() { return this.db.all('SELECT * FROM exemplars ORDER BY created DESC').map(e => ({ id: e.id, name: e.name, text: e.text, fromCase: e.from_case, createdAt: e.created })); }
  removeExemplar(eid: string) { this.db.run('DELETE FROM exemplars WHERE id=?', eid); }
  useExemplar(caseId: string, eid: string, on = true) {
    const s = this.app.cases.settings(caseId);
    const set = new Set<string>(s.exemplarIds ?? []);
    on ? set.add(eid) : set.delete(eid);
    s.exemplarIds = [...set]; this.app.cases.setSettings(caseId, s);
  }
  exemplarPrompt(caseId: string): string {
    const ids: string[] = this.app.cases.settings(caseId).exemplarIds ?? [];
    const ex = ids.map(i => this.db.get('SELECT * FROM exemplars WHERE id=?', i)).filter(Boolean) as Row[];
    return ex.length ? `見本（文体・並べ方・見た目をこの見本に合わせる。中身はまねしない）：\n${ex.map(e => `【${e.name}】\n${e.text}`).join('\n\n')}\n\n` : '';
  }
}
