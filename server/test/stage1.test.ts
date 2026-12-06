import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness, waitCase, SUBJECTS } from './fake.js';

test('接続：能力が確かめられ、役割へ自動で割り当てられる', async () => {
  const h = await harness();
  const c = await h.req('GET', '/api/connections');
  const m = c.providers[0].models[0];
  assert.deepEqual([...m.caps].sort(), ['json', 'long', 'search', 'text']);
  assert.ok(c.roles.every((r: any) => r.connected), '全役割がつながっている');
  assert.equal(c.providers[0].keyTail, '1234');
  assert.ok(!JSON.stringify(c).includes('sk-test'), 'キーは返さない');
  h.close();
});

test('接続：検索のないモデルは調査の役割に選べない', async () => {
  const h = await harness({ probe_search: () => ({ text: '', sources: [] }) });
  const c = await h.req('GET', '/api/connections');
  const research = c.roles.find((r: any) => r.role === 'research');
  assert.equal(research.connected, false);
  assert.equal(research.options[0].selectable, false);
  assert.match(research.options[0].reason, /Web検索がありません/);
  await assert.rejects(h.req('PUT', '/api/roles/research', { modelId: research.options[0].modelId }), /Web検索がありません/);
  h.close();
});

test('ひとこと：案件にならない', async () => {
  const h = await harness();
  const r = await h.req('POST', '/api/intake', { text: '東京の人口とは？' });
  assert.equal(r.kind, 'quick');
  assert.equal((await h.req('GET', '/api/cases')).length, 0);
  h.close();
});

test('S1：短い仕事を、根拠つきで、偽らずにやり遂げる', async () => {
  const h = await harness();
  const r = await h.req('POST', '/api/intake', { text: '個人向けノートアプリを5つ比べて、1つ推して' });
  assert.equal(r.kind, 'case');
  await waitCase(h, r.caseId);
  const d = await h.req('GET', `/api/cases/${r.caseId}`);

  // 書き出しの抜粋は本文にない → 5件すべて未確認。だから「完成」ではなく「一部完成」
  assert.equal(d.case.state, 'partial', '未確認が残る結果に「完成」と出ない');
  assert.equal(d.case.certainty.unconfirmed, 5);
  assert.equal(d.case.certainty.ok, 10);
  assert.equal(d.case.progress.line, '5件中5件済');
  const items = Object.fromEntries(d.case.conditions.map((c: any) => [c.text, c.status]));
  assert.equal(items['5つを同じ観点で比較する'], 'unconfirmed');
  assert.equal(items['料金を確認する'], 'done');
  assert.equal(items['1つに決める'], 'done');
  assert.equal(d.case.conditionLine, '条件 3つ中2つ済');

  // 完了カード
  const report = d.events.find((e: any) => e.type === 'report');
  assert.equal(report.body.label, '一部完成');
  assert.match(report.body.lead, /一部完成です/);
  assert.match(report.body.certaintyLine, /確認済10 未確認5/);
  assert.ok(report.body.assumptions.includes('日本語で使えることを前提に仮置きしました'));

  // 根拠札：セルを押す
  const table = d.artifacts.find((a: any) => a.kind === 'table');
  const art = await h.req('GET', `/api/artifacts/${table.id}`);
  const beta = art.body.subjects.find((s: any) => s.name === 'ベータメモ');
  const price = art.body.aspects.find((a: any) => a.name === '料金');
  const cell = art.body.cells.find((c: any) => c.subjectId === beta.id && c.aspectId === price.id);
  assert.equal(cell.value, '400円');
  assert.equal(cell.mark, 'ok');
  const ev = await h.req('GET', `/api/cells/${cell.id}/evidence`);
  assert.equal(ev.evidences[0].quote, '料金は月額400円');
  assert.equal(ev.evidences[0].url, 'https://example.test/%E3%83%99%E3%83%BC%E3%82%BF%E3%83%A1%E3%83%A2');
  assert.equal(ev.evidences[0].certainty, 'ok');

  // 抜粋が本文にない値は、灰色（未確認）
  const exp = art.body.aspects.find((a: any) => a.name === '書き出し');
  const bad = art.body.cells.find((c: any) => c.subjectId === beta.id && c.aspectId === exp.id);
  assert.equal(bad.mark, 'unconfirmed');

  // 文書：推測や未確認は印に出る
  const doc = await h.req('GET', `/api/artifacts/${d.artifacts.find((a: any) => a.kind === 'doc').id}`);
  const rec = doc.body.blocks.find((b: any) => b.key === 'rec');
  const note = doc.body.blocks.find((b: any) => b.key === 'note');
  assert.equal(rec.mark, 'ok');
  assert.equal(note.mark, 'unconfirmed');
  h.close();
});

