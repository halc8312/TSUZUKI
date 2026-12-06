import type { App } from './app.js';
import { parse } from './util.js';

/** 利用量の「実績／見積り／不明」（C-6, R-6）。根拠のない値は出さない */
export class Estimate {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  limit(): { tokens: number | null; warnAt: number } {
    const l = this.db.pref<{ tokens: number | null } | null>('usageLimit', null);
    return { tokens: l?.tokens ?? null, warnAt: 0.8 };
  }
  setLimit(tokens: number | null) { this.db.setPref('usageLimit', { tokens }); }

  caseTokens(caseId: string): number {
    const r = this.db.get('SELECT COALESCE(SUM(in_tokens+out_tokens),0) AS n FROM usage WHERE case_id=?', caseId)!;
    return r.n as number;
  }
  /** 過去に調べ終えた対象1件あたりの平均（なければ不明） */
  perSubject(): number | null {
    const rows = this.db.all(`SELECT c.id, COALESCE((SELECT SUM(in_tokens+out_tokens) FROM usage u WHERE u.case_id=c.id AND u.role IN ('research','extract')),0) AS t,
        (SELECT COUNT(*) FROM subjects s WHERE s.case_id=c.id AND s.status='done') AS n FROM cases c WHERE c.state IN ('complete','partial')`)
      .filter(r => r.n > 0 && r.t > 0);
    if (!rows.length) return null;
    return Math.round(rows.reduce((a, r) => a + r.t / r.n, 0) / rows.length);
  }
  forCase(caseId: string) {
    const actual = this.app.llm.usageSummary(caseId);
    const pending = this.db.get(`SELECT COUNT(*) AS n FROM subjects WHERE case_id=? AND excluded=0 AND status!='done'`, caseId)!.n as number;
    const done = this.db.get(`SELECT COUNT(*) AS n FROM subjects WHERE case_id=? AND excluded=0 AND status='done'`, caseId)!.n as number;
    const own = done > 0 ? this.db.get(`SELECT COALESCE(SUM(in_tokens+out_tokens),0) AS n FROM usage WHERE case_id=? AND role IN ('research','extract')`, caseId)!.n / done : null;
    const per = own && own > 0 ? own : this.perSubject();
    const lim = this.limit();
    return {
      pending, actual: { tokens: actual.inTokens + actual.outTokens, calls: actual.calls, cost: actual.cost },
      estimate: per == null ? null : { tokens: Math.round(per * pending), basis: own ? '同じ案件で調べ終えた分の平均' : '過去の案件の平均' },
      unknown: per == null ? '見積りの根拠となる実績がまだありません' : null,
      unknownCostCalls: actual.unknownCalls, limit: lim.tokens,
    };
  }
  limitReached(caseId: string): boolean {
    const lim = this.limit();
    if (!lim.tokens) return false;
    if (parse<any>(this.app.cases.row(caseId).settings, {}).limitOverride) return false;
    return this.caseTokens(caseId) >= lim.tokens * lim.warnAt;
  }
}
