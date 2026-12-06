import type { App } from './app.js';
import type { Row } from './db.js';
import { id, norm, now, parse, sha256 } from './util.js';
import { Aborted, NotConnected } from './llm.js';

const INTERVAL_MS = Number(process.env.TSUZUKI_TRACK_MS ?? 24 * 3600 * 1000);

/** 完成後の追跡（P-5）、下ごしらえ（P-4）、別案件とのつながり（⑤） */
export class Tracker {
  constructor(private app: App) {}
  private get db() { return this.app.db; }
  private get cases() { return this.app.cases; }

  setTracking(caseId: string, on: boolean) {
    const c = this.cases.row(caseId);
    if (on && !['complete', 'partial'].includes(c.state)) throw new Error('追跡できるのは完成・一部完成の案件だけです');
    this.db.run('UPDATE cases SET tracking=? WHERE id=?', JSON.stringify(on ? { on: true, since: now(), lastCheck: null } : { on: false }), caseId);
    if (on) this.baseline(caseId);
    this.cases.event(caseId, 'notice', { text: on ? '追跡を始めました。結論に響く変化だけをお知らせします' : '追跡をやめました' });
  }
  /** 追跡の起点となる本文の指紋を残す */
  private baseline(caseId: string) {
    for (const m of this.db.all(`SELECT * FROM materials WHERE case_id=? AND kind='url' AND status='ok'`, caseId)) this.db.setMeta(`hash:${m.id}`, sha256(norm(m.text ?? '')));
  }
  async tick(at: number) {
    for (const c of this.db.all(`SELECT * FROM cases WHERE tracking IS NOT NULL AND state IN ('complete','partial','sleeping')`)) {
      const t = parse<any>(c.tracking, {});
      if (!t.on || (t.lastCheck && at - t.lastCheck < INTERVAL_MS)) continue;
      await this.check(c.id).catch(() => { /* 次の機会に再試行 */ });
    }
  }