test('S1：本人の直しは、AIの更新後も残る', async () => {
  const h = await harness();
  const { caseId } = await h.req('POST', '/api/intake', { text: '個人向けノートアプリを5つ比べて、1つ推して' });
  await waitCase(h, caseId);
  let d = await h.req('GET', `/api/cases/${caseId}`);
  const doc = d.artifacts.find((a: any) => a.kind === 'doc');
  const before = await h.req('GET', `/api/artifacts/${doc.id}`);
  const rec = before.body.blocks.find((b: any) => b.key === 'rec');
  await h.req('PATCH', `/api/artifacts/${doc.id}/blocks/${rec.id}`, { text: 'ベータメモ一択です（自分で直した）' });

  // 2件追加を頼む → 調べ直し・文書の再生成
  await h.req('POST', `/api/cases/${caseId}/targets`, { addSubjects: [] });
  const r = await h.req('POST', `/api/cases/${caseId}/instruct`, { text: '少し言い換えて' });
  assert.equal(r.kind, 'applied');
  h.app.runner.start(caseId); await waitCase(h, caseId);
  await h.app.runner.recompose(caseId);
  const after = await h.req('GET', `/api/artifacts/${doc.id}`);
  const rec2 = after.body.blocks.find((b: any) => b.key === 'rec');
  assert.equal(rec2.text, 'ベータメモ一択です（自分で直した）', '本人の直しが残る');
  assert.equal(rec2.mark, 'user');
  const ch = await h.req('GET', `/api/artifacts/${doc.id}/changes`);
  assert.ok(ch.held.length >= 1, 'AIの案は保留として残る');
  h.close();
});

test('S1：食い違う情報は両方残り、本人が選べる', async () => {
  const pages: Record<string, string> = {
    'https://example.test/%E3%82%A2%E3%83%AB%E3%83%95%E3%82%A1%E3%83%8E%E3%83%BC%E3%83%88-2': 'アルファノートの別の記事。料金は月額999円です。ほかに長い説明の文章がここにあります。',
  };
  const h = await harness({
    find_sources: (_r, p) => {
      const name = SUBJECTS.find(s => p.includes(`対象：${s}`));
      const srcs = name ? [{ url: `https://example.test/${encodeURIComponent(name)}` }] : [];
      if (name === 'アルファノート') srcs.push({ url: 'https://example.test/%E3%82%A2%E3%83%AB%E3%83%95%E3%82%A1%E3%83%8E%E3%83%BC%E3%83%88-2' });
      return { text: '', sources: srcs };
    },
    extract: (_r, p) => {
      const name = SUBJECTS.find(s => p.includes(`対象「${s}」`))!;
      const m = p.match(/料金は月額\d+円/)?.[0] ?? '';
      return { cells: [{ aspect: '料金', value: m.replace('料金は月額', ''), quote: m, kind: 'quoted' }].filter(c => c.value && name) };
    },
  }, { pages });
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  const d = await h.req('GET', `/api/cases/${caseId}`);
  const art = await h.req('GET', `/api/artifacts/${d.artifacts.find((a: any) => a.kind === 'table').id}`);
  const alpha = art.body.subjects.find((s: any) => s.name === 'アルファノート');
  const price = art.body.aspects.find((a: any) => a.name === '料金');
  const cell = art.body.cells.find((c: any) => c.subjectId === alpha.id && c.aspectId === price.id);
  assert.equal(cell.mark, 'conflict', '食い違いは橙');
  const ev = await h.req('GET', `/api/cells/${cell.id}/evidence`);
  assert.equal(ev.evidences.filter((e: any) => e.certainty === 'ok').length, 2, '両方を残す');
  const chosen = await h.req('POST', `/api/cells/${cell.id}/choose`, { evidenceId: ev.evidences[1].id });
  assert.equal(chosen.cell.mark, 'ok');
  assert.equal(chosen.cell.value, '999円');
  h.close();
});

