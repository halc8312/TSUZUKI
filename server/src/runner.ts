import type { App } from './app.js';
import type { Row } from './db.js';
import { Aborted, NotConnected } from './llm.js';
import { emptyGoal, type Condition, type Goal, type Milestone } from './cases.js';
import { HttpError, id, now, parse } from './util.js';
import type { Mark } from './research.js';

interface Plan {
  size?: 'quick' | 'short' | 'long';
  answer?: string;
}
const CIRCLED = '①②③④⑤⑥⑦⑧⑨';

/** 案件を進める実行エンジン。進め方の骨組みはコードで決め、各工程の中身だけをAIに任せる */
export class Runner {
  active = new Map<string, AbortController>();
  /** 同時に調べる対象の数（段階4の並行調査） */
  parallel = Number(process.env.TSUZUKI_PARALLEL ?? 3);
  constructor(private app: App) {}
  private get db() { return this.app.db; }
  private get cases() { return this.app.cases; }

  isRunning(caseId: string) { return this.active.has(caseId); }

  // ───────── 依頼を受ける（G-1, G-2） ─────────
  async intake(text: string, opts: { forceCase?: boolean; size?: 'short' | 'long'; materials?: { title?: string; url?: string; text?: string }[] } = {}): Promise<
    { kind: 'quick'; answer: string } | { kind: 'case'; caseId: string }> {
    let size: 'quick' | 'short' | 'long' = opts.size ?? 'short';
    if (!opts.forceCase && !opts.size) {
      const tpls = this.app.templates.list();
      const t = await this.app.llm.callJson<Plan & { template?: string; inputs?: { topic?: string; subjects?: string[] } }>('triage', {
        task: 'triage', prompt:
          `次の依頼の大きさを判定してください。\nquick=一往復で答えられる質問・相談／short=調べてまとめる数分〜数十分の仕事／long=数週間以上かかる、節目のある目標。\n` +
          `quick のときは answer に短い答え（結論から）を書く。\n` +
          (tpls.length ? `依頼が次の型で足りるなら、template にその id を、inputs に topic と subjects を入れる：${JSON.stringify(tpls.map(x => ({ id: x.id, name: x.name })))}\n` : '') +
          `依頼：${text}\n形式：{"size":"quick|short|long","answer":"…","template":null,"inputs":null}`,
      });
      size = t.size ?? 'short';
      if (t.template && size !== 'quick' && tpls.some(x => x.id === t.template)) {
        const caseId = await this.app.templates.fromTemplate(t.template, t.inputs ?? {});
        return { kind: 'case', caseId };
      }
      if (size === 'quick') return { kind: 'quick', answer: t.answer ?? '' };
    } else if (opts.forceCase && !opts.size) size = 'short';
    const caseId = await this.createFromRequest(text, size === 'long' ? 'long' : 'short');
    for (const m of opts.materials ?? []) {
      if (m.url) await this.app.research.ingestUrl(caseId, m.url, 'user', m.title);
      else if (m.text) this.app.research.addText(caseId, m.title ?? '資料', m.text);
    }
    return { kind: 'case', caseId };
  }