  /** 追跡の1回分。変化を調べ、結論に響くものだけを④として出す */
  async check(caseId: string): Promise<{ changed: number; impact: boolean }> {
    const c = this.cases.row(caseId);
    const t = parse<any>(c.tracking, {});
    this.db.run('UPDATE cases SET tracking=? WHERE id=?', JSON.stringify({ ...t, on: true, lastCheck: now() }), caseId);
    if (!this.app.reads.can(caseId, 'web', { background: true, tracking: true })) {
      this.cases.event(caseId, 'notice', { text: 'Webの閲覧が許可されていないため、追跡できませんでした' });
      return { changed: 0, impact: false };
    }
    const mats = this.db.all(`SELECT * FROM materials WHERE case_id=? AND kind='url' AND excluded=0 AND status='ok'`, caseId);
    const aspects = this.db.all('SELECT * FROM aspects WHERE case_id=? AND excluded=0', caseId);
    const patches: any[] = [], updates: { materialId: string; text: string }[] = [];
    let pageChanges = 0;
    for (const m of mats) {
      const page = await this.app.fetcher(m.url);
      this.app.reads.log(caseId, 'web', m.url);
      if (!page.ok) continue;
      const h = sha256(norm(page.text));
      const old = this.db.meta(`hash:${m.id}`);
      if (!old) { this.db.setMeta(`hash:${m.id}`, h); continue; }
      if (old === h) continue;
      pageChanges++;
      updates.push({ materialId: m.id, text: page.text });
      const subjectIds = [...new Set(this.db.all('SELECT subject_id FROM evidences WHERE material_id=?', m.id).map(e => e.subject_id))];
      for (const sid of subjectIds) {
        const subj = this.db.get('SELECT * FROM subjects WHERE id=? AND excluded=0', sid);
        if (!subj) continue;
        let cands;
        try { cands = await this.app.research.candidates(subj, aspects, m, { caseId }, page.text); } catch (e) { if (e instanceof NotConnected || e instanceof Aborted) return { changed: 0, impact: false }; continue; }
        for (const cd of cands) {
          if (!cd.verified) continue;
          const cell = this.app.research.ensureCell(caseId, sid, cd.aspect.id);
          if (cell.value && norm(cell.value) !== norm(cd.value)) patches.push({ cellId: cell.id, subject: subj.name, aspect: cd.aspect.name, old: cell.value, value: cd.value, quote: cd.quote, materialId: m.id, claimed: cd.claimed });
        }
      }
    }
    if (!pageChanges) return { changed: 0, impact: false };
    if (!patches.length) {
      for (const u of updates) { this.db.run('UPDATE materials SET text=?, fetched_at=? WHERE id=?', u.text, now(), u.materialId); this.db.setMeta(`hash:${u.materialId}`, sha256(norm(u.text))); }
      this.cases.event(caseId, 'change_note', { text: '資料のページが更新されましたが、比較表の値は変わりません', items: [] });
      return { changed: 0, impact: false };
    }
    // 結論に響くか
    const goal = this.cases.goal(caseId);
    const sub = goal.decision ? this.db.get('SELECT name FROM subjects WHERE id=?', goal.decision.subjectId)?.name : null;
    let verdict: { impacts?: boolean; reason?: string; title?: string } = { impacts: false };
    try {
      verdict = await this.app.llm.callJson('verify', {
        task: 'impact', prompt:
          `追跡中の資料に変化がありました。結論に響くかを判定してください。結論に響かない細かな変化は false にします。\n目的：${goal.purpose}\n現在の結論：${sub ?? 'なし'}（${goal.decision?.reason ?? ''}）\n変わった値：${JSON.stringify(patches.map(p => ({ subject: p.subject, aspect: p.aspect, old: p.old, new: p.value })))}\n` +
          `形式：{"impacts":true,"title":"提案の題（例：候補Bの料金が変わり、順位が入れ替わります）","reason":"なぜ今か"}`,
      }, { caseId });
    } catch { verdict = { impacts: false }; }
    for (const u of updates) this.db.setMeta(`pending:${u.materialId}`, sha256(norm(u.text)));
    if (!verdict.impacts) {
      // 結論に響かない変化は通知せず、「前回からの変化」に畳んで置く
      for (const u of updates) { this.db.run('UPDATE materials SET text=?, fetched_at=? WHERE id=?', u.text, now(), u.materialId); this.db.setMeta(`hash:${u.materialId}`, sha256(norm(u.text))); }
      this.applyPatchesSilently(caseId, patches);
      this.cases.event(caseId, 'change_note', { text: `${patches.length}件の値が変わりましたが、結論には響きません`, items: patches.map(p => `${p.subject}｜${p.aspect}：${p.old} → ${p.value}`) });
      return { changed: patches.length, impact: false };
    }
    // 結論に響く：下ごしらえ（仮更新）をつくり、採用されるまで正式な版にしない
    const tbl = this.app.artifacts.ensure(caseId, 'table', '比較表');
    const draft = { type: 'table', patches, updates, reason: verdict.reason ?? '', createdAt: now() };
    const dg = this.app.delegation.effective(caseId);
    const prepare = dg.proactive.change.prepare;
    if (prepare) this.db.run('UPDATE artifacts SET draft=? WHERE id=?', JSON.stringify(draft), tbl.id);
    const title = verdict.title ?? `${patches[0].subject}の${patches[0].aspect}が変わりました`;
    await this.app.proactive.register(caseId, [{
      kind: 'change', title, why: verdict.reason ?? '追跡中の資料が更新されました', effect: goal.conditions[0] ? goal.conditions[0].id : 'purpose', condId: goal.conditions.find(x => x.kind === 'decide')?.id ?? goal.conditions[0]?.id ?? 'purpose',
      payload: { prepared: prepare ? { type: 'table_draft', artifactId: tbl.id } : null, preparedNote: prepare ? '比較表を仮更新してあります' : null, patches, updates, instruction: prepare ? null : '資料の変化を反映して調べ直す' },
    }]);
    return { changed: patches.length, impact: true };
  }
  private applyPatchesSilently(caseId: string, patches: any[]) {
    for (const p of patches) this.applyPatch(caseId, p);
    this.app.artifacts.snapshotTable(caseId, 'ai', '追跡で更新（結論に影響なし）');
  }
  private applyPatch(caseId: string, p: any) {
    const cell = this.db.get('SELECT * FROM cells WHERE id=?', p.cellId);
    if (!cell) return;
    this.db.run('DELETE FROM evidences WHERE material_id=? AND subject_id=? AND aspect_id=?', p.materialId, cell.subject_id, cell.aspect_id);
    this.db.run('INSERT INTO evidences(id,case_id,subject_id,aspect_id,material_id,quote,value,confirmed_at,verified,claimed) VALUES(?,?,?,?,?,?,?,?,1,?)', id('e_'), caseId, cell.subject_id, cell.aspect_id, p.materialId, p.quote, p.value, now(), p.claimed ?? 'quoted');
    this.db.run('UPDATE cells SET chosen=NULL WHERE id=?', cell.id);
    this.app.research.recompute(cell.id);
  }

