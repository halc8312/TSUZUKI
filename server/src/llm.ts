import type { DB, Row } from './db.js';
import type { Vault } from './crypto.js';
import { builtinAdapters, type Adapter, type LLMRequest, type LLMResult, type ModelConn } from './adapters.js';
import { CAP_LABEL, missingCaps, PROVIDER_KINDS, ROLES, ROLE_IDS, type Cap, type Role, type ProviderKind } from './roles.js';
import { extractJson, id, now, parse, sleep, HttpError } from './util.js';

export class NotConnected extends Error {
  constructor(public role: Role, public reason: string) { super(reason); }
}
export class Aborted extends Error { constructor() { super('停止されました'); } }

export interface CallCtx { caseId?: string; signal?: AbortSignal; tried?: string[]; fallback?: boolean }

export class Llm {
  adapters: Record<string, Adapter> = { ...builtinAdapters };
  retryBaseMs = Number(process.env.TSUZUKI_RETRY_MS ?? 400);
  constructor(public db: DB, public vault: Vault) {}

  // ── 登録 ──
  providers(): Row[] { return this.db.all('SELECT * FROM providers ORDER BY created'); }
  modelRows(): Row[] {
    return this.db.all('SELECT m.*, p.kind, p.name AS provider_name FROM models m JOIN providers p ON p.id=m.provider_id ORDER BY m.verified_at');
  }
  modelCaps(m: Row): Cap[] { return parse<Cap[]>(m.caps, []); }

  conn(modelId: string): { conn: ModelConn; row: Row } {
    const row = this.db.get('SELECT m.*, p.kind, p.base_url, p.key_enc FROM models m JOIN providers p ON p.id=m.provider_id WHERE m.id=?', modelId);
    if (!row) throw new HttpError(404, 'モデルが見つかりません');
    return { row, conn: { kind: row.kind, baseUrl: row.base_url || PROVIDER_KINDS[row.kind as keyof typeof PROVIDER_KINDS]?.baseUrl || '', apiKey: this.vault.open(row.key_enc), modelName: row.model_name } };
  }

  addProvider(kind: ProviderKind, name: string, baseUrl: string, apiKey: string): string {
    const pid = id('p_');
    this.db.run('INSERT INTO providers(id,kind,name,base_url,key_enc,key_tail,created) VALUES(?,?,?,?,?,?,?)',
      pid, kind, name, baseUrl, this.vault.seal(apiKey), apiKey.slice(-4), now());
    return pid;
  }
  removeProvider(pid: string) {
    this.db.tx(() => {
      for (const m of this.db.all('SELECT id FROM models WHERE provider_id=?', pid)) this.removeModel(m.id);
      this.db.run('DELETE FROM providers WHERE id=?', pid);
    });
  }
  removeModel(mid: string) {
    this.db.run('DELETE FROM role_assign WHERE model_id=?', mid);
    this.db.run('DELETE FROM models WHERE id=?', mid);
  }

