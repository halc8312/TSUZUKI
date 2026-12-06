import type { App } from './app.js';
import type { Row } from './db.js';
import { id, norm, now, parse } from './util.js';
import type { CallCtx } from './llm.js';
import { NotConnected } from './llm.js';

export type Mark = 'ok' | 'inferred' | 'unconfirmed' | 'conflict' | 'detached' | 'user';
const SEVERITY: Mark[] = ['ok', 'user', 'inferred', 'unconfirmed', 'detached', 'conflict'];
export const worst = (marks: Mark[]): Mark => marks.reduce((a, b) => (SEVERITY.indexOf(b) > SEVERITY.indexOf(a) ? b : a), 'ok' as Mark);

const hostOf = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return ''; } };
export function scopeAllows(url: string, scope: { allow?: string[]; deny?: string[] } | undefined): boolean {
  const h = hostOf(url);
  if (!h) return false;
  const match = (d: string) => h === d.replace(/^www\./, '') || h.endsWith('.' + d.replace(/^www\./, ''));
  if (scope?.deny?.some(match)) return false;
  return true;
}

export class Research {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  /** 資料を取り込む（URLは自分で取得して本文を保存する） */
  async ingestUrl(caseId: string, url: string, source: 'user' | 'ai', title?: string): Promise<Row> {
    const exist = this.db.get('SELECT * FROM materials WHERE case_id=? AND url=?', caseId, url);
    if (exist && exist.status === 'ok') return exist;
    const page = await this.app.fetcher(url);
    const mid = exist?.id ?? id('m_');
    if (exist) this.db.run('UPDATE materials SET text=?, title=?, status=?, error=?, fetched_at=? WHERE id=?', page.text, page.title || title || url, page.ok ? 'ok' : 'unreadable', page.error ?? null, now(), mid);
    else this.db.run('INSERT INTO materials(id,case_id,kind,title,url,text,source,excluded,status,error,fetched_at) VALUES(?,?,?,?,?,?,?,0,?,?,?)',
      mid, caseId, 'url', page.title || title || url, url, page.text, source, page.ok ? 'ok' : 'unreadable', page.error ?? null, now());
    return this.db.get('SELECT * FROM materials WHERE id=?', mid)!;
  }
  addText(caseId: string, title: string, text: string): Row {
    const mid = id('m_');
    this.db.run('INSERT INTO materials(id,case_id,kind,title,url,text,source,excluded,status,fetched_at) VALUES(?,?,?,?,?,?,?,0,?,?)', mid, caseId, 'text', title, null, text, 'user', 'ok', now());
    return this.db.get('SELECT * FROM materials WHERE id=?', mid)!;
  }

  /** 対象について検索して情報源のURLを集める。検索できるモデルがなければ空 */
  async findSources(caseId: string, subject: Row, aspects: Row[], ctx: CallCtx): Promise<{ urls: { url: string; title?: string }[]; note?: string }> {
    const goal = parse<any>(this.db.get('SELECT goal FROM cases WHERE id=?', caseId)?.goal, {});
    const scope = goal.scope ?? {};
    try {
      const res = await this.app.llm.call('research', {
        task: 'find_sources', search: true, searchOpts: { allow: scope.allow, deny: scope.deny, recency: scope.recency },
        prompt: `次の対象について、下の観点を確かめられる公開ページを探してください。\n対象：${subject.name}\n観点：${aspects.map(a => a.name).join('、')}\n公式ページなど一次情報を優先し、出典のURLを必ず付けてください。`,
      }, ctx);
      const seen = new Set<string>(), urls: { url: string; title?: string }[] = [];
      for (const s of res.sources) {
        if (seen.has(s.url) || !scopeAllows(s.url, scope)) continue;
        seen.add(s.url); urls.push(s);
      }
      return { urls: urls.slice(0, 4) };
    } catch (e) {
      if (e instanceof NotConnected) return { urls: [], note: e.message };
      throw e;
    }
  }

