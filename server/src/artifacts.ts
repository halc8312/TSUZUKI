import type { App } from './app.js';
import type { Row } from './db.js';
import { HttpError, id, now, parse } from './util.js';
import { worst, type Mark } from './research.js';

export interface Block { id: string; key?: string; kind: 'h' | 'p' | 'li'; text: string; by: 'ai' | 'user'; edited?: boolean; basis?: { s: string; a: string }[] }

export class Artifacts {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  list(caseId: string) {
    return this.db.all('SELECT * FROM artifacts WHERE case_id=? ORDER BY created', caseId).map(a => this.summary(a));
  }
  summary(a: Row) {
    const stale = a.parent_id ? this.staleCount(a) : 0;
    return { id: a.id, caseId: a.case_id, kind: a.kind, title: a.title, parentId: a.parent_id, version: a.current, hasDraft: !!a.draft, staleCount: stale };
  }
  get(artifactId: string): Row {
    const a = this.db.get('SELECT * FROM artifacts WHERE id=?', artifactId);
    if (!a) throw new HttpError(404, '成果物が見つかりません');
    return a;
  }
  ensure(caseId: string, kind: 'doc' | 'table', title: string): Row {
    let a = this.db.get('SELECT * FROM artifacts WHERE case_id=? AND kind=? AND parent_id IS NULL', caseId, kind);
    if (!a) {
      const aid = id('a_');
      this.db.run('INSERT INTO artifacts(id,case_id,kind,title,parent_id,current,created) VALUES(?,?,?,?,?,?,?)', aid, caseId, kind, title, null, 0, now());
      a = this.get(aid);
      if (kind === 'doc') this.saveVersion(aid, { blocks: [] }, 'ai', '作成');
      else this.saveVersion(aid, this.tableSnapshot(caseId), 'ai', '作成');
    }
    return a;
  }

  saveVersion(artifactId: string, content: unknown, by: string, note: string): number {
    const a = this.get(artifactId);
    const n = (a.current ?? 0) + 1;
    this.db.run('INSERT INTO art_versions(id,artifact_id,n,content,at,by,note) VALUES(?,?,?,?,?,?,?)', id('v_'), artifactId, n, JSON.stringify(content), now(), by, note);
    this.db.run('UPDATE artifacts SET current=? WHERE id=?', n, artifactId);
    return n;
  }
  versions(artifactId: string) {
    return this.db.all('SELECT n, at, by, note FROM art_versions WHERE artifact_id=? ORDER BY n DESC', artifactId);
  }
  versionContent(artifactId: string, n: number): any {
    const v = this.db.get('SELECT content FROM art_versions WHERE artifact_id=? AND n=?', artifactId, n);
    if (!v) throw new HttpError(404, '版が見つかりません');
    return parse(v.content, null);
  }

  // ── 比較表 ──
  tableSnapshot(caseId: string) {
    return {
      subjects: this.db.all('SELECT id,name,status,note,excluded,ord FROM subjects WHERE case_id=? ORDER BY ord', caseId),
      aspects: this.db.all('SELECT id,name,excluded,ord FROM aspects WHERE case_id=? ORDER BY ord', caseId),
      cells: this.db.all('SELECT id,subject_id,aspect_id,value,mark,chosen,user_set,stale FROM cells WHERE case_id=?', caseId),
    };
  }
  renderTable(a: Row) {
    const snap = this.tableSnapshot(a.case_id);
    return {
      subjects: snap.subjects.map(s => ({ id: s.id, name: s.name, status: s.status, note: s.note, excluded: !!s.excluded })),
      aspects: snap.aspects.map(x => ({ id: x.id, name: x.name, excluded: !!x.excluded })),
      cells: snap.cells.map(c => this.app.research.renderCell(c)),
    };
  }
  /** 表の変更を版にする（セルや対象の変化があったとき） */
  snapshotTable(caseId: string, by: string, note: string) {
    const a = this.ensure(caseId, 'table', '比較表');
    return this.saveVersion(a.id, this.tableSnapshot(caseId), by, note);
  }
  private restoreTable(caseId: string, snap: any) {
    this.db.tx(() => {
      for (const s of snap.subjects ?? []) this.db.run('UPDATE subjects SET excluded=?, status=?, name=? WHERE id=?', s.excluded, s.status, s.name, s.id);
      for (const x of snap.aspects ?? []) this.db.run('UPDATE aspects SET excluded=?, name=? WHERE id=?', x.excluded, x.name, x.id);
      for (const c of snap.cells ?? []) this.db.run('UPDATE cells SET value=?, mark=?, chosen=?, user_set=?, stale=? WHERE id=?', c.value, c.mark, c.chosen, c.user_set, c.stale, c.id);
    });
    void caseId;
  }

