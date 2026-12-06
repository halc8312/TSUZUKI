import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness, waitCase, SUBJECTS, PAGES, type Harness } from './fake.js';

const mkTemplate = async (h: Harness) => {
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  const pv = await h.req('POST', `/api/cases/${caseId}/template/preview`);
  const t = await h.req('POST', `/api/cases/${caseId}/template`, { name: '比較の型', spec: pv.spec });
  return { caseId, t };
};

test('T-4：型を4回使ったら、パネル化を一度だけ提案する', async () => {
  const h = await harness();
  const { t } = await mkTemplate(h);
  const offers: any[] = [];
  const ids: string[] = [];
  for (let i = 0; i < 6; i++) {
    const r = await h.req('POST', `/api/templates/${t.id}/start`, { topic: `題材${i}`, subjects: ['甲'] });
    ids.push(r.caseId);
    await waitCase(h, r.caseId);
  }
  for (const c of ids) offers.push(...(await h.req('GET', `/api/cases/${c}`)).events.filter((e: any) => e.type === 'panel_offer'));
  assert.equal(offers.length, 1, '一度だけ');
  assert.equal(ids.indexOf(ids.find(async () => false) ?? ids[0]), 0);
  const first = (await h.req('GET', `/api/cases/${ids[3]}`)).events.some((e: any) => e.type === 'panel_offer');
  assert.equal(first, true, '4回目に出る');
  h.close();
});

test('T-5/T-6：パネルは一画面に入力欄・前回の結果・今回の結果。言葉で項目を足せる。外しても案件は残る', async () => {
  const h = await harness();
  const { t } = await mkTemplate(h);
  const p = await h.req('POST', `/api/templates/${t.id}/panel`);
  assert.equal(p.isPanel, true);
  assert.deepEqual(p.panelSpec.fields.map((f: any) => f.key), ['topic', 'subjects']);
  const run1 = await h.req('POST', `/api/panels/${t.id}/run`, { topic: 'A', subjects: ['甲', '乙'] });
  await waitCase(h, run1.caseId);
  // 2回目は、見ている間まだ進行中にしておく
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  const orig = h.app.llm.adapters.fake;
  h.app.llm.adapters.fake = async (m, r) => { if (r.task === 'find_sources') await gate; return orig(m, r); };
  const run2 = await h.req('POST', `/api/panels/${t.id}/run`, { topic: 'B', subjects: ['丙'] });
  const mid = await h.req('GET', `/api/panels/${t.id}`);
  release();
  assert.ok(mid.template.panelSpec.fields.length === 2);
  assert.equal(mid.current.caseId, run2.caseId, '今回の結果');
  assert.equal(mid.previous.caseId, run1.caseId, '前回までの結果');
  await waitCase(h, run2.caseId);
  // 言葉で頼んで項目を足す
  const edited = await h.req('POST', `/api/panels/${t.id}/edit`, { text: '評価の欄を足して' });
  assert.ok(edited.template.panelSpec.columns.includes('評価'));
  assert.ok(edited.template.spec.aspects.includes('評価'), '型にも反映される');
  // パネルを外しても、型の案件は残る
  await h.req('DELETE', `/api/templates/${t.id}/panel`);
  assert.equal((await h.req('GET', '/api/panels')).length, 0);
  await h.req('DELETE', `/api/templates/${t.id}`);
  assert.ok((await h.req('GET', `/api/cases/${run1.caseId}`)).case.id, '過去の案件は残る');
  assert.equal((await h.req('GET', '/api/templates')).length, 0);
  h.close();
});

test('T-6：パネルを使わずに頼んでも、同じ型で動く', async () => {
  const h = await harness();
  const { t } = await mkTemplate(h);
  h.app.llm.adapters.fake = ((o) => async (m: any, r: any) => r.task === 'triage'
    ? { text: JSON.stringify({ size: 'short', template: t.id, inputs: { topic: 'タスク管理', subjects: ['甲', '乙'] } }), sources: [], inTokens: 1, outTokens: 1 }
    : o(m, r))(h.app.llm.adapters.fake);
  const r = await h.req('POST', '/api/intake', { text: 'タスク管理アプリを甲と乙で比べて' });
  const d = await h.req('GET', `/api/cases/${r.caseId}`);
  assert.equal(h.app.db.get('SELECT template_id FROM cases WHERE id=?', r.caseId)!.template_id, t.id);
  assert.deepEqual(d.case.progress.subjects.map((s: any) => s.name), ['甲', '乙']);
  h.close();
});

