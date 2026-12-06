import type { App } from './app.js';
import type { Row } from './db.js';
import { HttpError, id, now, parse, norm } from './util.js';

export type MemSource = 'user' | 'inferred' | 'material';
export const SOURCE_LABEL: Record<MemSource, string> = { user: '本人から', inferred: '直しから推測', material: '資料から' };

export class Memory {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  view(m: Row) {
    return {
      id: m.id, scope: m.scope === 'global' ? 'always' : 'case', caseId: m.scope === 'global' ? null : m.scope, text: m.text,
      source: m.source as MemSource, sourceLabel: SOURCE_LABEL[m.source as MemSource] ?? m.source, updatedAt: m.updated,
      lastUsed: parse(m.last_used, null), paused: !!m.paused,
    };
  }
  list() {
    const rows = this.db.all('SELECT * FROM memories WHERE deleted=0 ORDER BY updated DESC');
    const cases = new Map(this.db.all('SELECT id,title FROM cases').map(c => [c.id, c.title]));
    return {
      always: rows.filter(r => r.scope === 'global').map(r => this.view(r)),
      byCase: Object.values(rows.filter(r => r.scope !== 'global').reduce((acc: any, r) => {
        (acc[r.scope] ??= { caseId: r.scope, title: cases.get(r.scope) ?? '', items: [] }).items.push(this.view(r)); return acc;
      }, {})),
    };
  }
  add(scope: 'always' | 'case', caseId: string | null, text: string, source: MemSource): Row {
    const sc = scope === 'always' ? 'global' : caseId;
    if (!sc) throw new HttpError(400, '案件を指定してください');
    // 本人が消した項目は、本人が再び認めない限り戻さない
    if (source !== 'user' && this.db.get('SELECT 1 FROM memories WHERE deleted=1 AND scope=? AND text=?', sc, text)) throw new HttpError(409, '消された項目です');
    const dup = this.db.get('SELECT * FROM memories WHERE deleted=0 AND scope=? AND text=?', sc, text);
    if (dup) return dup;
    const mid = id('mem_');
    this.db.run('DELETE FROM memories WHERE deleted=1 AND scope=? AND text=? ', sc, text); // 本人が再び認めた
    this.db.run('INSERT INTO memories(id,scope,text,source,created,updated,paused,deleted) VALUES(?,?,?,?,?,?,0,0)', mid, sc, text, source, now(), now());
    return this.db.get('SELECT * FROM memories WHERE id=?', mid)!;
  }
  patch(mid: string, p: { text?: string; scope?: 'always' | 'case'; caseId?: string; paused?: boolean }) {
    const m = this.db.get('SELECT * FROM memories WHERE id=? AND deleted=0', mid);
    if (!m) throw new HttpError(404, '覚え書きが見つかりません');
    const text = p.text ?? m.text;
    let scope = m.scope;
    if (p.scope === 'always') scope = 'global'; else if (p.scope === 'case') scope = p.caseId ?? (m.scope === 'global' ? null : m.scope);
    if (!scope) throw new HttpError(400, '案件を指定してください');
    this.db.run('UPDATE memories SET text=?, scope=?, paused=?, updated=?, source=? WHERE id=?', text, scope, p.paused == null ? m.paused : p.paused ? 1 : 0, now(), p.text != null ? 'user' : m.source, mid);
  }
  remove(mid: string) { this.db.run('UPDATE memories SET deleted=1, updated=? WHERE id=?', now(), mid); }

  /** 案件に効いている覚え書き。使った場所を記録する */
  relevant(caseId: string, place: string): Row[] {
    const rows = this.db.all(`SELECT * FROM memories WHERE deleted=0 AND paused=0 AND (scope='global' OR scope=?) ORDER BY updated DESC`, caseId);
    for (const r of rows) this.db.run('UPDATE memories SET last_used=? WHERE id=?', JSON.stringify({ caseId, place, at: now() }), r.id);
    return rows;
  }
  forPrompt(caseId: string, place: string): string {
    const r = this.relevant(caseId, place);
    return r.length ? `本人の好み・条件（守ること）：\n${r.map(x => `- ${x.text}`).join('\n')}\n\n` : '';
  }
  effective(caseId: string) { return this.relevant(caseId, '概要').map(r => this.view(r)); }

  // ── 同じ直しの検出（M-4。段階2） ──
  async noteEdit(caseId: string, kind: string, before: string, after: string) {
    if (before === after) return;
    this.db.run('INSERT INTO edit_log(id,case_id,kind,at,summary) VALUES(?,?,?,?,?)', id('el_'), caseId, kind, now(), JSON.stringify({ before: before.slice(0, 400), after: after.slice(0, 400) }));
    try { await this.app.templates.offerReflect(caseId, before, after); await this.app.proactive.checkRepeatedEdit(caseId); } catch { /* 先回りの失敗で編集は止めない */ }
  }
  normalize(s: string) { return norm(s); }
}