  /** 接続テスト。確かめられた能力だけを付ける */
  async probe(modelId: string, declared: Cap[] = []): Promise<{ caps: Cap[]; unconfirmed: Cap[]; error?: string }> {
    const { conn, row } = this.conn(modelId);
    const adapter = this.adapters[conn.kind];
    const caps: Cap[] = [], unconfirmed: Cap[] = [];
    let error: string | undefined;
    try {
      const t = await adapter(conn, { task: 'probe_text', prompt: '「ok」とだけ答えてください。', maxTokens: 20 });
      if (t.text.trim()) caps.push('text'); else unconfirmed.push('text');
    } catch (e: any) { error = e.message; unconfirmed.push('text'); }
    if (caps.includes('text')) {
      try {
        const r = await adapter(conn, { task: 'probe_json', prompt: '{"ok": true} というJSONを返してください。', json: true, maxTokens: 40 });
        const v = extractJson(r.text);
        if (v && typeof v === 'object') caps.push('json'); else unconfirmed.push('json');
      } catch { unconfirmed.push('json'); }
      if (PROVIDER_KINDS[conn.kind as keyof typeof PROVIDER_KINDS]?.nativeSearch || conn.kind === 'fake') {
        try {
          const r = await adapter(conn, { task: 'probe_search', prompt: '日本の首都について、出典のURLを付けて一行で答えてください。', search: true, maxTokens: 200 });
          if (r.sources.length > 0) caps.push('search'); else unconfirmed.push('search');
        } catch { unconfirmed.push('search'); }
      }
    }
    // 長い入力は実際に試すと高くつくため、本人の申告か提供元の既知の値による（確かめた能力とは区別する）
    const longKnown = ['openai', 'anthropic', 'gemini', 'deepseek', 'fake'].includes(conn.kind);
    if (caps.includes('text') && (longKnown || declared.includes('long'))) caps.push('long');
    this.db.run('UPDATE models SET caps=?, verified_at=?, note=? WHERE id=?', JSON.stringify(caps), now(),
      JSON.stringify({ unconfirmed, longDeclared: caps.includes('long') }), modelId);
    void row;
    return { caps, unconfirmed, error };
  }

  /** 空いている役割に、満たせるモデルを自動で割り当てる */
  autoAssign(modelId: string) {
    const m = this.db.get('SELECT * FROM models WHERE id=?', modelId);
    if (!m) return;
    const caps = this.modelCaps(m);
    for (const role of ROLE_IDS) {
      const cur = this.db.get('SELECT model_id FROM role_assign WHERE role=?', role);
      if (cur && this.db.get('SELECT 1 FROM models WHERE id=?', cur.model_id)) continue;
      if (missingCaps(role, caps).length === 0)
        this.db.run('INSERT INTO role_assign(role,model_id) VALUES(?,?) ON CONFLICT(role) DO UPDATE SET model_id=excluded.model_id', role, modelId);
    }
  }

  assign(role: Role, modelId: string | null) {
    if (!ROLES[role]) throw new HttpError(400, '役割が正しくありません');
    if (modelId === null) { this.db.run('DELETE FROM role_assign WHERE role=?', role); return; }
    const m = this.db.get('SELECT * FROM models WHERE id=?', modelId);
    if (!m) throw new HttpError(404, 'モデルが見つかりません');
    const miss = missingCaps(role, this.modelCaps(m));
    if (miss.length) throw new HttpError(400, `${miss.map(c => CAP_LABEL[c]).join('・')}がありません`);
    this.db.run('INSERT INTO role_assign(role,model_id) VALUES(?,?) ON CONFLICT(role) DO UPDATE SET model_id=excluded.model_id', role, modelId);
  }

  /** 役割ごとの選択欄用：選べるか、選べないなら足りない能力 */
  roleView(caseOverride?: Record<string, string>) {
    const models = this.modelRows();
    return ROLE_IDS.map(role => {
      const g = this.db.get('SELECT model_id FROM role_assign WHERE role=?', role)?.model_id ?? null;
      return {
        role, label: ROLES[role].label, use: ROLES[role].use, needs: ROLES[role].needs,
        assigned: g, override: caseOverride?.[role] ?? null,
        connected: !!this.resolve(role, caseOverride),
        options: models.map(m => {
          const miss = missingCaps(role, this.modelCaps(m));
          return { modelId: m.id, label: m.label, selectable: miss.length === 0, reason: miss.length ? `${miss.map(c => CAP_LABEL[c]).join('・')}がありません` : null };
        }),
      };
    });
  }

  resolve(role: Role, caseOverride?: Record<string, string>): Row | null {
    const ov = caseOverride?.[role];
    if (ov) { const m = this.db.get('SELECT * FROM models WHERE id=?', ov); if (m && !missingCaps(role, this.modelCaps(m)).length) return m; }
    const a = this.db.get('SELECT model_id FROM role_assign WHERE role=?', role);
    if (!a) return null;
    return this.db.get('SELECT * FROM models WHERE id=?', a.model_id) ?? null;
  }

