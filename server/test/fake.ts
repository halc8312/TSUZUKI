import { App } from '../src/app.js';
import { buildServer } from '../src/server.js';
import type { Adapter, LLMRequest } from '../src/adapters.js';
import type { Page } from '../src/fetcher.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export type Handler = (req: LLMRequest, prompt: string) => any;
export const SUBJECTS = ['アルファノート', 'ベータメモ', 'ガンマ帳', 'デルタ手帳', 'イプシロン'];
export const PAGES: Record<string, string> = {};
for (const s of SUBJECTS) PAGES[`https://example.test/${encodeURIComponent(s)}`] = `${s}は個人向けのノートアプリです。料金は月額${300 + SUBJECTS.indexOf(s) * 100}円です。オフライン対応：${SUBJECTS.indexOf(s) % 2 ? 'あり' : 'なし'}。書き出し形式はMarkdownに対応しています。`;

/** 決まった答えを返す偽のAI。task 印で見分ける */
export function makeFake(overrides: Record<string, Handler> = {}, calls: { task?: string; prompt: string }[] = []): Adapter {
  const base: Record<string, Handler> = {
    probe_text: () => 'ok',
    probe_json: () => ({ ok: true }),
    probe_search: () => ({ text: '東京です', sources: [{ url: 'https://example.test/capital' }] }),
    triage: (_r, p) => /とは|ですか/.test(p.split('依頼：')[1] ?? '') ? { size: 'quick', answer: '短い答えです' } : { size: 'short' },
    goalcard: () => ({
      title: 'ノートアプリ比較', purpose: '個人向けノートアプリを5つ比べて、1つ推す',
      conditions: [
        { text: '5つを同じ観点で比較する', kind: 'compare', assumed: false },
        { text: '料金を確認する', kind: 'compare', aspects: ['料金'], assumed: false },
        { text: '1つに決める', kind: 'decide', assumed: false },
      ],
      subjects: SUBJECTS, aspects: ['料金', 'オフライン対応', '書き出し'], assumptions: ['日本語で使えることを前提に仮置きしました'], questions: [], donts: [],
    }),
    find_sources: (r, p) => {
      const name = SUBJECTS.find(s => p.includes(`対象：${s}`));
      return { text: '見つけました', sources: name ? [{ url: `https://example.test/${encodeURIComponent(name)}` }] : [] };
    },
    extract: (_r, p) => {
      const name = SUBJECTS.find(s => p.includes(`対象「${s}」`))!;
      const text = PAGES[`https://example.test/${encodeURIComponent(name)}`] ?? '';
      const price = text.match(/料金は月額\d+円/)?.[0] ?? '';
      const off = text.match(/オフライン対応：(あり|なし)/)?.[0] ?? '';
      return { cells: [
        { aspect: '料金', value: price.replace('料金は月額', ''), quote: price, kind: 'quoted' },
        { aspect: 'オフライン対応', value: off.replace('オフライン対応：', ''), quote: off, kind: 'quoted' },
        // 書き出しの抜粋はでたらめ：本文にないので「未確認」になるはず
        { aspect: '書き出し', value: 'PDFにも対応', quote: '本文に存在しないPDF書き出しの一文', kind: 'quoted' },
      ] };
    },
    compose: () => ({
      blocks: [
        { key: 'summary', kind: 'h', text: '結論' },
        { key: 'rec', kind: 'p', text: 'ベータメモを推します。料金とオフライン対応のバランスがよいためです。', basis: [{ s: 'ベータメモ', a: '料金' }, { s: 'ベータメモ', a: 'オフライン対応' }] },
        { key: 'note', kind: 'p', text: '書き出しについては、確認できていません。', basis: [{ s: 'ベータメモ', a: '書き出し' }] },
      ],
      recommendation: { subject: 'ベータメモ', reason: '料金とオフライン対応' },
    }),
    proposals: () => ({ proposals: [
      { kind: 'next', title: '解約手順を用意する', why: '旧アプリの更新日が近いため', effect: '1つに決める', cond_id: 'c3', instruction: '解約手順をまとめる' },
      { kind: 'gap', title: 'データ書き出しの方法を確認する', why: '移行に必要なため', effect: '比較', cond_id: 'c1', instruction: '書き出し方法を調べる' },
      { kind: 'next', title: '目標に結び付かない提案', why: 'なんとなく', cond_id: 'zzz' },
      { kind: 'gap', title: '理由のない提案', why: '', cond_id: 'c1' },
    ] }),
    instruct: (_r, p) => /海外/.test(p) ? { fit: true, remove_subjects: ['イプシロン'], remember: [{ text: '操作性を優先する', scope: 'case' }] }
      : /天気/.test(p) ? { fit: false } : { fit: true, add_subjects: [] },
    same_edit: () => ({ same: true, rule: '結論を先頭に書く' }),
    impact: () => ({ impacts: true, title: 'ベータメモの料金が変わり、順位が入れ替わります', reason: '料金が変わりました' }),
    goal_change: () => ({ change: null }),
    next_actions: () => ({ actions: [
      { kind: 'task', target: '自分', summary: '旧アプリを解約する' },
      { kind: 'mail', target: 'support@example.test', summary: '確認メール', text: '解約の手続きについて教えてください', subject: '解約の確認' },
      { kind: 'event', target: '自分', summary: '解約日を予定に入れる' },
    ] }),
    template_spec: () => ({ purpose: '{topic}を{subjects}で比べて、1つ推す', conditions: ['{subjects}を同じ観点で比較する', '料金を確認する', '1つに決める'] }),
    derive_slides: () => ({ items: [{ title: '結論', bullets: ['ベータメモを推します', '料金は月額400円'], src: [] }] }),
    panel_edit: () => ({ add_columns: ['評価'] }),
    edit_rule: () => ({ rule: '結論を先頭に書く' }),
  };
  const table = { ...base, ...overrides };
  return async (_m, req) => {
    const task = req.task ?? 'unknown';
    calls.push({ task, prompt: req.prompt });
    const h = table[task];
    if (!h) throw new Error(`偽のAIに ${task} の答えがありません`);
    const out = h(req, req.prompt);
    if (out && typeof out === 'object' && 'sources' in out && 'text' in out) return { ...out, inTokens: 100, outTokens: 50 };
    return { text: typeof out === 'string' ? out : JSON.stringify(out), sources: [], inTokens: 100, outTokens: 50 };
  };
}