  /** 目標札の案をつくり、仮置きのまま案件を準備中にする */
  async createFromRequest(text: string, size: 'short' | 'long'): Promise<string> {
    const plan = await this.app.llm.callJson<any>('plan', {
      task: 'goalcard', prompt: this.goalPrompt(text, size),
    });
    const { goal, subjects, aspects, questions, title } = this.normalizePlan(plan, size);
    const caseId = this.cases.create(title || text.slice(0, 30), size, goal);
    this.db.run('INSERT INTO goal_history(id,case_id,at,by,summary,before,after) VALUES(?,?,?,?,?,?,?)', id('gh_'), caseId, now(), 'initial', '目標札の案', '{}', JSON.stringify(goal));
    subjects.forEach((s: string, i: number) => this.db.run('INSERT INTO subjects(id,case_id,name,status,ord) VALUES(?,?,?,?,?)', id('s_'), caseId, s, 'pending', i));
    aspects.forEach((a: string, i: number) => this.db.run('INSERT INTO aspects(id,case_id,name,ord) VALUES(?,?,?,?)', id('x_'), caseId, a, i));
    this.cases.event(caseId, 'user', { text });
    this.cases.event(caseId, 'goalcard', { text: 'この条件が済んだら完了とします。違えば直してください。始めます', assumptions: goal.assumptions });
    // 開始時の質問は最大2つ。取り返しがつかない場合と、仮置きで結果が大きく割れる場合だけ
    for (const q of questions.slice(0, 2)) this.cases.event(caseId, 'question', { qid: id('q_'), ...q, answered: false });
    return caseId;
  }
  private goalPrompt(text: string, size: string) {
    return `${this.app.memory.forPrompt('', '目標札')}依頼から目標札の案をつくってください。\n依頼：${text}\n大きさ：${size === 'long' ? '長い目標（節目つき）' : '短い仕事（目的と完了条件だけの簡易な目標札）'}\n` +
      `規則：未指定の条件は質問せず仮置き（assumed:true）にして assumptions に一行で書く。条件の kind は compare=複数の対象を観点で比べる／decide=1つを選ぶ・推す／deliverable=文書にまとめる／free=それ以外。` +
      `compare の条件は、特定の観点だけが対象なら aspects に観点名を入れる。questions は、取り返しがつかない場合か、仮置きで結果が大きく割れる場合だけ（最大2つ。why は "irreversible" か "splits"）。` +
      `subjects は比べる対象の名前、aspects は観点の名前。\n` +
      `形式：{"title":"案件名","purpose":"目的","conditions":[{"text":"…","kind":"compare","aspects":[],"assumed":false}],"donts":[],"deadline":null,"subjects":[],"aspects":[],"milestones":[{"title":"…","conditions":[0]}],"assumptions":["…"],"questions":[{"q":"…","why":"splits","options":["…"],"assumed":"…"}]}`;
  }
  normalizePlan(plan: any, size: 'short' | 'long') {
    const conditions: Condition[] = (plan.conditions ?? []).map((c: any, i: number) => ({
      id: `c${i + 1}`, text: String(c.text ?? ''), kind: ['compare', 'decide', 'deliverable', 'free'].includes(c.kind) ? c.kind : 'free',
      aspects: Array.isArray(c.aspects) && c.aspects.length ? c.aspects.map(String) : undefined, assumed: !!c.assumed,
    })).filter((c: Condition) => c.text);
    const milestones: Milestone[] = size === 'long' ? (plan.milestones ?? []).map((m: any, i: number) => ({
      id: `m${i + 1}`, title: String(m.title ?? ''), condIds: (m.conditions ?? []).map((n: number) => conditions[n]?.id).filter(Boolean), status: 'todo',
    })).filter((m: Milestone) => m.title) : [];
    const goal: Goal = {
      ...emptyGoal(), purpose: String(plan.purpose ?? ''), conditions, donts: (plan.donts ?? []).map(String), deadline: plan.deadline ?? null, milestones,
      assumptions: (plan.assumptions ?? []).map(String),
    };
    const questions = (plan.questions ?? []).filter((q: any) => q?.q && ['irreversible', 'splits'].includes(q.why)).map((q: any) => ({ q: String(q.q), why: q.why, options: q.options ?? [], assumed: q.assumed ?? null }));
    return { goal, subjects: (plan.subjects ?? []).map(String), aspects: (plan.aspects ?? []).map(String), questions, title: String(plan.title ?? '') };
  }

  // ───────── 開始・停止・再開（C-5） ─────────
  start(caseId: string): void {
    const c = this.cases.row(caseId);
    if (this.active.has(caseId)) return;
    if (['complete', 'partial', 'failed', 'preparing', 'your_turn', 'stopped', 'sleeping', 'shelved'].includes(c.state)) this.cases.setState(caseId, 'running');
    this.launch(caseId, 'run');
  }
  /** テストと呼び出し側が完了を待てるように、Promiseを返す版 */
  startAndWait(caseId: string): Promise<void> { this.start(caseId); return this.waitFor(caseId); }
  waitFor(caseId: string): Promise<void> { return this.pending.get(caseId) ?? Promise.resolve(); }
  private pending = new Map<string, Promise<void>>();

  private launch(caseId: string, kind: string) {
    const ctl = new AbortController();
    this.active.set(caseId, ctl);
    const runId = id('r_');
    this.db.run('INSERT INTO runs(id,case_id,state,plan,steps,created,updated,kind) VALUES(?,?,?,?,?,?,?,?)', runId, caseId, 'running', '{}', '[]', now(), now(), kind);
    const p = this.execute(caseId, runId, ctl).catch(e => this.fail(caseId, runId, e)).finally(() => {
      this.active.delete(caseId); this.pending.delete(caseId);
      this.db.run(`UPDATE runs SET state=CASE WHEN state='running' THEN 'ended' ELSE state END, updated=? WHERE id=?`, now(), runId);
    });
    this.pending.set(caseId, p);
  }
  /** 即座に止める。進行中のAI呼び出しを中断し、再開の指示まで進めない */
  stop(caseId: string, reason = '本人が止めました') {
    const c = this.cases.row(caseId);
    this.active.get(caseId)?.abort();
    if (['running', 'preparing', 'your_turn'].includes(c.state)) {
      this.db.run(`DELETE FROM jobs WHERE case_id=? AND state='queued' AND kind='run'`, caseId);
      this.cases.setState(caseId, 'stopped', reason);
      this.db.run('UPDATE cases SET resume=? WHERE id=?', JSON.stringify(this.resumeInfo(caseId)), caseId);
      this.cases.event(caseId, 'stopped', { reason, ...this.resumeInfo(caseId) });
    }
  }
  resumeInfo(caseId: string) {
    const p = this.cases.progress(caseId);
    const last = this.db.get(`SELECT name FROM subjects WHERE case_id=? AND status='done' ORDER BY ord DESC LIMIT 1`, caseId);
    const rest = p.subjects.filter(s => s.status !== 'done').map(s => s.name);
    return { lastDone: last?.name ?? null, remaining: rest, line: p.line };
  }
  resume(caseId: string, opts: { conditions?: boolean } = {}) {
    const c = this.cases.row(caseId);
    if (c.state !== 'stopped') throw new HttpError(409, '止めている案件だけ再開できます');
    void opts;
    this.start(caseId);
  }
  finishHere(caseId: string) {
    const c = this.cases.row(caseId);
    if (!['stopped', 'your_turn', 'running'].includes(c.state)) throw new HttpError(409, 'この状態では終えられません');
    this.active.get(caseId)?.abort();
    // 調べていない行は未確認のまま残す
    for (const s of this.db.all(`SELECT * FROM subjects WHERE case_id=? AND excluded=0 AND status IN ('pending','reading')`, caseId)) {
      this.db.run(`UPDATE subjects SET status='no_source', note=? WHERE id=?`, '調べる前に終えました', s.id);
      for (const a of this.db.all('SELECT * FROM aspects WHERE case_id=? AND excluded=0', caseId)) this.app.research.ensureCell(caseId, s.id, a.id);
    }
    this.app.artifacts.snapshotTable(caseId, 'ai', 'ここまでで終えた');
    this.conclude(caseId, true);
  }