  /** 資料から値と抜粋を抜く。抜粋が本文にあるかを機械的に確かめる（保存はしない） */
  async candidates(subject: Row, aspects: Row[], m: Row, ctx: CallCtx, text = m.text as string) {
    const out = await this.app.llm.callJson<{ cells?: { aspect: string; value?: string; quote?: string; kind?: string }[] }>('extract', {
      task: 'extract', prompt:
        `次の資料から、対象「${subject.name}」について、観点ごとの値を抜き出してください。\n` +
        `観点：${aspects.map(a => a.name).join('、')}\n` +
        `規則：quote には資料の本文にある文をそのまま写してください。書かれていない観点は value を空にしてください。資料から導いただけの値は kind を "inferred"、本文に書かれている値は "quoted" にしてください。\n` +
        `形式：{"cells":[{"aspect":"観点名","value":"値","quote":"本文の抜粋","kind":"quoted"}]}\n\n【資料：${m.title}】\n${String(text).slice(0, 60000)}`,
    }, ctx);
    const hay = norm(text);
    const res: { aspect: Row; value: string; quote: string; verified: boolean; claimed: 'quoted' | 'inferred' }[] = [];
    for (const c of out.cells ?? []) {
      const a = aspects.find(x => x.name === c.aspect);
      if (!a || !c.value) continue;
      const verified = !!c.quote && c.quote.length >= 4 && hay.includes(norm(c.quote));
      res.push({ aspect: a, value: String(c.value), quote: c.quote ?? '', verified, claimed: c.kind === 'inferred' ? 'inferred' : 'quoted' });
    }
    return res;
  }
  /** 資料から値と抜粋を抜き、根拠として保存する */
  async extract(caseId: string, subject: Row, aspects: Row[], materials: Row[], ctx: CallCtx): Promise<number> {
    let added = 0;
    for (const m of materials) {
      if (m.status !== 'ok' || !m.text) continue;
      for (const c of await this.candidates(subject, aspects, m, ctx)) {
        this.db.run('INSERT INTO evidences(id,case_id,subject_id,aspect_id,material_id,quote,value,confirmed_at,verified,claimed) VALUES(?,?,?,?,?,?,?,?,?,?)',
          id('e_'), caseId, subject.id, c.aspect.id, m.id, c.quote, c.value, now(), c.verified ? 1 : 0, c.claimed);
        added++;
      }
    }
    return added;
  }

  // ── セルの確かさ（コードで決める） ──
  ensureCell(caseId: string, subjectId: string, aspectId: string): Row {
    let c = this.db.get('SELECT * FROM cells WHERE case_id=? AND subject_id=? AND aspect_id=?', caseId, subjectId, aspectId);
    if (!c) {
      this.db.run('INSERT INTO cells(id,case_id,subject_id,aspect_id,value,mark) VALUES(?,?,?,?,?,?)', id('c_'), caseId, subjectId, aspectId, '', 'unconfirmed');
      c = this.db.get('SELECT * FROM cells WHERE case_id=? AND subject_id=? AND aspect_id=?', caseId, subjectId, aspectId)!;
    }
    return c;
  }

  recompute(cellId: string) {
    const c = this.db.get('SELECT * FROM cells WHERE id=?', cellId);
    if (!c) return;
    const evs = this.db.all(
      `SELECT e.*, m.excluded AS m_excluded, m.status AS m_status FROM evidences e LEFT JOIN materials m ON m.id=e.material_id
       WHERE e.case_id=? AND e.subject_id=? AND e.aspect_id=?`, c.case_id, c.subject_id, c.aspect_id);
    const live = evs.filter(e => !e.m_excluded);
    const verified = live.filter(e => e.verified);
    let mark: Mark, value = c.value as string, stale = 0;
    if (c.user_set) { mark = 'user'; }
    else if (verified.length) {
      const groups = new Map<string, Row[]>();
      for (const e of verified) { const k = norm(e.value); groups.set(k, [...(groups.get(k) ?? []), e]); }
      let pick = verified.find(e => e.id === c.chosen) ?? verified[0];
      value = pick.value;
      if (groups.size > 1 && !c.chosen) mark = 'conflict';
      else if (groups.size > 1) mark = pick.claimed === 'inferred' ? 'inferred' : 'ok'; // 本人が選んだ
      else mark = verified.every(e => e.claimed === 'inferred') ? 'inferred' : 'ok';
    } else if (evs.length && live.length === 0) { mark = 'detached'; stale = 1; }
    else if (live.length) { mark = 'unconfirmed'; value = live[0].value; }
    else { mark = 'unconfirmed'; value = ''; }
    this.db.run('UPDATE cells SET value=?, mark=?, stale=? WHERE id=?', value, mark, stale, cellId);
  }
  recomputeCase(caseId: string) { for (const c of this.db.all('SELECT id FROM cells WHERE case_id=?', caseId)) this.recompute(c.id); }

  /** 根拠札：値を押したときに出す内容 */
  evidenceCard(cellId: string) {
    const c = this.db.get('SELECT * FROM cells WHERE id=?', cellId);
    if (!c) return null;
    const evs = this.db.all(
      `SELECT e.*, m.title AS m_title, m.url AS m_url, m.excluded AS m_excluded, m.status AS m_status FROM evidences e LEFT JOIN materials m ON m.id=e.material_id
       WHERE e.case_id=? AND e.subject_id=? AND e.aspect_id=? ORDER BY e.confirmed_at`, c.case_id, c.subject_id, c.aspect_id);
    return {
      cell: this.renderCell(c),
      evidences: evs.map(e => ({
        id: e.id, materialId: e.material_id, title: e.m_title, url: e.m_url, quote: e.quote, value: e.value, confirmedAt: e.confirmed_at,
        certainty: e.verified ? (e.claimed === 'inferred' ? 'inferred' : 'ok') : 'unconfirmed', excluded: !!e.m_excluded, chosen: c.chosen === e.id,
      })),
    };
  }
  renderCell(c: Row) {
    return { id: c.id, subjectId: c.subject_id, aspectId: c.aspect_id, value: c.value, mark: c.mark as Mark, stale: !!c.stale, userSet: !!c.user_set, chosen: c.chosen };
  }
}