  // ── 文書 ──
  docBlocks(a: Row): Block[] { return parse<any>(this.db.get('SELECT content FROM art_versions WHERE artifact_id=? AND n=?', a.id, a.current)?.content, { blocks: [] }).blocks ?? []; }
  private cellMark(caseId: string, basis: { s: string; a: string }[] | undefined): Mark | null {
    if (!basis?.length) return null;
    const marks: Mark[] = [];
    for (const b of basis) {
      const c = this.db.get(`SELECT c.mark FROM cells c JOIN subjects s ON s.id=c.subject_id JOIN aspects x ON x.id=c.aspect_id WHERE c.case_id=? AND s.name=? AND x.name=?`, caseId, b.s, b.a);
      marks.push((c?.mark as Mark) ?? 'unconfirmed');
    }
    return worst(marks);
  }
  renderDoc(a: Row) {
    return {
      blocks: this.docBlocks(a).map(b => {
        let mark: Mark | null = null;
        if (b.kind !== 'h') mark = b.by === 'user' ? 'user' : (this.cellMark(a.case_id, b.basis) ?? 'inferred');
        return { ...b, mark };
      }),
    };
  }
  render(artifactId: string) {
    const a = this.get(artifactId);
    const body = a.kind === 'table' ? this.renderTable(a) : a.kind === 'doc' ? this.renderDoc(a) : parse(this.db.get('SELECT content FROM art_versions WHERE artifact_id=? AND n=?', a.id, a.current)?.content, {});
    return { ...this.summary(a), body, draft: a.draft ? parse(a.draft, null) : null };
  }

  /** 本人が文言を直す。直した区画にはAIの更新を当てない */
  userEditBlock(artifactId: string, blockId: string, text: string) {
    const a = this.get(artifactId);
    const blocks = this.docBlocks(a);
    const b = blocks.find(x => x.id === blockId);
    if (!b) throw new HttpError(404, '区画が見つかりません');
    const before = b.text;
    b.text = text; b.by = 'user'; b.edited = true;
    this.saveVersion(a.id, { blocks }, 'user', '本人が直した');
    void this.app.memory.noteEdit(a.case_id, 'block', before, text);
  }
  userAddBlock(artifactId: string, afterId: string | null, kind: Block['kind'], text: string): string {
    const a = this.get(artifactId);
    const blocks = this.docBlocks(a);
    const nb: Block = { id: id('b_'), kind, text, by: 'user', edited: true };
    const i = afterId ? blocks.findIndex(x => x.id === afterId) + 1 : 0;
    blocks.splice(Math.max(0, i), 0, nb);
    this.saveVersion(a.id, { blocks }, 'user', '本人が追加');
    return nb.id;
  }
  userDeleteBlock(artifactId: string, blockId: string) {
    const a = this.get(artifactId);
    this.saveVersion(a.id, { blocks: this.docBlocks(a).filter(b => b.id !== blockId) }, 'user', '本人が削除');
  }
  userSetCell(cellId: string, value: string) {
    const c = this.db.get('SELECT * FROM cells WHERE id=?', cellId);
    if (!c) throw new HttpError(404, 'セルが見つかりません');
    this.db.run('UPDATE cells SET value=?, user_set=1, mark=? WHERE id=?', value, 'user', cellId);
    this.snapshotTable(c.case_id, 'user', '本人が直した');
    void this.app.memory.noteEdit(c.case_id, 'cell', c.value, value);
  }
  chooseEvidence(cellId: string, evidenceId: string | null) {
    const c = this.db.get('SELECT * FROM cells WHERE id=?', cellId);
    if (!c) throw new HttpError(404, 'セルが見つかりません');
    this.db.run('UPDATE cells SET chosen=?, user_set=0 WHERE id=?', evidenceId, cellId);
    this.app.research.recompute(cellId);
    this.snapshotTable(c.case_id, 'user', '食い違いの選択');
  }

