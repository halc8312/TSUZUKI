import type { App } from './app.js';
import { norm, parse } from './util.js';

/** 案件・成果物・資料を横断して言葉で探す（H-4）。しまった案件も見つかる */
export function search(app: App, q: string) {
  const db = app.db;
  const terms = q.normalize('NFKC').toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return [];
  const hit = (text: string) => terms.every(t => norm(text).includes(norm(t)));
  const snip = (text: string) => {
    const t = text.replace(/\s+/g, ' '); const i = Math.max(0, norm(t).indexOf(norm(terms[0])));
    return t.slice(Math.max(0, i - 20), i + 80);
  };
  const out: { kind: string; caseId: string; caseTitle: string; title: string; snippet: string; shelved: boolean; refId?: string }[] = [];
  const cases = db.all('SELECT * FROM cases');
  const byId = new Map(cases.map(c => [c.id, c]));
  const push = (kind: string, caseId: string, title: string, snippet: string, refId?: string) => {
    const c = byId.get(caseId);
    out.push({ kind, caseId, caseTitle: c?.title ?? '', title, snippet, shelved: c?.state === 'shelved', refId });
  };
  for (const c of cases) {
    const g = parse<any>(c.goal, {});
    const txt = `${c.title} ${g.purpose ?? ''} ${(g.conditions ?? []).map((x: any) => x.text).join(' ')}`;
    if (hit(txt)) push('case', c.id, c.title, snip(txt));
  }
  for (const a of db.all('SELECT * FROM artifacts')) {
    const v = db.get('SELECT content FROM art_versions WHERE artifact_id=? AND n=?', a.id, a.current);
    const text = a.kind === 'table' ? app.artifacts.renderTable(a).cells.map(c => c.value).join(' ') + ' ' + db.all('SELECT name FROM subjects WHERE case_id=?', a.case_id).map(s => s.name).join(' ')
      : JSON.stringify(parse<any>(v?.content, {}));
    const plain = a.kind === 'doc' ? (parse<any>(v?.content, { blocks: [] }).blocks ?? []).map((b: any) => b.text).join(' ') : text;
    if (hit(`${a.title} ${plain}`)) push('artifact', a.case_id, a.title, snip(plain), a.id);
  }
  for (const m of db.all('SELECT * FROM materials')) {
    const t = `${m.title ?? ''} ${m.text ?? ''}`;
    if (hit(t)) push('material', m.case_id, m.title ?? m.url ?? '資料', snip(m.text ?? t), m.id);
  }
  return out.slice(0, 60);
}