test('R-5：資料を除外すると「根拠が外れました」が付く', async () => {
  const h = await harness();
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  const d = await h.req('GET', `/api/cases/${caseId}`);
  const mat = d.materials.find((m: any) => m.title.includes('example.test') || m.url?.includes('%E3%83%99%E3%83%BC%E3%82%BF'));
  await h.req('PATCH', `/api/materials/${mat.id}`, { excluded: true });
  const art = await h.req('GET', `/api/artifacts/${d.artifacts.find((a: any) => a.kind === 'table').id}`);
  assert.ok(art.body.cells.some((c: any) => c.mark === 'detached' && c.stale), '根拠が外れた印');
  h.close();
});

test('版：前の版に戻せる', async () => {
  const h = await harness();
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  const d = await h.req('GET', `/api/cases/${caseId}`);
  const doc = d.artifacts.find((a: any) => a.kind === 'doc');
  const v0 = (await h.req('GET', `/api/artifacts/${doc.id}`));
  const b = v0.body.blocks[1];
  await h.req('PATCH', `/api/artifacts/${doc.id}/blocks/${b.id}`, { text: '書き換えた' });
  const vs = await h.req('GET', `/api/artifacts/${doc.id}/versions`);
  const first = vs[vs.length - 1].n;
  const prevN = vs.find((v: any) => v.by === 'ai' && v.note !== '作成').n;
  await h.req('POST', `/api/artifacts/${doc.id}/revert`, { n: prevN });
  const back = await h.req('GET', `/api/artifacts/${doc.id}`);
  assert.notEqual(back.body.blocks[1].text, '書き換えた');
  assert.ok(first <= prevN);
  const vs2 = await h.req('GET', `/api/artifacts/${doc.id}/versions`);
  assert.ok(vs2.length === vs.length + 1, '履歴は消えず、新しい版が増える');
  h.close();
});

test('S2：途中指示 → 波及表示 → 停止 → 再開 → ここまでで終える', async () => {
  // 調べる途中で止められるよう、検索を少し待たせる
  let gate: (() => void) | null = null; let hold = true;
  const h = await harness({
    find_sources: (_r, p) => {
      const name = SUBJECTS.find(s => p.includes(`対象：${s}`));
      return { text: '', sources: name ? [{ url: `https://example.test/${encodeURIComponent(name)}` }] : [] };
    },
  });
  const orig = h.app.llm.adapters.fake;
  h.app.llm.adapters.fake = async (m, r) => {
    if (r.task === 'find_sources' && hold) { await new Promise<void>(res => { gate = res; setTimeout(res, 3000); }); }
    return orig(m, r);
  };
  h.app.runner.parallel = 1;
  const { caseId } = await h.req('POST', '/api/intake', { text: '10対象を比べて' });
  await new Promise(r => setTimeout(r, 50));

  // 途中指示：海外は除外（イプシロン）。波及表示が出る
  const ins = await h.req('POST', `/api/cases/${caseId}/instruct`, { text: '海外は除外、操作性を優先' });
  assert.equal(ins.kind, 'applied');
  assert.equal(ins.ripple.fold, 1);
  let d = await h.req('GET', `/api/cases/${caseId}`);
  const rip = d.events.find((e: any) => e.type === 'ripple');
  assert.match(rip.body.text, /条件を更新しました/);
  assert.ok(d.memory.some((m: any) => m.text === '操作性を優先する'), '覚え書きに載る');

  // 停止：即座に止まり、以後進まない
  h.app.runner.stop(caseId);
  hold = false; (gate as any)?.();
  await new Promise(r => setTimeout(r, 100));
  d = await h.req('GET', `/api/cases/${caseId}`);
  assert.equal(d.case.state, 'stopped');
  const progressAt = JSON.stringify(d.case.progress);
  await new Promise(r => setTimeout(r, 200));
  d = await h.req('GET', `/api/cases/${caseId}`);
  assert.equal(JSON.stringify(d.case.progress), progressAt, '止めた案件は勝手に進まない');
  assert.equal(d.banner.buttons.length, 3);

  // ここまでで終える：調べていない行は未確認のまま。完成とは言わない
  await h.req('POST', `/api/cases/${caseId}/finish`);
  d = await h.req('GET', `/api/cases/${caseId}`);
  assert.ok(['partial', 'failed'].includes(d.case.state));
  assert.notEqual(d.case.state, 'complete');
  h.close();
});