export interface Harness { app: App; srv: ReturnType<typeof buildServer>; calls: { task?: string; prompt: string }[]; token: string; req: (method: string, url: string, body?: any) => Promise<any>; close: () => void; pages: Record<string, string> }

export async function harness(overrides: Record<string, Handler> = {}, opts: { pages?: Record<string, string> } = {}): Promise<Harness> {
  process.env.TSUZUKI_RETRY_MS = '1';
  const dir = mkdtempSync(join(tmpdir(), 'tsuzuki-'));
  const pages = { ...PAGES, ...(opts.pages ?? {}) };
  const fetcher = async (url: string): Promise<Page> => pages[url] ? { ok: true, title: url, text: pages[url] } : { ok: false, title: '', text: '', error: 'ページが応答しませんでした（404）' };
  const app = new App({ dbPath: join(dir, 't.sqlite'), masterKey: 'test-master-key-0123456789', fetcher });
  const calls: Harness['calls'] = [];
  app.llm.adapters.fake = makeFake(overrides, calls);
  const srv = buildServer(app);
  // 端末のペアリング
  const { pairingCode } = await import('../src/server.js');
  const code = pairingCode(app);
  const r = await srv.inject({ method: 'POST', url: '/api/pair', payload: { code, name: 'test' } });
  const token = r.json().token;
  const req = async (method: string, url: string, body?: any) => {
    const res = await srv.inject({ method: method as any, url, payload: body, headers: { authorization: `Bearer ${token}` } });
    const j = res.body ? JSON.parse(res.body) : null;
    if (res.statusCode >= 400) { const e: any = new Error(j?.error ?? res.body); e.status = res.statusCode; e.body = j; throw e; }
    return j;
  };
  // 偽の提供元を登録（全役割に自動で割り当てられる）
  const pr = await req('POST', '/api/providers', { kind: 'fake', name: 'テスト', apiKey: 'sk-test-1234' });
  await req('POST', `/api/providers/${pr.providerId}/models`, { modelName: 'fake-1', label: '偽のモデル' });
  return { app, srv, calls, token, req, pages, close: () => app.close() };
}

export async function waitCase(h: Harness, caseId: string) { await h.app.runner.waitFor(caseId); }
