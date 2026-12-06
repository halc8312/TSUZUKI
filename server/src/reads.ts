import type { App } from './app.js';
import { id, now } from './util.js';

export type ReadType = 'web' | 'files' | 'notes' | 'mail' | 'calendar';
/** 読ませる範囲（S-5）と、案件で読んだものの記録（S-7） */
export class Reads {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  can(caseId: string, type: string, opts: { background?: boolean; tracking?: boolean } = {}): boolean {
    const mode = this.app.delegation.effective(caseId).read[type] ?? 'ask';
    if (mode === 'never') return false;
    if (mode === 'ask') return !opts.background || !!opts.tracking;
    return true;
  }
  log(caseId: string, kind: string, what: string) {
    this.db.run('INSERT INTO reads(id,case_id,kind,what,at) VALUES(?,?,?,?,?)', id('rd_'), caseId, kind, what.slice(0, 300), now());
  }
  forCase(caseId: string) {
    const rows = this.db.all('SELECT kind, what, MAX(at) AS at, COUNT(*) AS n FROM reads WHERE case_id=? GROUP BY kind, what ORDER BY at DESC', caseId);
    return rows.map(r => ({ kind: r.kind, what: r.what, at: r.at, times: r.n }));
  }
}