  /** AIの更新を当てる。本人が直した区画は当てず、保留として残す */
  applyAi(artifactId: string, next: { key: string; kind: Block['kind']; text: string; basis?: Block['basis'] }[], note: string, opts: { removeMissing?: boolean } = {}) {
    const a = this.get(artifactId);
    const blocks = this.docBlocks(a);
    let applied = 0, held = 0;
    const seen = new Set<string>();
    let lastIdx = -1;
    for (const n of next) {
      seen.add(n.key);
      const idx = blocks.findIndex(b => b.key === n.key);
      if (idx >= 0) {
        lastIdx = idx;
        const b = blocks[idx];
        if (b.edited) {
          if (b.text !== n.text) { this.holdChange(a.id, b.id, n.text); held++; }
        } else if (b.text !== n.text || JSON.stringify(b.basis) !== JSON.stringify(n.basis)) { b.text = n.text; b.basis = n.basis; b.kind = n.kind; applied++; }
      } else {
        const nb: Block = { id: id('b_'), key: n.key, kind: n.kind, text: n.text, by: 'ai', basis: n.basis };
        blocks.splice(lastIdx + 1, 0, nb); lastIdx++; applied++;
      }
    }
    if (opts.removeMissing) {
      for (let i = blocks.length - 1; i >= 0; i--) {
        const b = blocks[i];
        if (b.by === 'ai' && b.key && !seen.has(b.key)) { if (b.edited) { held++; } else { blocks.splice(i, 1); applied++; } }
      }
    }
    if (applied) this.saveVersion(a.id, { blocks }, 'ai', note);
    return { applied, held };
  }
  private holdChange(artifactId: string, blockId: string, text: string) {
    this.db.run(`DELETE FROM held_changes WHERE artifact_id=? AND block_id=? AND state='held'`, artifactId, blockId);
    this.db.run('INSERT INTO held_changes(id,artifact_id,block_id,proposed,at,state,by) VALUES(?,?,?,?,?,?,?)', id('h_'), artifactId, blockId, text, now(), 'held', 'ai');
  }
  /** 変わったところ：前の版との差と、保留中のAIの提案 */
  changes(artifactId: string) {
    const a = this.get(artifactId);
    const cur = this.docBlocks(a);
    const prev = a.current > 1 ? (this.versionContent(a.id, a.current - 1).blocks ?? []) as Block[] : [];
    const out: any[] = [];
    for (const b of cur) {
      const p = prev.find(x => x.id === b.id);
      if (!p) out.push({ kind: 'added', blockId: b.id, after: b.text, by: b.by });
      else if (p.text !== b.text) out.push({ kind: 'edited', blockId: b.id, before: p.text, after: b.text, by: b.by });
    }
    for (const p of prev) if (!cur.find(x => x.id === p.id)) out.push({ kind: 'removed', blockId: p.id, before: p.text });
    const held = this.db.all(`SELECT * FROM held_changes WHERE artifact_id=? AND state='held'`, a.id)
      .map(h => ({ kind: 'held', id: h.id, blockId: h.block_id, before: cur.find(b => b.id === h.block_id)?.text ?? '', after: h.proposed, by: 'ai' }));
    return { version: a.current, changes: out, held };
  }
  /** 「採用／戻す」：変更を1件ずつ選ぶ */
  resolveChange(artifactId: string, change: { kind: string; blockId: string; id?: string }, decision: 'adopt' | 'revert') {
    const a = this.get(artifactId);
    if (change.kind === 'held') {
      const h = this.db.get('SELECT * FROM held_changes WHERE id=?', change.id);
      if (!h) throw new HttpError(404, '保留中の変更が見つかりません');
      if (decision === 'adopt') {
        const blocks = this.docBlocks(a); const b = blocks.find(x => x.id === h.block_id);
        if (b) { b.text = h.proposed; b.by = 'ai'; b.edited = false; this.saveVersion(a.id, { blocks }, 'user', 'AIの変更を採用'); }
      }
      this.db.run('UPDATE held_changes SET state=? WHERE id=?', decision === 'adopt' ? 'adopted' : 'rejected', h.id);
      return;
    }
    if (decision === 'adopt') return;
    if (a.current < 2) return;
    const prev = (this.versionContent(a.id, a.current - 1).blocks ?? []) as Block[];
    const blocks = this.docBlocks(a);
    const i = blocks.findIndex(b => b.id === change.blockId), p = prev.find(b => b.id === change.blockId);
    if (change.kind === 'added' && i >= 0) blocks.splice(i, 1);
    else if (change.kind === 'edited' && i >= 0 && p) blocks[i] = { ...p };
    else if (change.kind === 'removed' && p) blocks.splice(Math.min(prev.findIndex(b => b.id === p.id), blocks.length), 0, { ...p });
    this.saveVersion(a.id, { blocks }, 'user', '変更を戻した');
  }

  /** 前の版に戻す（履歴は消さず、その内容で新しい版を作る） */
  revert(artifactId: string, n: number) {
    const a = this.get(artifactId);
    const content = this.versionContent(a.id, n);
    if (a.kind === 'table') this.restoreTable(a.case_id, content);
    return this.saveVersion(a.id, content, 'user', `版${n}に戻した`);
  }

  // ── 派生（段階3） ──
  staleCount(a: Row): number { return this.app.derive.stale(a).count; }
}