  /** 仮更新の採用。ここで初めて正式な版になる */
  async adoptPrepared(caseId: string, prepared: any) {
    if (prepared.type !== 'table_draft') return { applied: 0 };
    const art = this.app.artifacts.get(prepared.artifactId);
    const draft = parse<any>(art.draft, null);
    if (!draft) return { applied: 0 };
    for (const u of draft.updates) { this.db.run('UPDATE materials SET text=?, fetched_at=? WHERE id=?', u.text, now(), u.materialId); this.db.setMeta(`hash:${u.materialId}`, sha256(norm(u.text))); }
    for (const p of draft.patches) this.applyPatch(caseId, p);
    this.db.run('UPDATE artifacts SET draft=NULL WHERE id=?', art.id);
    this.app.artifacts.snapshotTable(caseId, 'user', '仮更新を採用');
    await this.app.runner.recompose(caseId);
    return { applied: draft.patches.length };
  }
  /** 不採用なら、準備は消える */
  discardPrepared(p: Row) {
    const payload = parse<any>(p.payload, {});
    if (payload.prepared?.artifactId) this.db.run('UPDATE artifacts SET draft=NULL WHERE id=?', payload.prepared.artifactId);
    for (const u of payload.updates ?? []) this.db.run(`DELETE FROM meta WHERE k=?`, `pending:${u.materialId}`);
  }

  // ── ⑤ 別の案件とのつながり ──
  async findLinks(caseId: string) {
    const mine = this.db.all('SELECT name FROM subjects WHERE case_id=? AND excluded=0', caseId).map(s => norm(s.name));
    const myUrls = new Set(this.db.all(`SELECT url FROM materials WHERE case_id=? AND url IS NOT NULL`, caseId).map(m => m.url));
    for (const o of this.db.all(`SELECT * FROM cases WHERE id != ? AND state IN ('complete','partial','shelved','sleeping')`, caseId)) {
      const theirs = this.db.all('SELECT name FROM subjects WHERE case_id=? AND excluded=0', o.id).map(s => s.name);
      const shared = theirs.filter(n => mine.includes(norm(n)));
      const usable = this.db.all(`SELECT id,url,title FROM materials WHERE case_id=? AND excluded=0 AND status='ok' AND url IS NOT NULL`, o.id).filter(m => !myUrls.has(m.url));
      if (!shared.length || !usable.length) continue;
      await this.app.proactive.register(caseId, [{
        kind: 'link', title: `「${o.title}」の案件の資料${usable.length}件が使えます`, why: `「${shared[0]}」が同じ対象です`, effect: 'purpose', condId: 'purpose',
        payload: { fromCase: o.id, materialIds: usable.map(m => m.id), shared },
      }]);
    }
  }
  async adoptLink(caseId: string, payload: any) {
    let n = 0;
    for (const mid of payload.materialIds ?? []) {
      const m = this.db.get('SELECT * FROM materials WHERE id=?', mid);
      if (!m) continue;
      this.db.run('INSERT INTO materials(id,case_id,kind,title,url,text,source,excluded,status,fetched_at) VALUES(?,?,?,?,?,?,?,0,?,?)', id('m_'), caseId, m.kind, m.title, m.url, m.text, 'ai', 'ok', m.fetched_at);
      n++;
    }
    for (const s of this.db.all(`SELECT * FROM subjects WHERE case_id=? AND excluded=0`, caseId)) if ((payload.shared ?? []).some((x: string) => norm(x) === norm(s.name))) this.db.run(`UPDATE subjects SET status='pending' WHERE id=?`, s.id);
    this.app.cases.event(caseId, 'notice', { text: `別の案件の資料${n}件を取り込みました` });
    if (this.cases.row(caseId).state !== 'running') { this.cases.setState(caseId, 'running'); }
    this.app.runner.start(caseId);
    return { imported: n };
  }
}