  // ───────── 本体 ─────────
  private async execute(caseId: string, runId: string, ctl: AbortController) {
    const tried: string[] = [];
    const ctx = () => ({ caseId, signal: ctl.signal, tried, fallback: this.app.delegation.effective(caseId).fallbackModels });
    const check = () => { if (ctl.signal.aborted) throw new Aborted(); };
    const step = (name: string, status: string) => {
      const r = this.db.get('SELECT steps FROM runs WHERE id=?', runId)!;
      const steps = parse<any[]>(r.steps, []); steps.push({ name, status, at: now() });
      this.db.run('UPDATE runs SET steps=?, updated=? WHERE id=?', JSON.stringify(steps), now(), runId);
    };
    const notes: string[] = [];
    let limitHit = false;

    // 1. 本人が渡した資料を読み込む（読めなかったものは記録）
    check(); step('materials', 'start');
    const subjects = () => this.db.all('SELECT * FROM subjects WHERE case_id=? AND excluded=0 ORDER BY ord', caseId);
    const aspects = () => this.db.all('SELECT * FROM aspects WHERE case_id=? AND excluded=0 ORDER BY ord', caseId);

    // 2. 対象ごとの調査（件数と状態だけを進み具合に出す）
    const todo = subjects().filter(s => s.status !== 'done');
    if (todo.length >= this.app.estimateThreshold) {
      this.cases.event(caseId, 'estimate', this.app.estimate.forCase(caseId));    // 並行調査の前に見積りを見せる（R-6）
    }
    let i = 0;
    const worker = async () => {
      while (i < todo.length) {
        const s = todo[i++];
        check();
        if (this.app.estimate.limitReached(caseId)) { limitHit = true; return; }
        await this.researchSubject(caseId, s, aspects(), ctx(), notes);
        this.app.bus.publish(caseId, { type: 'progress', at: now(), body: this.cases.progress(caseId) });
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, Math.min(this.parallel, todo.length)) }, worker));
    check(); step('research', 'done');
    if (limitHit) {
      // 利用の目安に近づいた：実績・残りの見積り・不明分と、3つの選択肢を示して止まる（C-6）
      this.cases.event(caseId, 'limit', { ...this.app.estimate.forCase(caseId), options: ['このまま仕上げる', '範囲を狭める', '止める'], text: '利用の目安に近づきました' });
      this.cases.setState(caseId, 'your_turn', '利用の目安に近づきました');
      await this.app.notifier.push({ caseId, kind: 'your_turn', title: this.cases.row(caseId).title, body: '利用の目安に近づきました' });
      return;
    }

    // 3. 成果物（文書）の更新。本人の直しは守る
    await this.compose(caseId, ctx(), notes);
    check();
    this.app.artifacts.snapshotTable(caseId, 'ai', '調査結果を反映');

    // 4. 完了判定と報告
    if (tried.length) notes.push(...tried.slice(0, 6));
    this.conclude(caseId, false, notes);
    // 5. 先回り
    try { await this.app.tracker.findLinks(caseId); if (this.cases.goal(caseId).deadline) await this.app.longrun.proposeGoalChange(caseId); await this.app.proactive.generate(caseId, '報告のあと'); } catch (e) { if (!(e instanceof NotConnected) && !(e instanceof Aborted)) this.cases.event(caseId, 'notice', { text: `提案を作れませんでした：${(e as Error).message}` }); }
    step('end', 'done');
  }

  private async researchSubject(caseId: string, s: Row, aspects: Row[], ctx: any, notes: string[]) {
    this.db.run(`UPDATE subjects SET status='reading', note=NULL WHERE id=?`, s.id);
    this.app.bus.publish(caseId, { type: 'progress', at: now(), body: this.cases.progress(caseId) });
    // 本人が渡した資料 ＋ AIが見つけた資料
    let materials = this.db.all(`SELECT * FROM materials WHERE case_id=? AND excluded=0 AND status='ok'`, caseId);
    const webOk = this.app.reads.can(caseId, 'web');
    if (!webOk) notes.push('Webの閲覧が「読まない」のため、本人が渡した資料だけで進めます');
    const found = !webOk ? { urls: [] as { url: string; title?: string }[], note: undefined as string | undefined } : await this.app.research.findSources(caseId, s, aspects, ctx).catch(e => { if (e instanceof Aborted) throw e; notes.push(`${s.name}：検索に失敗しました`); return { urls: [], note: undefined as string | undefined }; });
    if (found.note) notes.push(found.note);
    const unread: string[] = [];
    for (const u of found.urls) {
      this.app.reads.log(caseId, 'web', u.url);
      const m = await this.app.research.ingestUrl(caseId, u.url, 'ai', u.title);
      if (m.status !== 'ok') unread.push(`${m.title}：${m.error}`);
    }
    materials = this.db.all(`SELECT * FROM materials WHERE case_id=? AND excluded=0 AND status='ok'`, caseId);
    // 対象ごとに関連する資料だけを読む（AIが見つけた資料はその対象のURLのみ）
    const urls = new Set(found.urls.map(u => u.url));
    const mine = materials.filter(m => m.source === 'user' || urls.has(m.url) || this.mentions(m, s.name));
    let added = 0;
    for (const m of mine.filter(x => x.source === 'user')) this.app.reads.log(caseId, m.kind === 'url' ? 'web' : 'files', m.title ?? m.url ?? '資料');
    if (mine.length) {
      try { added = await this.app.research.extract(caseId, s, aspects, mine, ctx); }
      catch (e) { if (e instanceof Aborted) throw e; notes.push(`${s.name}：読み取りに失敗しました（${(e as Error).message}）`); }
    }
    for (const a of aspects) { const c = this.app.research.ensureCell(caseId, s.id, a.id); this.app.research.recompute(c.id); }
    if (!added && !mine.length) {
      this.db.run(`UPDATE subjects SET status='unreadable', note=? WHERE id=?`, unread.length ? `読めませんでした：${unread[0]}` : '読める資料が見つかりませんでした', s.id);
      if (unread.length) notes.push(`${s.name}：${unread.length}件の資料を読めませんでした。他の資料の結果は使えます`);
    } else this.db.run(`UPDATE subjects SET status='done', note=? WHERE id=?`, unread.length ? `${unread.length}件は読めませんでした` : null, s.id);
  }
  private mentions(m: Row, name: string) { return m.source === 'ai' ? false : String(m.text ?? '').includes(name); }

  /** 文書を更新する。結論・推奨は計画の役割が決め、根拠のセルへのつながりを持たせる */
  async compose(caseId: string, ctx: any, notes: string[]) {
    const goal = this.cases.goal(caseId);
    const wantsDoc = goal.conditions.some(c => c.kind === 'deliverable' || c.kind === 'decide' || c.kind === 'compare');
    if (!wantsDoc) return;
    const subs = this.db.all('SELECT * FROM subjects WHERE case_id=? AND excluded=0 ORDER BY ord', caseId);
    const asp = this.db.all('SELECT * FROM aspects WHERE case_id=? AND excluded=0 ORDER BY ord', caseId);
    const table = subs.map(s => ({ subject: s.name, cells: asp.map(a => { const c = this.db.get('SELECT value,mark FROM cells WHERE subject_id=? AND aspect_id=?', s.id, a.id); return { aspect: a.name, value: c?.value ?? '', mark: c?.mark ?? 'unconfirmed' }; }) }));
    const needDecide = goal.conditions.some(c => c.kind === 'decide');
    let out: { blocks?: any[]; recommendation?: { subject?: string; reason?: string } };
    try {
      out = await this.app.llm.callJson('write', {
        task: 'compose', prompt:
          `${this.app.memory.forPrompt(caseId, '執筆')}${this.app.templates.exemplarPrompt(caseId)}目標：${goal.purpose}\n下の調査結果の表だけを根拠に、文書を書いてください。表にない事実は書かない。mark が unconfirmed の値は断定しない。\n` +
          `各段落の basis に、根拠にした表のセルを {"s":"対象名","a":"観点名"} で列挙する。key は段落ごとの安定した識別子（summary, rec, s:対象名 など）。\n` +
          (needDecide ? `1つを推す場合は recommendation に subject と reason を入れる。根拠が足りなければ推さずに null。\n` : '') +
          `調査結果：${JSON.stringify(table)}\n形式：{"blocks":[{"key":"summary","kind":"h|p|li","text":"…","basis":[{"s":"","a":""}]}],"recommendation":{"subject":"","reason":""}}`,
      }, ctx);
    } catch (e) {
      if (e instanceof Aborted) throw e;
      notes.push(e instanceof NotConnected ? e.message : `文書をまとめられませんでした：${(e as Error).message}`);
      return;
    }
    const doc = this.app.artifacts.ensure(caseId, 'doc', goal.purpose || '文書');
    const blocks = (out.blocks ?? []).filter(b => b?.text && b?.key).map(b => ({ key: String(b.key), kind: (['h', 'p', 'li'].includes(b.kind) ? b.kind : 'p') as 'h' | 'p' | 'li', text: String(b.text), basis: Array.isArray(b.basis) ? b.basis.filter((x: any) => x?.s && x?.a) : [] }));
    const r = this.app.artifacts.applyAi(doc.id, blocks, '調査結果から更新', { removeMissing: true });
    if (r.held) notes.push(`本人が直した${r.held}箇所は、AIの案を保留にして残しています`);
    if (out.recommendation?.subject) {
      const sub = subs.find(s => s.name === out.recommendation!.subject);
      if (sub) this.cases.updateGoalSilently(caseId, { ...goal, decision: { subjectId: sub.id, reason: out.recommendation.reason ?? '' } });
    } else if (needDecide) {
      this.cases.updateGoalSilently(caseId, { ...goal, decision: null });
    }
  }

  /** 追跡の採用などのあとに、文書だけを作り直す。本人の直しは守られる */
  async recompose(caseId: string) {
    const notes: string[] = [];
    await this.compose(caseId, { caseId, tried: notes }, notes);
    this.app.artifacts.snapshotTable(caseId, 'ai', '文書を更新');
  }

  // ───────── 終えて報告する（G-3, G-7, C-2） ─────────
  conclude(caseId: string, byUser: boolean, notes: string[] = []) {
    const c = this.cases.row(caseId);
    if (c.state === 'stopped' && !byUser) return; // 止められたものは進めない
    const ev = this.cases.evaluate(caseId);
    const goal = this.cases.goal(caseId);
    const openQ = this.cases.events(caseId).some(e => e.type === 'question' && !e.body.answered);
    const outcome = ev.outcome;
    // 節目（G-8）の報告
    this.app.milestones.afterRun(caseId, ev, notes);
    const card = this.completionCard(caseId, ev, notes, outcome);
    this.cases.event(caseId, outcome === 'complete' ? 'complete' : 'report', card);
    if (outcome === 'complete' || outcome === 'partial' || outcome === 'failed') {
      this.cases.setState(caseId, outcome);
      if (!openQ && outcome === 'partial' && this.app.longrun.waitingOnUser(caseId)) {
        this.cases.setState(caseId, 'your_turn', '次の節目は、あなたの作業の報告を待っています');
        void this.app.notifier.push({ caseId, kind: 'your_turn', title: c.title, body: '次の節目は、あなたの作業の報告を待っています' });
      }
      if (openQ) { this.cases.setState(caseId, 'your_turn', '確かめたいことがあります'); void this.app.notifier.push({ caseId, kind: 'your_turn', title: c.title, body: '確かめたいことがあります' }); }
    }
    void goal;
    this.app.milestones.syncWake(caseId);
  }
  completionCard(caseId: string, ev = this.cases.evaluate(caseId), notes: string[] = [], outcome = ev.outcome) {
    const goal = this.cases.goal(caseId);
    const label = outcome === 'complete' ? '完成' : outcome === 'failed' ? 'できなかった' : '一部完成';
    const un = ev.items.filter(i => i.status !== 'done');
    const lead = outcome === 'complete' ? `条件${ev.doneCount}つがすべて済みました`
      : outcome === 'failed' ? '成果が出ませんでした。残った材料は成果物に残っています'
        : `一部完成です。${un.map(i => `条件${CIRCLED[goal.conditions.findIndex(c => c.id === i.id)] ?? ''}${i.detail ? `（${i.detail}）` : ''}`).join('、')}が残っています`;
    return {
      label, outcome, lead,
      promise: goal.purpose,
      items: ev.items.map((i, n) => ({ ...i, mark: CIRCLED[n] ?? String(n + 1), statusLabel: i.status === 'done' ? '済' : i.status === 'todo' ? '未' : '確認できず' })),
      certainty: ev.certainty,
      certaintyLine: `確認済${ev.certainty.ok + ev.certainty.user} 未確認${ev.certainty.unconfirmed + ev.certainty.detached} 推測${ev.certainty.inferred} 食い違い${ev.certainty.conflict}`,
      assumptions: goal.assumptions.concat(goal.conditions.filter(c => c.assumed).map(c => `条件「${c.text}」`)),
      midway: this.cases.changedMidway(caseId),
      tried: notes, next: outcome === 'complete' ? ['次の一手を決める', '型にする', '追跡する', 'しまう'] : ['残りを続ける', 'このまま使う'],
    };
  }

  private fail(caseId: string, runId: string, e: any) {
    this.db.run(`UPDATE runs SET state='error', updated=? WHERE id=?`, now(), runId);
    if (e instanceof Aborted) return; // 止められた：stop() が状態を変えている
    const c = this.cases.row(caseId);
    if (c.state === 'stopped') return;
    const msg = e instanceof NotConnected ? e.message : (e?.message ?? String(e));
    // 使える結果は残し、止めて理由を示す。偽の完了は出さない
    this.cases.event(caseId, 'failure', { text: `作業を続けられませんでした：${msg}`, ...this.resumeInfo(caseId), options: ['つづきから再開', '条件を変えて再開', 'ここまでで終える'] });
    try { this.cases.setState(caseId, 'stopped', `止まりました：${msg}`); this.db.run('UPDATE cases SET resume=? WHERE id=?', JSON.stringify(this.resumeInfo(caseId)), caseId); } catch { /* 状態がすでに変わっている */ }
  }

  // ───────── 途中の指示（G-5, C-3） ─────────
  async instruct(caseId: string, text: string, opts: { fromProposal?: boolean; mode?: 'in_goal' | 'once' | 'add' } = {}) {
    const c = this.cases.row(caseId);
    this.cases.event(caseId, 'user', { text });
    const goal = this.cases.goal(caseId);
    const subs = this.db.all('SELECT * FROM subjects WHERE case_id=? ORDER BY ord', caseId);
    const asp = this.db.all('SELECT * FROM aspects WHERE case_id=? ORDER BY ord', caseId);
    const ch = await this.app.llm.callJson<any>('plan', {
      task: 'instruct', prompt:
        `${this.app.memory.forPrompt(caseId, '指示')}進行中の案件に、本人が指示を出しました。目標札を踏まえて解釈してください。\n目的：${goal.purpose}\n条件：${JSON.stringify(goal.conditions.map(x => x.text))}\nやらないこと：${JSON.stringify(goal.donts)}\n` +
        `対象：${JSON.stringify(subs.map(s => ({ name: s.name, excluded: !!s.excluded })))}\n観点：${JSON.stringify(asp.map(a => ({ name: a.name, excluded: !!a.excluded })))}\n指示：${text}\n` +
        `fit は、指示が今の目標に収まるなら true、目標の外の話題なら false。remember は本人が伝えた好み・条件があれば（scope は always か case）。\n` +
        `形式：{"fit":true,"add_subjects":[],"remove_subjects":[],"add_aspects":[],"remove_aspects":[],"add_conditions":[{"text":"","kind":"free"}],"scope":{"allow":[],"deny":[],"recency":""},"remember":[{"text":"","scope":"case"}],"redo":[]}`,
    }, { caseId });
    // G-5：目標と食い違うときは一度だけ尋ねる
    if (ch.fit === false && !opts.fromProposal && !opts.mode) {
      const qid = id('q_');
      this.cases.event(caseId, 'question', { qid, q: 'これは今の目標にありません。目標に加えますか、今回だけ調べますか', why: 'misfit', options: ['目標に加える', '今回だけ'], pending: { text }, answered: false });
      return { kind: 'asked', qid };
    }
    if (ch.fit === false && opts.mode === 'once') {
      this.cases.event(caseId, 'detour', { id: id('d_'), title: text, why: '今回だけの調べものとして置きました', effect: '目的', kind: 'detour' });
      return { kind: 'once' };
    }
    const ripple = this.applyChange(caseId, ch, text);
    for (const r of ch.remember ?? []) if (r?.text) {
      try {
        const m = this.app.memory.add(r.scope === 'always' ? 'always' : 'case', caseId, String(r.text), 'user');
        this.cases.event(caseId, 'memory', { memory: this.app.memory.view(m), text: `「${r.text}」を覚えました` });
      } catch { /* 消された項目などは覚えない */ }
    }
    if (ripple.changed && c.state !== 'running') {
      this.cases.setState(caseId, 'running', '条件が更新されました');
    }
    if (ripple.changed || c.state === 'stopped') this.start(caseId);
    return { kind: 'applied', ripple };
  }

  /** 条件変更の波及：やり直す／そのまま使える／畳んで残す。確認は求めず、取り消しを置く */
  applyChange(caseId: string, ch: any, text: string) {
    const before = this.cases.goal(caseId);
    const goal: Goal = structuredClone(before);
    const snap = this.app.artifacts.tableSnapshot(caseId);
    let redo = 0, fold = 0;
    const parts: string[] = [];
    this.db.tx(() => {
      for (const name of ch.remove_subjects ?? []) {
        const s = this.db.get('SELECT * FROM subjects WHERE case_id=? AND name=? AND excluded=0', caseId, name);
        if (s) { this.db.run('UPDATE subjects SET excluded=1 WHERE id=?', s.id); fold++; parts.push(`「${name}」を除外`); }
      }
      for (const name of ch.add_subjects ?? []) {
        const ex = this.db.get('SELECT * FROM subjects WHERE case_id=? AND name=?', caseId, name);
        if (ex) { if (ex.excluded) { this.db.run(`UPDATE subjects SET excluded=0, status='pending' WHERE id=?`, ex.id); redo++; } continue; }
        const ord = (this.db.get('SELECT COALESCE(MAX(ord),-1)+1 AS n FROM subjects WHERE case_id=?', caseId)!.n);
        this.db.run('INSERT INTO subjects(id,case_id,name,status,ord) VALUES(?,?,?,?,?)', id('s_'), caseId, name, 'pending', ord);
        redo++; parts.push(`「${name}」を追加`);
      }
      for (const name of ch.remove_aspects ?? []) {
        const a = this.db.get('SELECT * FROM aspects WHERE case_id=? AND name=? AND excluded=0', caseId, name);
        if (a) { this.db.run('UPDATE aspects SET excluded=1 WHERE id=?', a.id); fold++; parts.push(`観点「${name}」を除外`); }
      }
      for (const name of ch.add_aspects ?? []) {
        const ex = this.db.get('SELECT * FROM aspects WHERE case_id=? AND name=?', caseId, name);
        if (ex) { if (ex.excluded) { this.db.run('UPDATE aspects SET excluded=0 WHERE id=?', ex.id); redo += this.markAllSubjectsPending(caseId); } continue; }
        const ord = this.db.get('SELECT COALESCE(MAX(ord),-1)+1 AS n FROM aspects WHERE case_id=?', caseId)!.n;
        this.db.run('INSERT INTO aspects(id,case_id,name,ord) VALUES(?,?,?,?)', id('x_'), caseId, name, ord);
        redo += this.markAllSubjectsPending(caseId); parts.push(`観点「${name}」を追加`);
      }
    });
    const sc = ch.scope ?? {};
    const scopeChanged = (sc.allow?.length || sc.deny?.length || sc.recency);
    if (scopeChanged) { goal.scope = { allow: sc.allow?.length ? sc.allow : goal.scope.allow, deny: sc.deny?.length ? sc.deny : goal.scope.deny, recency: sc.recency || goal.scope.recency }; parts.push('調べる範囲を変更'); redo += this.markAllSubjectsPending(caseId); }
    for (const nc of ch.add_conditions ?? []) if (nc?.text) {
      goal.conditions.push({ id: `c${goal.conditions.length + 1}_${Math.random().toString(36).slice(2, 5)}`, text: String(nc.text), kind: ['compare', 'decide', 'deliverable', 'free'].includes(nc.kind) ? nc.kind : 'free', assumed: false });
      parts.push(`条件「${nc.text}」を追加`);
    }
    for (const name of ch.redo ?? []) {
      const s = this.db.get('SELECT * FROM subjects WHERE case_id=? AND name=? AND excluded=0', caseId, name);
      if (s) { this.db.run(`UPDATE subjects SET status='pending' WHERE id=?`, s.id); redo++; }
    }
    const changed = parts.length > 0 || redo > 0 || fold > 0;
    const keep = this.db.get(`SELECT COUNT(*) AS n FROM subjects WHERE case_id=? AND excluded=0 AND status='done'`, caseId)!.n as number;
    let historyId: string | null = null;
    if (changed) {
      const summary = parts.join('、') || text.slice(0, 40);
      this.cases.updateGoal(caseId, goal, 'user_via_instruction', summary);
      historyId = this.db.get('SELECT id FROM goal_history WHERE case_id=? ORDER BY at DESC, rowid DESC LIMIT 1', caseId)!.id;
      const undoId = id('undo_');
      this.db.run('INSERT INTO meta(k,v) VALUES(?,?)', undoId, JSON.stringify({ caseId, historyId, snap }));
      this.cases.event(caseId, 'ripple', { text: `条件を更新しました。${keep}件はそのまま使い、${redo}件を調べ直します${fold ? `。${fold}件は畳んで残します` : ''}`, redo, keep, fold, undoId, summary });
      this.app.artifacts.snapshotTable(caseId, 'user', summary);
    }
    return { changed, redo, keep, fold };
  }
  private markAllSubjectsPending(caseId: string): number {
    return this.db.run(`UPDATE subjects SET status='pending' WHERE case_id=? AND excluded=0 AND status='done'`, caseId).changes as number;
  }
  undoRipple(undoId: string) {
    const m = this.db.get('SELECT v FROM meta WHERE k=?', undoId);
    if (!m) throw new HttpError(404, '取り消せる変更が見つかりません');
    const { caseId, historyId, snap } = parse<any>(m.v, {});
    this.cases.undoGoal(caseId, historyId);
    this.db.tx(() => {
      for (const s of snap.subjects) this.db.run('UPDATE subjects SET excluded=?, status=? WHERE id=?', s.excluded, s.status, s.id);
      for (const s of this.db.all('SELECT id FROM subjects WHERE case_id=?', caseId)) if (!snap.subjects.find((x: any) => x.id === s.id)) this.db.run('DELETE FROM subjects WHERE id=?', s.id);
      for (const a of snap.aspects) this.db.run('UPDATE aspects SET excluded=? WHERE id=?', a.excluded, a.id);
      for (const a of this.db.all('SELECT id FROM aspects WHERE case_id=?', caseId)) if (!snap.aspects.find((x: any) => x.id === a.id)) this.db.run('DELETE FROM aspects WHERE id=?', a.id);
    });
    this.db.run('DELETE FROM meta WHERE k=?', undoId);
    this.cases.event(caseId, 'notice', { text: '条件の更新を取り消しました' });
    return caseId;
  }

  /** 質問への答え（G-2, G-5） */
  async answer(caseId: string, qid: string, choice: string) {
    const ev = this.db.all('SELECT * FROM events WHERE case_id=? AND type=?', caseId, 'question').find(e => parse<any>(e.body, {}).qid === qid);
    if (!ev) throw new HttpError(404, '質問が見つかりません');
    const body = parse<any>(ev.body, {});
    this.db.run('UPDATE events SET body=? WHERE id=?', JSON.stringify({ ...body, answered: true, answer: choice }), ev.id);
    if (body.why === 'misfit') {
      if (choice === '目標に加える') await this.instruct(caseId, body.pending.text, { mode: 'add' });
      else await this.instruct(caseId, body.pending.text, { mode: 'once' });
    } else {
      const c = this.cases.row(caseId);
      this.cases.event(caseId, 'notice', { text: `「${choice}」で進めます` });
      if (choice !== body.assumed) {
        await this.instruct(caseId, `${body.q} → ${choice}`, { mode: 'in_goal' });
      } else if (c.state === 'your_turn') { this.cases.setState(caseId, 'partial'); this.conclude(caseId, true); }
    }
  }

  // ───────── 指して頼む（D-2） ─────────
  async point(artifactId: string, req: { action: 'shorten' | 'rephrase' | 'evidence' | 'recheck' | 'free'; blockIds?: string[]; cellIds?: string[]; aspectId?: string; text?: string; preview?: boolean }) {
    const art = this.app.artifacts.get(artifactId);
    const caseId = art.case_id;
    const actions = ['shorten', 'rephrase', 'evidence', 'recheck', 'free'];
    if (!actions.includes(req.action)) throw new HttpError(400, '操作が正しくありません');
    if (req.action === 'free' && !req.text?.trim()) throw new HttpError(400, '頼みたいことを入れてください');
    let cellIds = req.cellIds ?? [];
    if (req.aspectId) cellIds = this.db.all('SELECT c.id FROM cells c JOIN subjects s ON s.id=c.subject_id WHERE c.case_id=? AND c.aspect_id=? AND s.excluded=0', caseId, req.aspectId).map(c => c.id);
    const blocks = art.kind === 'doc' ? this.app.artifacts.docBlocks(art).filter(b => (req.blockIds ?? []).includes(b.id)) : [];
    // 「ここだけ調べ直す」「根拠を足す」は、文書の段落なら根拠にしたセルが対象
    if (art.kind === 'doc' && ['evidence', 'recheck'].includes(req.action)) {
      for (const b of blocks) for (const x of b.basis ?? []) {
        const c = this.db.get('SELECT c.id FROM cells c JOIN subjects s ON s.id=c.subject_id JOIN aspects a ON a.id=c.aspect_id WHERE c.case_id=? AND s.name=? AND a.name=?', caseId, x.s, x.a);
        if (c && !cellIds.includes(c.id)) cellIds.push(c.id);
      }
    }
    const cellRows = cellIds.map(cid => this.db.get('SELECT c.*, s.name AS sname, a.name AS aname FROM cells c JOIN subjects s ON s.id=c.subject_id JOIN aspects a ON a.id=c.aspect_id WHERE c.id=?', cid)).filter(Boolean) as Row[];
    const affected = [
      ...blocks.filter(() => ['shorten', 'rephrase', 'free'].includes(req.action)).map(b => ({ kind: 'block', id: b.id, label: b.text.slice(0, 40), userEdited: !!b.edited })),
      ...(['evidence', 'recheck'].includes(req.action) || art.kind === 'table' ? cellRows.map(c => ({ kind: 'cell', id: c.id, label: `${c.sname}｜${c.aname}`, userEdited: !!c.user_set })) : []),
    ];
    if (req.preview) return { action: req.action, affected, note: affected.some(a => a.userEdited) ? '本人が直した箇所も、頼まれた範囲では変わります' : null };
    if (!affected.length) throw new HttpError(400, '範囲を選んでください');

    if (blocks.length && ['shorten', 'rephrase', 'free'].includes(req.action)) {
      const label = { shorten: '短く', rephrase: '言い換え', free: req.text ?? '' } as Record<string, string>;
      const cur = this.app.artifacts.docBlocks(art);
      for (const b of blocks) {
        const out = await this.app.llm.callJson<{ text?: string }>('write', {
          task: `point_${req.action}`, prompt: `${this.app.memory.forPrompt(caseId, '執筆')}次の段落を「${label[req.action]}」の指示で直してください。事実や数値を足さない。\n段落：${b.text}\n形式：{"text":"…"}`,
        }, { caseId });
        const t = cur.find(x => x.id === b.id)!;
        if (out.text) { t.text = out.text; t.by = 'ai'; t.edited = false; }
      }
      this.app.artifacts.saveVersion(art.id, { blocks: cur }, 'ai', '指して頼む');
      return { ok: true, changed: affected.length };
    }
    if (cellRows.length && ['evidence', 'recheck'].includes(req.action)) {
      const bySubject = new Map<string, Row[]>();
      for (const c of cellRows) bySubject.set(c.subject_id, [...(bySubject.get(c.subject_id) ?? []), c]);
      const notes: string[] = [];
      for (const [sid, cs] of bySubject) {
        const subj = this.db.get('SELECT * FROM subjects WHERE id=?', sid)!;
        const asp = cs.map(c => this.db.get('SELECT * FROM aspects WHERE id=?', c.aspect_id)!);
        for (const c of cs) this.db.run('UPDATE cells SET user_set=0, chosen=NULL WHERE id=?', c.id);
        const ctx = { caseId, tried: notes };
        let urls: { url: string; title?: string }[] = [];
        if (this.app.reads.can(caseId, 'web')) urls = (await this.app.research.findSources(caseId, subj, asp, ctx)).urls;
        for (const u of urls) { this.app.reads.log(caseId, 'web', u.url); await this.app.research.ingestUrl(caseId, u.url, 'ai', u.title); }
        const mats = this.db.all(`SELECT * FROM materials WHERE case_id=? AND excluded=0 AND status='ok' AND (source='user' OR url IN (${urls.map(() => '?').join(',') || "''"}))`, caseId, ...urls.map(u => u.url));
        // 調べ直す観点の古い根拠は外し、新しく取り直す
        for (const a of asp) this.db.run('DELETE FROM evidences WHERE case_id=? AND subject_id=? AND aspect_id=?', caseId, sid, a.id);
        await this.app.research.extract(caseId, subj, asp, mats, ctx);
        for (const c of cs) this.app.research.recompute(c.id);
      }
      this.app.artifacts.snapshotTable(caseId, 'ai', '指して頼む：調べ直し');
      await this.recompose(caseId);
      return { ok: true, changed: cellRows.length };
    }
    if (req.action === 'free') {
      const r = await this.instruct(caseId, `${affected.map(a => a.label).join('、')}について：${req.text}`, { mode: 'in_goal' });
      return { ok: true, ...r };
    }
    throw new HttpError(400, 'この範囲にはその操作を使えません');
  }
}
