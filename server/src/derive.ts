import type { App } from './app.js';
import type { Row } from './db.js';
import { HttpError, id, now, parse } from './util.js';

export type Form = 'slides' | 'summary' | 'audio';
export const FORM_LABEL: Record<Form, string> = { slides: '説明用スライド', summary: '要約', audio: '聞き返すための音声（読み上げ用の原稿）' };

interface Item { id: string; title?: string; bullets?: string[]; text?: string; src: string[]; snapshot: Record<string, string>; unverifiedNumbers?: string[] }

const numTokens = (s: string) => (s.normalize('NFKC').match(/\d[\d,.]*\d|\d/g) ?? []).map(x => x.replace(/,/g, '').replace(/\.$/, ''));

/** 別の形式への展開（D-6）と、元の更新の反映（D-7） */
export class Derive {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  /** 元の成果物から、参照できる部分（id→本文）を取り出す */
  parts(parent: Row): Record<string, string> {
    const out: Record<string, string> = {};
    if (parent.kind === 'doc') for (const b of this.app.artifacts.docBlocks(parent)) out[b.id] = b.text;
    else if (parent.kind === 'table') {
      const t = this.app.artifacts.renderTable(parent);
      const sn = new Map(t.subjects.map(s => [s.id, s.name])), an = new Map(t.aspects.map(a => [a.id, a.name]));
      for (const c of t.cells) out[c.id] = `${sn.get(c.subjectId)}｜${an.get(c.aspectId)}：${c.value}（${c.mark}）`;
    }
    return out;
  }

  async create(parentId: string, form: Form): Promise<Row> {
    const parent = this.app.artifacts.get(parentId);
    if (parent.parent_id) throw new HttpError(400, '派生した成果物からは、さらに派生できません');
    if (!['slides', 'summary', 'audio'].includes(form)) throw new HttpError(400, '形式が正しくありません');
    const items = await this.generate(parent, form);
    const aid = id('a_');
    this.db.run('INSERT INTO artifacts(id,case_id,kind,title,parent_id,source_version,current,created) VALUES(?,?,?,?,?,?,?,?)', aid, parent.case_id, form, `${FORM_LABEL[form]}（${parent.title}）`, parent.id, parent.current, 0, now());
    this.app.artifacts.saveVersion(aid, { items }, 'ai', '作成');
    return this.db.get('SELECT * FROM artifacts WHERE id=?', aid)!;
  }

  private async generate(parent: Row, form: Form, only?: Set<number>): Promise<Item[]> {
    const parts = this.parts(parent);
    const corpus = Object.values(parts).join('\n');
    const out = await this.app.llm.callJson<{ items?: any[] }>('write', {
      task: `derive_${form}`, prompt:
        `${this.app.memory.forPrompt(parent.case_id, '派生')}下の元の成果物だけを材料に、「${FORM_LABEL[form]}」をつくってください。結論・数値は元から引き、元にない数値や事実を足さない。\n` +
        `各項目の src に、根拠にした元の部分の id を列挙してください。\n元の成果物（[id] 本文）：\n${Object.entries(parts).map(([k, v]) => `[${k}] ${v}`).join('\n')}\n` +
        (form === 'slides' ? `形式：{"items":[{"title":"…","bullets":["…"],"src":["id"]}]}` : `形式：{"items":[{"text":"…","src":["id"]}]}`),
    }, { caseId: parent.case_id });
    const norm_ = (s: string) => s.normalize('NFKC').replace(/,/g, '');
    const items: Item[] = [];
    (out.items ?? []).forEach((it, i) => {
      if (only && !only.has(i)) return;
      const src = (it.src ?? []).filter((k: string) => k in parts);
      const text = [it.title, ...(it.bullets ?? []), it.text].filter(Boolean).join('\n');
      const unverified = numTokens(text).filter(n => !norm_(corpus).includes(n));
      items.push({ id: id('i_'), title: it.title, bullets: it.bullets, text: it.text, src, snapshot: Object.fromEntries(src.map((k: string) => [k, parts[k]])), unverifiedNumbers: unverified.length ? [...new Set(unverified)] : undefined });
    });
    return items;
  }

  /** 元との差：未反映の部分の数 */
  stale(derived: Row): { count: number; parts: string[] } {
    const parent = derived.parent_id ? this.db.get('SELECT * FROM artifacts WHERE id=?', derived.parent_id) : null;
    if (!parent) return { count: 0, parts: [] };
    const cur = this.parts(parent);
    const items: Item[] = parse<any>(this.db.get('SELECT content FROM art_versions WHERE artifact_id=? AND n=?', derived.id, derived.current)?.content, { items: [] }).items ?? [];
    const changed = new Set<string>();
    for (const it of items) for (const [k, was] of Object.entries(it.snapshot ?? {})) if (cur[k] !== was) changed.add(k);
    return { count: changed.size, parts: [...changed] };
  }
  /** 反映先は本人が選ぶ。indexes を省くと全部 */
  async sync(derivedId: string, indexes?: number[]): Promise<{ replaced: number }> {
    const d = this.app.artifacts.get(derivedId);
    const parent = this.app.artifacts.get(d.parent_id);
    const cur = parse<any>(this.db.get('SELECT content FROM art_versions WHERE artifact_id=? AND n=?', d.id, d.current)?.content, { items: [] });
    const fresh = await this.generate(parent, d.kind as Form);
    const merged: Item[] = [...cur.items];
    const idx = indexes?.length ? indexes : fresh.map((_, i) => i);
    let replaced = 0;
    for (const i of idx) if (fresh[i]) { merged[i] = fresh[i]; replaced++; }
    if (!indexes?.length) merged.splice(fresh.length);
    this.app.artifacts.saveVersion(d.id, { items: merged }, 'user', indexes?.length ? '選んだ箇所を反映' : 'すべて反映');
    if (!indexes?.length) this.db.run('UPDATE artifacts SET source_version=? WHERE id=?', parent.current, d.id);
    return { replaced };
  }
}
