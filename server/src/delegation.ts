import type { App } from './app.js';
import { HttpError, parse } from './util.js';

export type Kind = 'next' | 'gap' | 'obstacle' | 'change' | 'link' | 'handoff';
export const KINDS: Kind[] = ['next', 'gap', 'obstacle', 'change', 'link', 'handoff'];
export const KIND_LABEL: Record<Kind, string> = { next: '① 次の一歩', gap: '② 抜けの指摘', obstacle: '③ 先の障害', change: '④ 結論が変わる変化', link: '⑤ 別の案件とのつながり', handoff: '⑥ 直しの引き継ぎ' };
export type Mode = 'off' | 'show' | 'notify';
export type Preset = 'quiet' | 'normal' | 'active';
export type ReadMode = 'never' | 'ask' | 'case' | 'always';
export type ActMode = 'never' | 'draft' | 'confirm' | 'auto';

export interface Delegation {
  preset: Preset;
  proactive: Record<Kind, { mode: Mode; prepare: boolean }>;
  read: Record<string, ReadMode>;
  act: Record<string, ActMode>;
  fallbackModels: boolean;
}
export const READ_TYPES = ['mail', 'calendar', 'files', 'notes', 'web'];
export const ACT_TYPES = ['task', 'event', 'mail'];

export const PRESETS: Record<Preset, { label: string; proactive: Delegation['proactive'] }> = {
  quiet: { label: '控えめ', proactive: {
    next: { mode: 'show', prepare: false }, gap: { mode: 'show', prepare: false }, obstacle: { mode: 'off', prepare: false },
    change: { mode: 'notify', prepare: false }, link: { mode: 'off', prepare: false }, handoff: { mode: 'off', prepare: false } } },
  normal: { label: 'ふつう', proactive: {
    next: { mode: 'notify', prepare: true }, gap: { mode: 'notify', prepare: true }, obstacle: { mode: 'show', prepare: false },
    change: { mode: 'notify', prepare: true }, link: { mode: 'show', prepare: false }, handoff: { mode: 'show', prepare: false } } },
  active: { label: '積極的', proactive: {
    next: { mode: 'notify', prepare: true }, gap: { mode: 'notify', prepare: true }, obstacle: { mode: 'notify', prepare: true },
    change: { mode: 'notify', prepare: true }, link: { mode: 'notify', prepare: true }, handoff: { mode: 'show', prepare: false } } },
};
export const defaultDelegation = (): Delegation => ({
  preset: 'normal', proactive: structuredClone(PRESETS.normal.proactive),
  read: Object.fromEntries(READ_TYPES.map(t => [t, 'ask' as ReadMode])),
  act: Object.fromEntries(ACT_TYPES.map(t => [t, 'confirm' as ActMode])),
  fallbackModels: false,
});

/** 各選択肢に出す「こうすると、こうなります」 */
export const EXAMPLES = {
  mode: { off: 'この種類の提案は出ません。', show: 'ホームや案件を開いたときに、提案が並びます。', notify: '提案が用意できたら、通知でお知らせします。' } as Record<Mode, string>,
  prepare: { true: '取り消せる範囲の準備（追加調査・下書き）を先に済ませ、「用意してあります」と出します。採用しなければ準備は消えます。', false: '準備はせず、提案だけを出します。' } as Record<string, string>,
  read: { never: 'この種類の情報は、頼まれても読みません。', ask: '頼んだときだけ読みます。', case: 'この案件のあいだだけ読みます。', always: 'どの案件でも、必要に応じて読みます。' } as Record<ReadMode, string>,
  act: { never: 'この種類の行動はしません。', draft: '下書きまでつくります。実行はしません。', confirm: '実行の前に、毎回確認します。', auto: '決めた範囲内は、確認なしで実行します。範囲の外は確認に戻ります。' } as Record<ActMode, string>,
};

export class DelegationStore {
  constructor(private app: App) {}
  private get db() { return this.app.db; }

  global(): Delegation {
    const d = this.db.pref<Partial<Delegation>>('delegation', {});
    const base = defaultDelegation();
    return { ...base, ...d, proactive: { ...base.proactive, ...(d.proactive ?? {}) }, read: { ...base.read, ...(d.read ?? {}) }, act: { ...base.act, ...(d.act ?? {}) } };
  }
  save(d: Delegation) { this.db.setPref('delegation', d); }
  setPreset(p: Preset) {
    if (!PRESETS[p]) throw new HttpError(400, 'プリセットが正しくありません');
    const d = this.global(); d.preset = p; d.proactive = structuredClone(PRESETS[p].proactive); this.save(d);
  }
  patch(p: Partial<Delegation>) {
    const d = this.global();
    if (p.proactive) for (const k of KINDS) if (p.proactive[k]) d.proactive[k] = { ...d.proactive[k], ...p.proactive[k] };
    if (p.read) Object.assign(d.read, p.read);
    if (p.act) Object.assign(d.act, p.act);
    if (p.fallbackModels != null) d.fallbackModels = p.fallbackModels;
    this.save(d);
  }
  /** 案件ごとの上書きをかさねた、実際に効く設定 */
  effective(caseId?: string): Delegation {
    const g = this.global();
    if (!caseId) return g;
    const o = parse<any>(this.db.get('SELECT settings FROM cases WHERE id=?', caseId)?.settings, {}).delegation ?? {};
    const out: Delegation = structuredClone(g);
    if (o.preset && PRESETS[o.preset as Preset]) { out.preset = o.preset; out.proactive = structuredClone(PRESETS[o.preset as Preset].proactive); }
    for (const k of KINDS) if (o.proactive?.[k]) out.proactive[k] = { ...out.proactive[k], ...o.proactive[k] };
    if (o.read) Object.assign(out.read, o.read);
    if (o.act) Object.assign(out.act, o.act);
    if (o.fallbackModels != null) out.fallbackModels = o.fallbackModels;
    return out;
  }
  setCaseOverride(caseId: string, o: any) {
    const s = this.app.cases.settings(caseId);
    s.delegation = o;
    this.app.cases.setSettings(caseId, s);
  }
  patchCaseOverride(caseId: string, p: any) {
    const s = this.app.cases.settings(caseId);
    const cur = s.delegation ?? {};
    if (p.preset !== undefined) cur.preset = p.preset;
    if (p.proactive) { cur.proactive ??= {}; for (const k of Object.keys(p.proactive)) cur.proactive[k] = { ...(cur.proactive[k] ?? {}), ...p.proactive[k] }; }
    if (p.read) cur.read = { ...(cur.read ?? {}), ...p.read };
    if (p.act) cur.act = { ...(cur.act ?? {}), ...p.act };
    if (p.fallbackModels !== undefined) cur.fallbackModels = p.fallbackModels;
    s.delegation = cur;
    this.app.cases.setSettings(caseId, s);
  }
  /** 画面用：選択肢と例文つき */
  view(caseId?: string) {
    return {
      effective: this.effective(caseId), global: this.global(),
      override: caseId ? (this.app.cases.settings(caseId).delegation ?? null) : null,
      presets: Object.entries(PRESETS).map(([k, v]) => ({ id: k, label: v.label })),
      kinds: KINDS.map(k => ({ id: k, label: KIND_LABEL[k] })),
      examples: EXAMPLES, readTypes: READ_TYPES, actTypes: ACT_TYPES,
    };
  }
}
