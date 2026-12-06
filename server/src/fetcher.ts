import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';

export interface Page { ok: boolean; title: string; text: string; error?: string; finalUrl?: string }
export type Fetcher = (url: string) => Promise<Page>;

function privateIp(ip: string): boolean {
  if (ip.includes(':')) return ip === '::1' || ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('fe80');
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function htmlToText(html: string): { title: string; text: string } {
  const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '').replace(/\s+/g, ' ').trim();
  let t = html.replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/table)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === '#') { const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10); return Number.isFinite(n) ? String.fromCodePoint(n) : m; }
      return ENT[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t　]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim();
  return { title, text: t };
}

/** 本番のページ取得。内部ネットワークへの到達は拒否する */
export const realFetcher: Fetcher = async (url) => {
  let u: URL;
  try { u = new URL(url); } catch { return { ok: false, title: '', text: '', error: 'URLが正しくありません' }; }
  if (!/^https?:$/.test(u.protocol)) return { ok: false, title: '', text: '', error: 'httpまたはhttpsのURLだけ読めます' };
  try {
    if (!isIP(u.hostname)) {
      const addrs = await lookup(u.hostname, { all: true });
      if (addrs.some(a => privateIp(a.address))) return { ok: false, title: '', text: '', error: '内部のアドレスは読めません' };
    } else if (privateIp(u.hostname)) return { ok: false, title: '', text: '', error: '内部のアドレスは読めません' };
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 20000);
    const res = await fetch(u, { signal: ctl.signal, redirect: 'follow', headers: { 'user-agent': 'Mozilla/5.0 (compatible; TsuzukiBot/0.1)', accept: 'text/html,text/plain,*/*;q=0.5' } });
    clearTimeout(timer);
    if (!res.ok) return { ok: false, title: '', text: '', error: `ページが応答しませんでした（${res.status}）` };
    const ct = res.headers.get('content-type') ?? '';
    if (/pdf|image|audio|video|octet-stream/i.test(ct)) return { ok: false, title: '', text: '', error: `この形式は読めません（${ct.split(';')[0]}）` };
    const buf = (await res.text()).slice(0, 2_000_000);
    const { title, text } = /html/i.test(ct) || /^\s*</.test(buf) ? htmlToText(buf) : { title: '', text: buf };
    if (text.length < 40) return { ok: false, title, text: '', error: '本文を取り出せませんでした' };
    return { ok: true, title, text: text.slice(0, 200_000), finalUrl: res.url };
  } catch (e: any) {
    return { ok: false, title: '', text: '', error: e?.name === 'AbortError' ? '時間内に読めませんでした' : `読めませんでした：${e?.cause?.code ?? e?.message ?? '不明'}` };
  }
};
