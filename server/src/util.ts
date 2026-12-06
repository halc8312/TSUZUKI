import { randomBytes, createHash } from 'node:crypto';

export const now = () => Date.now();
export const id = (p = '') => p + randomBytes(9).toString('base64url');
export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const j = (v: unknown) => JSON.stringify(v ?? null);
export const parse = <T = any>(s: string | null | undefined, d: T): T => {
  if (s == null || s === '') return d;
  try { return JSON.parse(s) as T; } catch { return d; }
};
/** 空白・全半角の揺れをならして比べるための正規化 */
export function norm(s: string): string {
  return s.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}
export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
/** モデルの返答からJSONを取り出す。コードフェンスや前置きがあっても拾う */
export function extractJson<T = any>(text: string): T {
  const t = text.trim();
  try { return JSON.parse(t) as T; } catch { /* 続行 */ }
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) { try { return JSON.parse(fence[1]) as T; } catch { /* 続行 */ } }
  const start = t.search(/[\[{]/);
  if (start >= 0) {
    const open = t[start], close = open === '{' ? '}' : ']';
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < t.length; i++) {
      const c = t[i];
      if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
      if (c === '"') inStr = true;
      else if (c === open) depth++;
      else if (c === close) { depth--; if (depth === 0) { try { return JSON.parse(t.slice(start, i + 1)) as T; } catch { break; } } }
    }
  }
  throw new Error('JSONを読み取れませんでした');
}
