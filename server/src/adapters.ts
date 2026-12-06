import type { ProviderKind } from './roles.js';
import { HttpError } from './util.js';

export interface ModelConn { kind: ProviderKind; baseUrl: string; apiKey: string; modelName: string }
export interface LLMRequest {
  task?: string;              // 試験用の偽AIが見分けるための印
  system?: string;
  prompt: string;
  json?: boolean;
  search?: boolean;
  searchOpts?: { allow?: string[]; deny?: string[]; recency?: string };
  maxTokens?: number;
  signal?: AbortSignal;
}
export interface LLMResult { text: string; sources: { url: string; title?: string }[]; inTokens: number; outTokens: number }
export type Adapter = (m: ModelConn, r: LLMRequest) => Promise<LLMResult>;

async function post(url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): Promise<any> {
  const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal });
  const txt = await res.text();
  if (!res.ok) throw new HttpError(res.status, `AI提供元がエラーを返しました（${res.status}）：${txt.slice(0, 300)}`);
  try { return JSON.parse(txt); } catch { throw new HttpError(502, 'AI提供元の返答を読めませんでした'); }
}
async function get(url: string, headers: Record<string, string>): Promise<any> {
  const res = await fetch(url, { headers });
  const txt = await res.text();
  if (!res.ok) throw new HttpError(res.status, `モデル一覧を取得できませんでした（${res.status}）`);
  return JSON.parse(txt);
}
const trim = (u: string) => u.replace(/\/+$/, '');
const jsonHint = (r: LLMRequest) => (r.json ? '\n\n必ず有効なJSONのみで答えてください。前置きやコードフェンスは付けないでください。' : '');
const searchHint = (r: LLMRequest) => {
  if (!r.search || !r.searchOpts) return '';
  const o = r.searchOpts, p: string[] = [];
  if (o.allow?.length) p.push(`次のサイトを優先して使う：${o.allow.join('、')}`);
  if (o.deny?.length) p.push(`次のサイトは使わない：${o.deny.join('、')}`);
  if (o.recency) p.push(`新しさ：${o.recency}`);
  return p.length ? `\n\n検索の条件：${p.join('／')}` : '';
};

// ── OpenAI（Responses API。内蔵のWeb検索ツールを使う） ──
export const openaiAdapter: Adapter = async (m, r) => {
  const body: any = { model: m.modelName, input: r.prompt + jsonHint(r) + searchHint(r) };
  if (r.system) body.instructions = r.system;
  if (r.maxTokens) body.max_output_tokens = r.maxTokens;
  if (r.search) body.tools = [{ type: 'web_search' }];
  const d = await post(`${trim(m.baseUrl)}/v1/responses`, { authorization: `Bearer ${m.apiKey}` }, body, r.signal);
  let text = '';
  const sources: LLMResult['sources'] = [];
  for (const item of d.output ?? []) {
    if (item.type !== 'message') continue;
    for (const c of item.content ?? []) {
      if (c.type === 'output_text') {
        text += c.text ?? '';
        for (const a of c.annotations ?? []) if (a.type === 'url_citation' && a.url) sources.push({ url: a.url, title: a.title });
      }
    }
  }
  return { text, sources, inTokens: d.usage?.input_tokens ?? 0, outTokens: d.usage?.output_tokens ?? 0 };
};

// ── Claude（Messages API。内蔵のWeb検索ツールを使う） ──
export const anthropicAdapter: Adapter = async (m, r) => {
  const body: any = {
    model: m.modelName, max_tokens: r.maxTokens ?? 4096,
    messages: [{ role: 'user', content: r.prompt + jsonHint(r) + searchHint(r) }],
  };
  if (r.system) body.system = r.system;
  if (r.search) {
    const t: any = { type: 'web_search_20250305', name: 'web_search', max_uses: 5 };
    if (r.searchOpts?.allow?.length) t.allowed_domains = r.searchOpts.allow;
    else if (r.searchOpts?.deny?.length) t.blocked_domains = r.searchOpts.deny;
    body.tools = [t];
  }
  const d = await post(`${trim(m.baseUrl)}/v1/messages`, { 'x-api-key': m.apiKey, 'anthropic-version': '2023-06-01' }, body, r.signal);
  let text = '';
  const sources: LLMResult['sources'] = [];
  for (const b of d.content ?? []) {
    if (b.type === 'text') {
      text += b.text ?? '';
      for (const c of b.citations ?? []) if (c.url) sources.push({ url: c.url, title: c.title });
    } else if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) {
      for (const c of b.content) if (c.url) sources.push({ url: c.url, title: c.title });
    }
  }
  return { text, sources, inTokens: d.usage?.input_tokens ?? 0, outTokens: d.usage?.output_tokens ?? 0 };
};