  caseOverride(caseId?: string): Record<string, string> | undefined {
    if (!caseId) return undefined;
    const c = this.db.get('SELECT settings FROM cases WHERE id=?', caseId);
    return parse(c?.settings, {} as any).models;
  }

  // ── 呼び出し ──
  async call(role: Role, req: LLMRequest, ctx: CallCtx = {}): Promise<LLMResult> {
    const ov = this.caseOverride(ctx.caseId);
    const first = this.resolve(role, ov);
    if (!first) throw new NotConnected(role, role === 'research'
      ? '検索できるモデルが登録されていません。本人が渡した資料だけで進めます'
      : `「${ROLES[role].label}」に使えるモデルがつながっていません`);
    const candidates = [first];
    if (ctx.fallback) {
      for (const m of this.modelRows()) if (m.id !== first.id && !missingCaps(role, this.modelCaps(m)).length) candidates.push(m);
    }
    let lastErr: any;
    for (const m of candidates) {
      const { conn } = this.conn(m.id);
      for (let attempt = 0; attempt < 3; attempt++) {
        if (ctx.signal?.aborted) throw new Aborted();
        try {
          const res = await this.adapters[conn.kind](conn, { ...req, signal: ctx.signal });
          this.recordUsage(ctx.caseId, m, role, res);
          return res;
        } catch (e: any) {
          if (ctx.signal?.aborted || e?.name === 'AbortError') throw new Aborted();
          lastErr = e;
          const st = e instanceof HttpError ? e.status : 0;
          const retryable = st === 0 || st === 429 || st >= 500;
          ctx.tried?.push(`${m.label}（${attempt + 1}回目）：${String(e.message).slice(0, 80)}`);
          if (!retryable) break;
          await sleep(this.retryBaseMs * 2 ** attempt);
        }
      }
      if (candidates.length > 1 && m !== candidates[candidates.length - 1]) ctx.tried?.push(`別のモデルに切り替え`);
    }
    throw lastErr ?? new Error('AI呼び出しに失敗しました');
  }

  async callJson<T = any>(role: Role, req: LLMRequest, ctx: CallCtx = {}): Promise<T> {
    let res = await this.call(role, { ...req, json: true }, ctx);
    try { return extractJson<T>(res.text); } catch {
      ctx.tried?.push('返答の形式が崩れたため、形式を指定し直して再試行');
      res = await this.call(role, { ...req, json: true, prompt: req.prompt + '\n\n（前回はJSONとして読めませんでした。JSONだけを返してください）' }, ctx);
      return extractJson<T>(res.text);
    }
  }

  private recordUsage(caseId: string | undefined, m: Row, role: Role, res: LLMResult) {
    const known = m.price_in != null && m.price_out != null;
    const cost = known ? (res.inTokens * m.price_in + res.outTokens * m.price_out) / 1e6 : 0;
    this.db.run('INSERT INTO usage(id,at,case_id,model_id,role,in_tokens,out_tokens,cost,cost_known) VALUES(?,?,?,?,?,?,?,?,?)',
      id('u_'), now(), caseId ?? null, m.id, role, res.inTokens, res.outTokens, cost, known ? 1 : 0);
  }

  /** 利用量：実績・不明分。見積りは過去の実績がある場合だけ */
  usageSummary(caseId?: string) {
    const rows = caseId ? this.db.all('SELECT * FROM usage WHERE case_id=?', caseId) : this.db.all('SELECT * FROM usage');
    let inT = 0, outT = 0, cost = 0, unknown = 0;
    for (const r of rows) { inT += r.in_tokens; outT += r.out_tokens; if (r.cost_known) cost += r.cost; else unknown++; }
    return { calls: rows.length, inTokens: inT, outTokens: outT, cost: unknown === rows.length && rows.length > 0 ? null : cost, unknownCalls: unknown };
  }
}