test('H-5：型やパネルが育ったら、ホームに「よく使う」の段が現れる', async () => {
  const h = await harness();
  assert.equal((await h.req('GET', '/api/home')).favorites, null);
  const { t } = await mkTemplate(h);
  await h.req('POST', `/api/templates/${t.id}/panel`);
  const home = await h.req('GET', '/api/home');
  assert.ok(home.favorites.panels.length === 1);
  h.close();
});

test('R-6：対象の多い調査は並行に進み、進み具合は件数。始める前に見積りが出る', async () => {
  const many = Array.from({ length: 9 }, (_, i) => `対象${i + 1}`);
  const pages: Record<string, string> = {};
  for (const s of many) pages[`https://example.test/${encodeURIComponent(s)}`] = `${s}は個人向けのノートアプリです。料金は月額${100 + many.indexOf(s)}円です。オフライン対応：あり。`;
  let live = 0, peak = 0;
  const h = await harness({
    goalcard: () => ({ title: '多数', purpose: '9つ比べる', conditions: [{ text: '9つを比べる', kind: 'compare' }], subjects: many, aspects: ['料金'], assumptions: [], questions: [] }),
    find_sources: (_r, p) => { const n = many.find(s => p.includes(`対象：${s}`)); return { text: '', sources: n ? [{ url: `https://example.test/${encodeURIComponent(n)}` }] : [] }; },
    extract: (_r, p) => { const body = p.split('】\n').slice(1).join('】\n'); const m = body.match(/料金は月額\d+円/)?.[0] ?? ''; return { cells: [{ aspect: '料金', value: m.replace('料金は月額', ''), quote: m, kind: 'quoted' }] }; },
    compose: () => ({ blocks: [{ key: 's', kind: 'p', text: '結果', basis: [] }] }),
  }, { pages });
  h.app.runner.parallel = 3;
  const orig = h.app.llm.adapters.fake;
  h.app.llm.adapters.fake = async (m, r) => {
    if (r.task === 'find_sources') { live++; peak = Math.max(peak, live); await new Promise(res => setTimeout(res, 20)); live--; }
    return orig(m, r);
  };
  const progress: string[] = [];
  h.app.bus.subscribe(e => { if (e.type === 'progress') progress.push(e.body.line); });
  const { caseId } = await h.req('POST', '/api/intake', { text: '9つ比べて' });
  await waitCase(h, caseId);
  assert.equal(peak, 3, '同時に3件まで');
  const d = await h.req('GET', `/api/cases/${caseId}`);
  assert.equal(d.case.state, 'complete');
  assert.ok(progress.some(l => /9件中\d+件/.test(l)), '「何件中何件」');
  const events = d.events.map((e: any) => e.type);
  assert.ok(events.indexOf('estimate') >= 0 && events.indexOf('estimate') < events.indexOf('complete'), '見積りが先に出る');
  const est = d.events.find((e: any) => e.type === 'estimate').body;
  assert.equal(est.estimate, null);
  assert.match(est.unknown, /実績がまだありません/, '根拠のない見積りは出さない');
  // 2回目は過去の実績から見積りが出る
  const { caseId: c2 } = await h.req('POST', '/api/intake', { text: '9つ比べて' });
  await waitCase(h, c2);
  const est2 = (await h.req('GET', `/api/cases/${c2}`)).events.find((e: any) => e.type === 'estimate').body;
  assert.ok(est2.estimate.tokens > 0, '過去の実績があれば見積りが出る');
  assert.equal(est2.estimate.basis, '過去の案件の平均');
  assert.equal(est2.unknown, null);
  h.close();
});

test('M-6：見本は、次の成果物の出発点になる', async () => {
  const h = await harness();
  const { caseId, t } = await mkTemplate(h);
  const d = await h.req('GET', `/api/cases/${caseId}`);
  const doc = d.artifacts.find((a: any) => a.kind === 'doc');
  const art = await h.req('GET', `/api/artifacts/${doc.id}`);
  const ex = await h.req('POST', '/api/exemplars', { artifactId: doc.id, blockIds: art.body.blocks.map((b: any) => b.id), name: '好きな文体' });
  await h.req('PATCH', `/api/templates/${t.id}`, { spec: { ...t.spec, exemplarIds: [ex.id] } });
  const r = await h.req('POST', `/api/templates/${t.id}/start`, { topic: 'x', subjects: ['甲'] });
  await waitCase(h, r.caseId);
  const compose = h.calls.filter(c => c.task === 'compose').at(-1)!;
  assert.match(compose.prompt, /見本（文体・並べ方・見た目をこの見本に合わせる/);
  assert.match(compose.prompt, /好きな文体/);
  assert.equal((await h.req('GET', '/api/exemplars')).length, 1);
  h.close();
});