// ── Gemini（generateContent。検索による裏付けを使う） ──
export const geminiAdapter: Adapter = async (m, r) => {
  const body: any = { contents: [{ role: 'user', parts: [{ text: r.prompt + jsonHint(r) + searchHint(r) }] }] };
  if (r.system) body.systemInstruction = { parts: [{ text: r.system }] };
  if (r.search) body.tools = [{ google_search: {} }];
  else if (r.json) body.generationConfig = { responseMimeType: 'application/json' };
  if (r.maxTokens) body.generationConfig = { ...(body.generationConfig ?? {}), maxOutputTokens: r.maxTokens };
  const d = await post(`${trim(m.baseUrl)}/v1beta/models/${encodeURIComponent(m.modelName)}:generateContent`, { 'x-goog-api-key': m.apiKey }, body, r.signal);
  const cand = d.candidates?.[0];
  const text = (cand?.content?.parts ?? []).map((p: any) => p.text ?? '').join('');
  const sources: LLMResult['sources'] = [];
  for (const ch of cand?.groundingMetadata?.groundingChunks ?? []) if (ch.web?.uri) sources.push({ url: ch.web.uri, title: ch.web.title });
  return { text, sources, inTokens: d.usageMetadata?.promptTokenCount ?? 0, outTokens: d.usageMetadata?.candidatesTokenCount ?? 0 };
};

// ── OpenAI互換（DeepSeek・任意のモデル） ──
export const compatAdapter: Adapter = async (m, r) => {
  const messages: any[] = [];
  if (r.system) messages.push({ role: 'system', content: r.system });
  messages.push({ role: 'user', content: r.prompt + jsonHint(r) });
  const body: any = { model: m.modelName, messages };
  if (r.json) body.response_format = { type: 'json_object' };
  if (r.maxTokens) body.max_tokens = r.maxTokens;
  const base = trim(m.baseUrl);
  const url = /\/v\d+$/.test(base) ? `${base}/chat/completions` : `${base}/chat/completions`;
  const d = await post(url, { authorization: `Bearer ${m.apiKey}` }, body, r.signal);
  return { text: d.choices?.[0]?.message?.content ?? '', sources: [], inTokens: d.usage?.prompt_tokens ?? 0, outTokens: d.usage?.completion_tokens ?? 0 };
};

export const builtinAdapters: Record<string, Adapter> = {
  openai: openaiAdapter, anthropic: anthropicAdapter, gemini: geminiAdapter, deepseek: compatAdapter, custom: compatAdapter,
};

/** 提供元がモデル一覧を返せる場合は取得する。返せなければ空（名前を手入力してもらう） */
export async function listModels(kind: ProviderKind, baseUrl: string, apiKey: string): Promise<string[]> {
  const b = trim(baseUrl);
  try {
    if (kind === 'openai') return ((await get(`${b}/v1/models`, { authorization: `Bearer ${apiKey}` })).data ?? []).map((x: any) => x.id);
    if (kind === 'anthropic') return ((await get(`${b}/v1/models?limit=100`, { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' })).data ?? []).map((x: any) => x.id);
    if (kind === 'gemini') return ((await get(`${b}/v1beta/models?pageSize=200`, { 'x-goog-api-key': apiKey })).models ?? []).map((x: any) => String(x.name).replace(/^models\//, ''));
    if (kind === 'deepseek' || kind === 'custom') return ((await get(`${b}/models`, { authorization: `Bearer ${apiKey}` })).data ?? []).map((x: any) => x.id);
  } catch { /* 一覧が返せない提供元もある */ }
  return [];
}