test('G-5：目標と食い違う指示は、一度だけ尋ねる', async () => {
  const h = await harness();
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  const r = await h.req('POST', `/api/cases/${caseId}/instruct`, { text: '今日の天気も調べて' });
  assert.equal(r.kind, 'asked');
  const d = await h.req('GET', `/api/cases/${caseId}`);
  const q = d.events.find((e: any) => e.type === 'question' && e.body.why === 'misfit');
  assert.deepEqual(q.body.options, ['目標に加える', '今回だけ']);
  await h.req('POST', `/api/cases/${caseId}/answer`, { qid: q.body.qid, choice: '今回だけ' });
  const d2 = await h.req('GET', `/api/cases/${caseId}`);
  assert.ok(d2.events.some((e: any) => e.type === 'detour'), '今回だけ＝寄り道に置く');
  h.close();
});

test('先回り：理由と目標への結び付きが必要・最大3つ・長押しで減らせる', async () => {
  const h = await harness();
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  const d = await h.req('GET', `/api/cases/${caseId}`);
  assert.equal(d.proposals.length, 2, '結び付かない提案・理由のない提案は捨てられる');
  assert.ok(d.proposals.every((p: any) => p.why && p.effect && p.condId));
  assert.ok(d.proposals.length <= 3);
  const p0 = d.proposals[0];
  const r = await h.req('POST', `/api/proposals/${p0.id}/reduce`);
  assert.equal(r.lowered, 'show', '通知から「開いたときに見せる」へ一段');
  const g = await h.req('GET', '/api/delegation');
  assert.equal(g.global.proactive[p0.kind].mode, 'show');
  h.close();
});

test('通知：あなたの番と、任せ方で通知にした先回りだけ', async () => {
  const h = await harness();
  const sent: any[] = [];
  h.app.notifier.sender = async (_t, p) => { sent.push(p); return true; };
  h.app.db.run(`UPDATE devices SET apns_token='tok'`);
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  await h.app.notifier.flush(Date.now() + 5000);
  assert.equal(sent.length, 1, '同じ案件の通知は1件にまとまる');
  assert.match(sent[0].title, /2件の更新/);
  h.close();
});

test('停止中のサーバー再起動：進行中は「止めています」になり、勝手に再開しない', async () => {
  const h = await harness();
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて', start: false });
  h.app.db.run(`UPDATE cases SET state='running' WHERE id=?`, caseId);
  (h.app as any).recoverAfterRestart();
  const d = await h.req('GET', `/api/cases/${caseId}`);
  assert.equal(d.case.state, 'stopped');
  assert.match(d.case.stateReason, /再起動/);
  h.close();
});

test('認証：ペアリングしていない端末は使えない', async () => {
  const h = await harness();
  const r = await h.srv.inject({ method: 'GET', url: '/api/cases' });
  assert.equal(r.statusCode, 401);
  const r2 = await h.srv.inject({ method: 'POST', url: '/api/pair', payload: { code: '000000' } });
  assert.equal(r2.statusCode, 403);
  h.close();
});
