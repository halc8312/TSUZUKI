import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { randomBytes } from 'node:crypto';
import { App } from './app.js';
import { HttpError, id, now, parse, sha256 } from './util.js';
import { NotConnected } from './llm.js';
import { listModels } from './adapters.js';
import { PROVIDER_KINDS, ROLES, type Cap, type ProviderKind, type Role } from './roles.js';
import { STATE_LABEL, type State } from './cases.js';
import { search } from './search.js';
import { KIND_LABEL } from './delegation.js';

const EXAMPLES = ['個人向けノートアプリを5つ比べて、1つ推して', '月末までにノートアプリを乗り換えたい', '半年で資格の勉強を終えたい'];

export function pairingCode(app: App): string {
  const code = String(Math.floor(100000 + Math.random() * 900000));
  app.db.run('INSERT INTO pairing(code,expires,used) VALUES(?,?,0)', sha256(code), now() + 15 * 60 * 1000);
  return code;
}

export function buildServer(app: App): FastifyInstance {
  const srv = Fastify({ logger: false, bodyLimit: 8 * 1024 * 1024 });
  const db = app.db;

  srv.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.message });
    if (err instanceof NotConnected) return reply.status(409).send({ error: err.message, notConnected: true, role: err.role });
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    return reply.status(status).send({ error: status === 500 ? `サーバーでエラーが起きました：${err.message}` : err.message });
  });

  // ── 認証：ペアリングした端末だけ ──
  const PUBLIC = [/^\/api\/health$/, /^\/api\/pair$/, /^\/api\/hooks\/signal\//];
  srv.addHook('onRequest', async (req, reply) => {
    const path = req.url.split('?')[0];
    if (!path.startsWith('/api/') || PUBLIC.some(r => r.test(path))) return;
    const auth = req.headers.authorization ?? '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : (req.query as any)?.token;
    const d = token ? db.get('SELECT * FROM devices WHERE token_hash=? AND revoked=0', sha256(token)) : undefined;
    if (!d) return reply.status(401).send({ error: '端末がつながっていません。もう一度ペアリングしてください' });
    (req as any).device = d;
  });

  const body = (req: FastifyRequest) => (req.body ?? {}) as any;
  const p = (req: FastifyRequest, k: string) => (req.params as any)[k] as string;

  srv.get('/api/health', async () => ({ ok: true, at: now() }));
  srv.post('/api/pair', async (req) => {
    const { code, name, apnsToken } = body(req);
    const row = db.get('SELECT * FROM pairing WHERE code=? AND used=0 AND expires>?', sha256(String(code ?? '')), now());
    if (!row) throw new HttpError(403, 'ペアリングコードが正しくないか、期限が切れています');
    db.run('UPDATE pairing SET used=1 WHERE code=?', row.code);
    const token = randomBytes(32).toString('base64url');
    db.run('INSERT INTO devices(id,token_hash,name,apns_token,created) VALUES(?,?,?,?,?)', id('d_'), sha256(token), name ?? 'iPhone', apnsToken ?? null, now());
    return { token };
  });
  srv.put('/api/device', async (req) => { db.run('UPDATE devices SET apns_token=? WHERE id=?', body(req).apnsToken ?? null, (req as any).device.id); return { ok: true }; });
  srv.get('/api/devices', async () => db.all('SELECT id,name,created,revoked FROM devices'));
  srv.delete('/api/devices/:id', async (req) => { db.run('UPDATE devices SET revoked=1 WHERE id=?', p(req, 'id')); return { ok: true }; });

  // ── 接続先（AI提供元・モデル・役割） ──
  const connectionsView = () => ({
    kinds: Object.entries(PROVIDER_KINDS).map(([k, v]) => ({ id: k, label: v.label, defaultBaseUrl: v.baseUrl, nativeSearch: v.nativeSearch })),
    providers: app.llm.providers().map(pr => ({
      id: pr.id, kind: pr.kind, name: pr.name, baseUrl: pr.base_url, keyTail: pr.key_tail,
      models: app.llm.modelRows().filter(m => m.provider_id === pr.id).map(m => ({ id: m.id, name: m.model_name, label: m.label, caps: app.llm.modelCaps(m), note: parse(m.note, null), priceIn: m.price_in, priceOut: m.price_out, verifiedAt: m.verified_at })),
    })),
    roles: app.llm.roleView(),
    usage: app.llm.usageSummary(),
    apns: { configured: app.notifier.apnsConfigured(), text: app.notifier.apnsConfigured() ? null : '通知はまだつながっていません。サーバーに通知の鍵を設定すると届きます' },
    connectors: app.actions.connectorStatus(),
  });
  srv.get('/api/connections', async () => connectionsView());
  srv.post('/api/providers', async (req) => {
    const b = body(req) as { kind: ProviderKind; name?: string; baseUrl?: string; apiKey: string };
    if (!b.kind || !(b.kind in PROVIDER_KINDS) && b.kind !== 'fake') throw new HttpError(400, '提供元の種類が正しくありません');
    if (!b.apiKey) throw new HttpError(400, 'APIキーを入れてください');
    if (b.kind === 'custom' && !b.baseUrl) throw new HttpError(400, '任意のモデルには接続URLが必要です');
    const base = b.baseUrl || (PROVIDER_KINDS as any)[b.kind]?.baseUrl || '';
    const pid = app.llm.addProvider(b.kind, b.name || (PROVIDER_KINDS as any)[b.kind]?.label || b.kind, base, b.apiKey);
    const available = await listModels(b.kind, base, b.apiKey);
    return { providerId: pid, available };
  });
  srv.get('/api/providers/:id/available', async (req) => {
    const pr = db.get('SELECT * FROM providers WHERE id=?', p(req, 'id'));
    if (!pr) throw new HttpError(404, '接続先が見つかりません');
    return { available: await listModels(pr.kind, pr.base_url, app.vault.open(pr.key_enc)) };
  });
  srv.post('/api/providers/:id/models', async (req) => {
    const b = body(req) as { modelName: string; label?: string; priceIn?: number; priceOut?: number; declared?: Cap[] };
    const pr = db.get('SELECT * FROM providers WHERE id=?', p(req, 'id'));
    if (!pr) throw new HttpError(404, '接続先が見つかりません');
    if (!b.modelName) throw new HttpError(400, 'モデル名を入れてください');
    const mid = id('md_');
    db.run('INSERT INTO models(id,provider_id,model_name,label,caps,price_in,price_out,verified_at) VALUES(?,?,?,?,?,?,?,NULL)', mid, pr.id, b.modelName, b.label || b.modelName, '[]', b.priceIn ?? null, b.priceOut ?? null);
    const r = await app.llm.probe(mid, b.declared ?? []);
    if (r.caps.length) app.llm.autoAssign(mid);
    return { modelId: mid, ...r, roles: app.llm.roleView() };
  });
  srv.post('/api/models/:id/probe', async (req) => { const r = await app.llm.probe(p(req, 'id'), body(req).declared ?? []); app.llm.autoAssign(p(req, 'id')); return r; });
  srv.delete('/api/providers/:id', async (req) => { app.llm.removeProvider(p(req, 'id')); return { ok: true }; });
  srv.delete('/api/models/:id', async (req) => { app.llm.removeModel(p(req, 'id')); return { ok: true }; });
  srv.put('/api/roles/:role', async (req) => { app.llm.assign(p(req, 'role') as Role, body(req).modelId ?? null); return { roles: app.llm.roleView() }; });

  // ── ホーム ──
  srv.get('/api/home', async () => {
    const all = db.all('SELECT * FROM cases');
    const yourTurn = all.filter(c => c.state === 'your_turn').map(c => {
      const prop = app.proactive.open(c.id)[0];
      const q = app.cases.events(c.id).filter(e => e.type === 'question' && !e.body.answered).pop();
      return { kind: 'case', caseId: c.id, title: c.title, line: q?.body.q ?? c.state_reason ?? prop?.title ?? '', prepared: prop?.prepared ? prop.preparedNote ?? '用意してあります' : null, proposalTitle: prop?.title ?? null };
    });
    const pendingActions = db.all(`SELECT * FROM actions WHERE state IN ('pending','unknown') ORDER BY created`).map(a => ({ kind: 'action', caseId: a.case_id, title: app.cases.row(a.case_id).title, line: `${app.actions.connectors[a.kind]?.label ?? a.kind}：${a.summary}（${a.state === 'unknown' ? '結果不明' : '確認待ち'}）`, actionId: a.id }));
    const active = all.filter(c => ['running', 'stopped', 'sleeping', 'preparing'].includes(c.state)).sort((a, b) => b.updated - a.updated);
    const line = (c: any) => c.state === 'running' ? (app.cases.progress(c.id).line || '調べています') : c.state === 'stopped' ? '止めています' : c.state === 'sleeping' ? `寝かせ中 ${wakeLabel(c)}` : '条件を確かめています';
    const changes = db.all(`SELECT e.*, c.title FROM events e JOIN cases c ON c.id=e.case_id WHERE e.type IN ('change_note','adopted','woke') AND e.at>? ORDER BY e.at DESC LIMIT 10`, now() - 7 * 86400000)
      .map(e => ({ caseId: e.case_id, title: e.title, at: e.at, type: e.type, text: parse<any>(e.body, {}).text ?? parse<any>(e.body, {}).title ?? '', items: parse<any>(e.body, {}).items ?? [] }));
    const tpls = app.templates.list();
    const providers = db.get('SELECT COUNT(*) AS n FROM models')!.n as number;
    return {
      firstRun: all.length === 0, examples: all.length === 0 ? EXAMPLES : [],
      setup: providers === 0 ? 'AIがつながっていません。設定の「接続先」でAPIキーを入れてください' : null,
      yourTurn: [...yourTurn, ...pendingActions],
      active: active.slice(0, 5).map(c => ({ caseId: c.id, title: c.title, state: c.state, stateLabel: STATE_LABEL[c.state as State], line: line(c) })),
      activeTotal: active.length, changes,
      favorites: tpls.length ? { templates: tpls.filter(t => !t.isPanel).slice(0, 4), panels: tpls.filter(t => t.isPanel) } : null,
    };
  });
  const wakeLabel = (c: any) => { const w = parse<any>(c.wake, null); return w?.until ? `${new Date(w.until).toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' })}まで` : w?.text ?? ''; };

  // ── 依頼 ──
  srv.post('/api/intake', async (req) => {
    const b = body(req);
    if (!String(b.text ?? '').trim()) throw new HttpError(400, '依頼を入れてください');
    const r = await app.runner.intake(String(b.text), { forceCase: b.forceCase, size: b.size, materials: b.materials });
    if (r.kind === 'case' && b.start !== false) {
      const st = app.cases.row(r.caseId).state;
      if (st === 'preparing') app.runner.start(r.caseId);
    }
    return r;
  });
  srv.get('/api/cases', async (req) => {
    const q = (req.query as any) ?? {};
    const rows = db.all('SELECT * FROM cases ORDER BY updated DESC').filter(c => q.shelved === '1' ? true : c.state !== 'shelved');
    return rows.map(c => ({ id: c.id, title: c.title, state: c.state, stateLabel: STATE_LABEL[c.state as State], updatedAt: c.updated, conditionLine: app.cases.view(c.id).conditionLine }));
  });

  const banner = (c: ReturnType<typeof app.cases.view>) => {
    const open = app.cases.events(c.id).filter(e => e.type === 'question' && !e.body.answered).pop();
    switch (c.state) {
      case 'preparing': return { text: '条件を確かめています', buttons: ['このまま始める'] };
      case 'running': return { text: `調べています${c.progress.total ? `：${c.progress.total}件中${c.progress.done}件` : ''}`, buttons: ['止める'] };
      case 'your_turn': return { text: open?.body.q ?? c.stateReason ?? '', buttons: open?.body.options ?? ['任せる', 'あとで'], qid: open?.body.qid ?? null };
      case 'stopped': return { text: c.stateReason ?? '', detail: c.resume, buttons: ['つづきから再開', '条件を変えて再開', 'ここまでで終える'] };
      case 'sleeping': return { text: wakeLabelOf(c), buttons: ['今すぐ起こす'] };
      case 'complete': case 'partial': return { text: c.state === 'complete' ? '完成' : '一部完成', buttons: ['次の一手'] };
      case 'failed': return { text: c.stateReason ?? 'できませんでした', buttons: ['範囲を変える', '別の方法', '終える'] };
      default: return { text: '', buttons: ['取り出す'] };
    }
  };
  const wakeLabelOf = (c: any) => { const w = c.wake; return w?.until ? `${new Date(w.until).toLocaleDateString('ja-JP', { month: 'long', day: 'numeric' })}まで寝かせています` : `起こす条件：${w?.text ?? w?.event ?? ''}`; };

  srv.get('/api/cases/:id', async (req) => {
    const cid = p(req, 'id');
    const open = (req.query as any)?.open === '1';
    const welcome = open ? app.longrun.welcomeBack(cid) : { show: false };
    if (open) app.longrun.opened(cid);
    const v = app.cases.view(cid);
    return {
      case: v, banner: banner(v), welcome, events: app.cases.events(cid), proposals: app.proactive.open(cid),
      artifacts: app.artifacts.list(cid), materials: materialsView(cid), memory: app.memory.effective(cid), actions: app.actions.list(cid),
      reads: app.reads.forCase(cid), milestones: app.longrun.milestoneStatus(cid), delegation: app.delegation.view(cid), models: app.llm.roleView(app.llm.caseOverride(cid)),
      estimate: app.estimate.forCase(cid), usage: app.llm.usageSummary(cid),
    };
  });
  const materialsView = (cid: string) => db.all('SELECT * FROM materials WHERE case_id=? ORDER BY fetched_at', cid).map(m => ({
    id: m.id, kind: m.kind, title: m.title, url: m.url, source: m.source, excluded: !!m.excluded, status: m.status, error: m.error, fetchedAt: m.fetched_at,
    usedIn: db.all('SELECT DISTINCT subject_id, aspect_id FROM evidences WHERE material_id=?', m.id).length,
  }));

  // ── 案件の操作 ──
  srv.post('/api/cases/:id/start', async (req) => { app.runner.start(p(req, 'id')); return { ok: true }; });
  srv.post('/api/cases/:id/stop', async (req) => { app.runner.stop(p(req, 'id')); return { ok: true }; });
  srv.post('/api/cases/:id/resume', async (req) => { app.runner.resume(p(req, 'id')); return { ok: true }; });
  srv.post('/api/cases/:id/finish', async (req) => { app.runner.finishHere(p(req, 'id')); return { ok: true }; });
  srv.post('/api/cases/:id/retry', async (req) => {          // できなかった：範囲を変えて／別の方法で、もう一度
    const cid = p(req, 'id'); const c = app.cases.row(cid);
    if (!['failed', 'partial', 'complete', 'your_turn'].includes(c.state)) throw new HttpError(409, 'この状態ではやり直せません');
    db.run(`UPDATE subjects SET status='pending' WHERE case_id=? AND excluded=0 AND status IN ('unreadable','no_source')`, cid);
    app.runner.start(cid); return { ok: true };
  });
  srv.post('/api/cases/:id/shelve', async (req) => { const cid = p(req, 'id'); app.runner.stop(cid); app.cases.setState(cid, 'shelved'); return { ok: true }; });
  srv.post('/api/cases/:id/unshelve', async (req) => {
    const cid = p(req, 'id'); const c = app.cases.row(cid);
    if (c.state !== 'shelved') throw new HttpError(409, 'しまった案件だけ取り出せます');
    app.cases.setState(cid, (c.prev_state && c.prev_state !== 'shelved' ? c.prev_state : 'partial') as State); return { ok: true };
  });
  srv.post('/api/cases/:id/instruct', async (req) => app.runner.instruct(p(req, 'id'), String(body(req).text ?? ''), { mode: body(req).mode }));
  srv.post('/api/cases/:id/answer', async (req) => { await app.runner.answer(p(req, 'id'), body(req).qid, body(req).choice); return { ok: true }; });
  srv.post('/api/cases/:id/delegate', async (req) => {      // あなたの番：「任せる」＝仮置きのまま進める
    const cid = p(req, 'id'); const c = app.cases.row(cid);
    if (c.state !== 'your_turn') throw new HttpError(409, 'あなたの番ではありません');
    for (const e of app.cases.events(cid).filter(x => x.type === 'question' && !x.body.answered)) db.run('UPDATE events SET body=? WHERE id=?', JSON.stringify({ ...e.body, answered: true, answer: e.body.assumed ?? '任せる' }), e.id);
    app.cases.setState(cid, 'running', '任されました'); app.runner.start(cid); return { ok: true };
  });
  srv.post('/api/cases/:id/limit/:choice', async (req) => {  // C-6
    const cid = p(req, 'id'), choice = p(req, 'choice');
    if (choice === 'continue') { const s = app.cases.settings(cid); s.limitOverride = true; app.cases.setSettings(cid, s); app.cases.setState(cid, 'running'); app.runner.start(cid); }
    else if (choice === 'stop') { app.cases.setState(cid, 'stopped', '利用の目安に近づいたため止めました'); db.run('UPDATE cases SET resume=? WHERE id=?', JSON.stringify(app.runner.resumeInfo(cid)), cid); }
    else if (choice !== 'narrow') throw new HttpError(400, '選択が正しくありません');
    return { ok: true };
  });
  srv.get('/api/cases/:id/estimate', async (req) => app.estimate.forCase(p(req, 'id')));
  srv.post('/api/cases/:id/sleep', async (req) => app.longrun.sleep(p(req, 'id'), body(req)));
  srv.post('/api/cases/:id/wake', async (req) => { await app.longrun.wake(p(req, 'id'), '本人が起こしました'); return { ok: true }; });
  srv.post('/api/hooks/signal/:token', async (req) => { await app.longrun.signal(p(req, 'token')); return { ok: true }; });
  srv.post('/api/cases/:id/tracking', async (req) => { app.tracker.setTracking(p(req, 'id'), !!body(req).on); return { ok: true }; });
  srv.post('/api/cases/:id/tracking/check', async (req) => app.tracker.check(p(req, 'id')));
  srv.post('/api/cases/:id/conditions/:cid', async (req) => { app.longrun.setConditionDone(p(req, 'id'), p(req, 'cid'), !!body(req).done); return { ok: true }; });
  srv.put('/api/cases/:id/goal', async (req) => {
    const cid = p(req, 'id'); const g = body(req).goal;
    if (!g || typeof g.purpose !== 'string') throw new HttpError(400, '目標札の形が正しくありません');
    const cur = app.cases.goal(cid);
    app.cases.updateGoal(cid, { ...cur, ...g, decision: cur.decision }, 'user', body(req).summary ?? '目標札を直した');
    return app.cases.view(cid);
  });
  srv.get('/api/cases/:id/goal/history', async (req) => app.cases.goalHistory(p(req, 'id')));
  srv.post('/api/cases/:id/goal/undo', async (req) => { app.cases.undoGoal(p(req, 'id'), body(req).historyId); return app.cases.view(p(req, 'id')); });
  srv.post('/api/ripple/:id/undo', async (req) => ({ caseId: app.runner.undoRipple(p(req, 'id')) }));
  srv.post('/api/cases/:id/targets', async (req) => {      // 対象・観点の追加と除外（R-1）
    const cid = p(req, 'id'); const b = body(req);
    const r = app.runner.applyChange(cid, { add_subjects: b.addSubjects, remove_subjects: b.removeSubjects, add_aspects: b.addAspects, remove_aspects: b.removeAspects }, '対象・観点の変更');
    if (r.changed && ['complete', 'partial', 'failed', 'stopped', 'your_turn'].includes(app.cases.row(cid).state)) { app.cases.setState(cid, 'running'); }
    if (r.changed) app.runner.start(cid);
    return r;
  });
  srv.put('/api/cases/:id/models', async (req) => {          // この目標のAI：役割ごとの上書き
    const cid = p(req, 'id'); const s = app.cases.settings(cid); s.models = body(req).models ?? {};
    for (const [role, mid] of Object.entries<string>(s.models)) {
      const m = db.get('SELECT * FROM models WHERE id=?', mid);
      if (!m) throw new HttpError(404, 'モデルが見つかりません');
      app.llm.assign; // 能力の不足は resolve が無視するが、画面では選べない
      if ((ROLES[role as Role]?.needs ?? []).some(n => !app.llm.modelCaps(m).includes(n))) throw new HttpError(400, `「${ROLES[role as Role].label}」に使えないモデルです`);
    }
    app.cases.setSettings(cid, s); return { roles: app.llm.roleView(s.models) };
  });
  srv.put('/api/cases/:id/delegation', async (req) => { app.delegation.setCaseOverride(p(req, 'id'), body(req).override ?? {}); return app.delegation.view(p(req, 'id')); });
  srv.patch('/api/cases/:id/delegation', async (req) => { app.delegation.patchCaseOverride(p(req, 'id'), body(req)); return app.delegation.view(p(req, 'id')); });

  // ── 資料 ──
  srv.post('/api/cases/:id/materials', async (req) => {
    const cid = p(req, 'id'); const b = body(req); app.cases.row(cid);
    const m = b.url ? await app.research.ingestUrl(cid, b.url, 'user', b.title) : app.research.addText(cid, b.title ?? '資料', String(b.text ?? ''));
    app.reads.log(cid, b.url ? 'web' : 'files', b.title ?? b.url ?? '資料');
    return materialsView(cid).find(x => x.id === m.id);
  });
  srv.patch('/api/materials/:id', async (req) => {            // 除外すると、根拠にした箇所に「根拠が外れました」が付く（R-5）
    const m = db.get('SELECT * FROM materials WHERE id=?', p(req, 'id'));
    if (!m) throw new HttpError(404, '資料が見つかりません');
    db.run('UPDATE materials SET excluded=? WHERE id=?', body(req).excluded ? 1 : 0, m.id);
    app.research.recomputeCase(m.case_id);
    app.artifacts.snapshotTable(m.case_id, 'user', body(req).excluded ? '資料を除外' : '資料を戻した');
    return { ok: true };
  });

  // ── 成果物・根拠 ──
  srv.get('/api/cases/:id/artifacts', async (req) => app.artifacts.list(p(req, 'id')));
  srv.get('/api/artifacts/:id', async (req) => app.artifacts.render(p(req, 'id')));
  srv.get('/api/artifacts/:id/versions', async (req) => app.artifacts.versions(p(req, 'id')));
  srv.post('/api/artifacts/:id/revert', async (req) => ({ version: app.artifacts.revert(p(req, 'id'), Number(body(req).n)) }));
  srv.patch('/api/artifacts/:id/blocks/:bid', async (req) => { app.artifacts.userEditBlock(p(req, 'id'), p(req, 'bid'), String(body(req).text ?? '')); return app.artifacts.render(p(req, 'id')); });
  srv.post('/api/artifacts/:id/blocks', async (req) => ({ blockId: app.artifacts.userAddBlock(p(req, 'id'), body(req).after ?? null, body(req).kind ?? 'p', String(body(req).text ?? '')) }));
  srv.delete('/api/artifacts/:id/blocks/:bid', async (req) => { app.artifacts.userDeleteBlock(p(req, 'id'), p(req, 'bid')); return { ok: true }; });
  srv.get('/api/artifacts/:id/changes', async (req) => app.artifacts.changes(p(req, 'id')));
  srv.post('/api/artifacts/:id/changes/resolve', async (req) => { app.artifacts.resolveChange(p(req, 'id'), body(req).change, body(req).decision); return app.artifacts.changes(p(req, 'id')); });
  srv.patch('/api/cells/:id', async (req) => { app.artifacts.userSetCell(p(req, 'id'), String(body(req).value ?? '')); return app.research.evidenceCard(p(req, 'id')); });
  srv.get('/api/cells/:id/evidence', async (req) => { const r = app.research.evidenceCard(p(req, 'id')); if (!r) throw new HttpError(404, 'セルが見つかりません'); return r; });
  srv.post('/api/cells/:id/choose', async (req) => { app.artifacts.chooseEvidence(p(req, 'id'), body(req).evidenceId ?? null); return app.research.evidenceCard(p(req, 'id')); });
  srv.post('/api/artifacts/:id/point', async (req) => app.runner.point(p(req, 'id'), body(req)));
  srv.post('/api/artifacts/:id/derive', async (req) => app.artifacts.summary(await app.derive.create(p(req, 'id'), body(req).form)));
  srv.post('/api/artifacts/:id/sync', async (req) => app.derive.sync(p(req, 'id'), body(req).indexes));
  srv.get('/api/artifacts/:id/stale', async (req) => app.derive.stale(app.artifacts.get(p(req, 'id'))));

  // ── 提案 ──
  srv.post('/api/proposals/:id/take', async (req) => app.proactive.take(p(req, 'id')));
  srv.post('/api/proposals/:id/later', async (req) => { app.proactive.later(p(req, 'id')); return { ok: true }; });
  srv.post('/api/proposals/:id/dismiss', async (req) => app.proactive.dismiss(p(req, 'id')));
  srv.post('/api/proposals/:id/reduce', async (req) => app.proactive.reduce(p(req, 'id')));
  srv.post('/api/proposals/:id/off-here', async (req) => { app.proactive.offHere(p(req, 'id')); return { ok: true }; });
  srv.post('/api/proposals/:id/handoff', async (req) => ({ result: await app.proactive.answerHandoff(p(req, 'id'), body(req).choice) }));
  srv.get('/api/kinds', async () => Object.entries(KIND_LABEL).map(([k, v]) => ({ id: k, label: v })));

  // ── 覚え書き ──
  srv.get('/api/memory', async () => app.memory.list());
  srv.post('/api/memory', async (req) => app.memory.view(app.memory.add(body(req).scope === 'always' ? 'always' : 'case', body(req).caseId ?? null, String(body(req).text ?? ''), 'user')));
  srv.patch('/api/memory/:id', async (req) => { app.memory.patch(p(req, 'id'), body(req)); return app.memory.list(); });
  srv.delete('/api/memory/:id', async (req) => { app.memory.remove(p(req, 'id')); return app.memory.list(); });

  // ── 任せ方・通知・利用の目安 ──
  srv.get('/api/delegation', async (req) => app.delegation.view((req.query as any)?.caseId));
  srv.put('/api/delegation/preset', async (req) => { app.delegation.setPreset(body(req).preset); return app.delegation.view(); });
  srv.patch('/api/delegation', async (req) => { app.delegation.patch(body(req)); return app.delegation.view(); });
  srv.get('/api/settings', async () => ({ quiet: db.pref('quiet', null), usageLimit: app.estimate.limit().tokens }));
  srv.put('/api/settings/quiet', async (req) => { db.setPref('quiet', body(req).quiet ?? null); return { ok: true }; });
  srv.put('/api/settings/usage-limit', async (req) => { app.estimate.setLimit(body(req).tokens ?? null); return { ok: true }; });
  srv.get('/api/notifications', async () => app.notifier.list());
  srv.post('/api/notifications/:id/later', async (req) => { db.run(`UPDATE notifications SET status='later' WHERE id=?`, p(req, 'id')); return { ok: true }; });
  srv.get('/api/search', async (req) => search(app, String((req.query as any)?.q ?? '')));
  srv.get('/api/cases/:id/reads', async (req) => app.reads.forCase(p(req, 'id')));

  // ── 外への行動 ──
  srv.post('/api/cases/:id/actions', async (req) => { const b = body(req); return app.actions.create(p(req, 'id'), b.kind, b.target ?? '', b.summary ?? '', b.body ?? {}); });
  srv.post('/api/cases/:id/actions/propose', async (req) => app.actions.proposeNext(p(req, 'id')));
  srv.patch('/api/actions/:id', async (req) => app.actions.edit(p(req, 'id'), body(req)));
  srv.post('/api/actions/:id/execute', async (req) => app.actions.execute(p(req, 'id')));
  srv.post('/api/actions/:id/resolve', async (req) => app.actions.resolveUnknown(p(req, 'id'), body(req).choice));
  srv.post('/api/actions/:id/undo', async (req) => app.actions.undo(p(req, 'id')));
  srv.post('/api/actions/:id/drop', async (req) => { app.actions.drop(p(req, 'id')); return { ok: true }; });
  srv.get('/api/grants', async () => app.actions.grants());
  srv.post('/api/grants', async (req) => { app.actions.grant(body(req).kind, body(req).target); return app.actions.grants(); });
  srv.delete('/api/grants/:id', async (req) => { app.actions.revoke(p(req, 'id')); return app.actions.grants(); });
  srv.get('/api/tasks', async () => db.all('SELECT * FROM tasks ORDER BY created DESC'));

  // ── 型・パネル・見本 ──
  srv.get('/api/templates', async () => app.templates.list());
  srv.post('/api/cases/:id/template/preview', async (req) => app.templates.preview(p(req, 'id')));
  srv.post('/api/cases/:id/template', async (req) => app.templates.view(await app.templates.save(p(req, 'id'), String(body(req).name ?? '型'), body(req).spec)));
  srv.patch('/api/templates/:id', async (req) => app.templates.patch(p(req, 'id'), body(req)));
  srv.delete('/api/templates/:id', async (req) => { app.templates.remove(p(req, 'id')); return { ok: true }; });
  srv.post('/api/templates/:id/start', async (req) => {
    const cid = await app.templates.fromTemplate(p(req, 'id'), body(req));
    app.cases.setState(cid, 'running'); app.runner.start(cid); return { caseId: cid };
  });
  srv.post('/api/templates/:id/panel', async (req) => app.templates.makePanel(p(req, 'id')));
  srv.delete('/api/templates/:id/panel', async (req) => { app.templates.removePanel(p(req, 'id')); return { ok: true }; });
  srv.get('/api/panels', async () => app.templates.panels());
  srv.get('/api/panels/:id', async (req) => app.templates.panelView(p(req, 'id')));
  srv.post('/api/panels/:id/run', async (req) => ({ caseId: await app.templates.runPanel(p(req, 'id'), body(req)) }));
  srv.post('/api/panels/:id/edit', async (req) => app.templates.editPanel(p(req, 'id'), String(body(req).text ?? '')));
  srv.get('/api/exemplars', async () => app.templates.exemplars());
  srv.post('/api/exemplars', async (req) => { const e = app.templates.saveExemplar(body(req).artifactId, body(req).blockIds ?? [], String(body(req).name ?? '見本')); return { id: e.id }; });
  srv.delete('/api/exemplars/:id', async (req) => { app.templates.removeExemplar(p(req, 'id')); return { ok: true }; });
  srv.post('/api/cases/:id/exemplars', async (req) => { app.templates.useExemplar(p(req, 'id'), body(req).id, body(req).on !== false); return { ok: true }; });

  // ── 画面への即時配信（SSE） ──
  srv.get('/api/stream', (req, reply) => {
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    reply.raw.write(': hello\n\n');
    const off = app.bus.subscribe(e => reply.raw.write(`data: ${JSON.stringify(e)}\n\n`));
    const ka = setInterval(() => reply.raw.write(': ka\n\n'), 20000);
    req.raw.on('close', () => { off(); clearInterval(ka); });
    return reply;
  });

  return srv;
}
