import { test } from 'node:test';
import assert from 'node:assert/strict';
import { harness, waitCase, SUBJECTS, type Harness } from './fake.js';

const DAY = 86400000;
const longGoal = () => ({
  title: '乗り換え', purpose: '月末までにノートアプリを乗り換える', deadline: new Date(Date.now() + 40 * DAY).toISOString(),
  conditions: [
    { text: '5つを比べる', kind: 'compare' }, { text: '1つに決める', kind: 'decide' },
    { text: '旧アプリのデータを移行する', kind: 'free' }, { text: '旧アプリを解約する', kind: 'free' },
  ],
  subjects: SUBJECTS, aspects: ['料金', 'オフライン対応'], assumptions: [],
  milestones: [{ title: '比較', conditions: [0] }, { title: '決定', conditions: [1] }, { title: '移行', conditions: [2] }, { title: '解約', conditions: [3] }],
  questions: [],
});
const longH = () => harness({ triage: () => ({ size: 'long' }), goalcard: longGoal });
const sentOf = (h: Harness) => { const sent: any[] = []; h.app.notifier.sender = async (_t, p) => { sent.push(p); return true; }; h.app.db.run(`UPDATE devices SET apns_token='tok'`); return sent; };

test('S3/G-8/G-13：節目ごとに節目カード。月単位の目標は一行だけ添える。人の作業待ちは「あなたの番」', async () => {
  const h = await longH();
  const { caseId } = await h.req('POST', '/api/intake', { text: '月末までにノートアプリを乗り換えたい' });
  await waitCase(h, caseId);
  const d = await h.req('GET', `/api/cases/${caseId}`);
  const ms = d.events.filter((e: any) => e.type === 'milestone');
  assert.equal(ms.length, 2, '比較と決定が済んだ');
  assert.equal(ms[0].body.label, '節目1 済');
  assert.match(ms[0].body.checkLine, /目標はこのままでよいか/);
  assert.equal(ms[0].body.next, '次の節目：決定');
  assert.equal(d.case.state, 'your_turn', '残りは本人の作業待ち');
  assert.match(d.case.stateReason, /あなたの作業/);

  // 本人が移行を済ませたと伝える → 節目3の報告
  await h.req('POST', `/api/cases/${caseId}/conditions/c3`, { done: true });
  let d2 = await h.req('GET', `/api/cases/${caseId}`);
  assert.equal(d2.events.filter((e: any) => e.type === 'milestone').length, 3);
  await h.req('POST', `/api/cases/${caseId}/conditions/c4`, { done: true });
  d2 = await h.req('GET', `/api/cases/${caseId}`);
  assert.equal(d2.case.state, 'complete');
  assert.equal(d2.case.conditionLine, '条件 4つ中4つ済');
  h.close();
});

test('G-8：節目は本人が足す・消す・順を変えられる（目標札の変更として履歴に残る）', async () => {
  const h = await longH();
  const { caseId } = await h.req('POST', '/api/intake', { text: '乗り換えたい' });
  await waitCase(h, caseId);
  const d = await h.req('GET', `/api/cases/${caseId}`);
  const g = d.case.goal;
  const reordered = { ...g, milestones: [g.milestones[1], g.milestones[0], ...g.milestones.slice(2)] };
  await h.req('PUT', `/api/cases/${caseId}/goal`, { goal: reordered, summary: '節目の順を変えた' });
  const hist = await h.req('GET', `/api/cases/${caseId}/goal/history`);
  assert.equal(hist[hist.length - 1].summary, '節目の順を変えた');
  const d2 = await h.req('GET', `/api/cases/${caseId}`);
  assert.equal(d2.case.goal.milestones[0].title, '決定');
  h.close();
});

test('G-9：日付まで寝かせると、寝ている間は進まず、約束の日に起きて通知する', async () => {
  const h = await longH(); const sent = sentOf(h);
  const { caseId } = await h.req('POST', '/api/intake', { text: '乗り換えたい' });
  await waitCase(h, caseId);
  const until = new Date(Date.now() + 10 * DAY).toISOString();
  await h.req('POST', `/api/cases/${caseId}/sleep`, { until });
  let d = await h.req('GET', `/api/cases/${caseId}`);
  assert.equal(d.case.state, 'sleeping');
  assert.match(d.banner.text, /まで寝かせています/);
  await h.app.longrun.tick(Date.now() + 5 * DAY);
  assert.equal((await h.req('GET', `/api/cases/${caseId}`)).case.state, 'sleeping', '日付前は起きない');
  await h.app.longrun.tick(Date.now() + 11 * DAY);
  d = await h.req('GET', `/api/cases/${caseId}`);
  assert.equal(d.case.state, 'your_turn');
  assert.ok(d.events.some((e: any) => e.type === 'woke'));
  assert.ok(sent.some(p => /起きました/.test(p.body)), '起きたときは通知する');
  h.close();
});

test('G-9：出来事（合図）で起こす。メールは未接続と出す', async () => {
  const h = await longH();
  const { caseId } = await h.req('POST', '/api/intake', { text: '乗り換えたい' });
  await waitCase(h, caseId);
  const w = await h.req('POST', `/api/cases/${caseId}/sleep`, { event: 'signal', text: '返信が来たら' });
  const d = await h.req('GET', `/api/cases/${caseId}`);
  assert.match(d.events.find((e: any) => e.type === 'sleep').body.mailNote, /メールはまだつながっていません/);
  const r = await h.srv.inject({ method: 'POST', url: `/api/hooks/signal/${w.token}` });
  assert.equal(r.statusCode, 200);
  assert.equal((await h.req('GET', `/api/cases/${caseId}`)).case.state, 'your_turn');
  const r2 = await h.srv.inject({ method: 'POST', url: `/api/hooks/signal/${w.token}` });
  assert.equal(r2.statusCode, 404, '合図は一度きり');
  h.close();
});

test('G-10：しばらく開かなかった案件を開くとおかえりカード', async () => {
  const h = await longH();
  const { caseId } = await h.req('POST', '/api/intake', { text: '乗り換えたい' });
  await waitCase(h, caseId);
  const fresh = await h.req('GET', `/api/cases/${caseId}?open=1`);
  assert.equal(fresh.welcome.show, false);
  h.app.db.run('UPDATE cases SET last_opened=? WHERE id=?', Date.now() - 10 * DAY, caseId);
  const d = await h.req('GET', `/api/cases/${caseId}?open=1`);
  assert.equal(d.welcome.show, true);
  assert.match(d.welcome.line, /おかえりなさい。節目4つ中2つが済み/);
  assert.ok(d.welcome.next);
  h.close();
});

test('G-11：放置の問いは一度だけ', async () => {
  const h = await longH(); const sent = sentOf(h);
  const { caseId } = await h.req('POST', '/api/intake', { text: '乗り換えたい' });
  await waitCase(h, caseId);
  h.app.db.run('UPDATE cases SET updated=? WHERE id=?', Date.now() - 20 * DAY, caseId);
  await h.app.longrun.tick(); await h.app.longrun.tick(); await h.app.longrun.tick(Date.now() + 30 * DAY);
  const d = await h.req('GET', `/api/cases/${caseId}`);
  assert.equal(d.events.filter((e: any) => e.type === 'nudge').length, 1);
  assert.match(d.events.find((e: any) => e.type === 'nudge').body.text, /寝かせますか、ここで終えますか/);
  assert.equal(sent.filter(p => /しばらく動いていません/.test(p.body)).length <= 1, true);
  h.close();
});

test('G-12：目標札の変更はAIが提案し、採否は本人。履歴に残り、完了カードに「途中で変更」', async () => {
  const h = await longH();
  const h2 = h;
  h2.app.llm.adapters.fake = (() => { const o = h.app.llm.adapters.fake; return async (m: any, r: any) => r.task === 'goal_change' ? { text: JSON.stringify({ change: { title: '期限に対して範囲が広いため、解約を別の目標に分けませんか', why: '期限まで40日', patch: { remove_conditions: ['c4'] } } }), sources: [], inTokens: 1, outTokens: 1 } : o(m, r); })();
  const { caseId } = await h.req('POST', '/api/intake', { text: '乗り換えたい' });
  await waitCase(h, caseId);
  let d = await h.req('GET', `/api/cases/${caseId}`);
  const prop = d.proposals.find((p: any) => p.kind === 'obstacle');
  assert.ok(prop, '目標札の変更案が出る');
  assert.equal(d.case.goal.conditions.length, 4, '採用するまで変わらない');
  await h.req('POST', `/api/proposals/${prop.id}/take`);
  d = await h.req('GET', `/api/cases/${caseId}`);
  assert.equal(d.case.goal.conditions.length, 3);
  const hist = await h.req('GET', `/api/cases/${caseId}/goal/history`);
  assert.ok(hist.some((x: any) => x.by === 'user_adopted_proposal'));
  assert.ok(d.case.midwayChanges.length >= 1);
  h.close();
});

test('P-5/P-4/S3：追跡。結論に響く変化は④として仮更新つきで出る。採用するまで正式な版にならない', async () => {
  const h = await harness(); const sent = sentOf(h);
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  await h.req('POST', `/api/cases/${caseId}/tracking`, { on: true });
  const d0 = await h.req('GET', `/api/cases/${caseId}`);
  const table = d0.artifacts.find((a: any) => a.kind === 'table');
  const versionsBefore = (await h.req('GET', `/api/artifacts/${table.id}/versions`)).length;
  const url = 'https://example.test/' + encodeURIComponent('ベータメモ');
  h.pages[url] = 'ベータメモは個人向けのノートアプリです。料金は月額480円です。オフライン対応：あり。書き出し形式はMarkdownに対応しています。';
  const r = await h.req('POST', `/api/cases/${caseId}/tracking/check`);
  assert.equal(r.impact, true);
  const d = await h.req('GET', `/api/cases/${caseId}`);
  const ch = d.proposals.find((p: any) => p.kind === 'change');
  assert.ok(ch.prepared, '用意してあります');
  assert.equal(ch.preparedNote, '比較表を仮更新してあります');
  // 仮更新は、採用されるまで正式な版にならない
  assert.equal((await h.req('GET', `/api/artifacts/${table.id}/versions`)).length, versionsBefore);
  const art = await h.req('GET', `/api/artifacts/${table.id}`);
  assert.ok(art.draft, '仮更新が見える');
  const cellOld = art.body.cells.find((c: any) => c.value === '400円');
  assert.ok(cellOld, '正式な値はまだ元のまま');
  await h.app.notifier.flush(Date.now() + 5000);
  assert.ok(sent.some(p => /順位が入れ替わります/.test(p.body)));
  // 採用
  await h.req('POST', `/api/proposals/${ch.id}/take`);
  const art2 = await h.req('GET', `/api/artifacts/${table.id}`);
  assert.ok(art2.body.cells.some((c: any) => c.value === '480円'));
  assert.equal(art2.draft, null);
  assert.ok((await h.req('GET', `/api/artifacts/${table.id}/versions`)).length > versionsBefore);
  h.close();
});

test('P-5：結論に響かない変化では通知が来ず、「前回からの変化」に畳まれる。不採用なら準備は消える', async () => {
  const h = await harness({ impact: () => ({ impacts: false }) }); const sent = sentOf(h);
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  await h.app.notifier.flush(Date.now() + 5000); sent.length = 0;
  await h.req('POST', `/api/cases/${caseId}/tracking`, { on: true });
  const url = 'https://example.test/' + encodeURIComponent('ガンマ帳');
  h.pages[url] = 'ガンマ帳は個人向けのノートアプリです。料金は月額510円です。オフライン対応：なし。書き出し形式はMarkdownに対応しています。';
  const r = await h.req('POST', `/api/cases/${caseId}/tracking/check`);
  assert.equal(r.impact, false);
  const d = await h.req('GET', `/api/cases/${caseId}`);
  assert.ok(!d.proposals.some((p: any) => p.kind === 'change'));
  await h.app.notifier.flush(Date.now() + 5000);
  assert.equal(sent.length, 0, '通知なし');
  const home = await h.req('GET', '/api/home');
  assert.ok(home.changes.some((c: any) => /結論には響きません/.test(c.text)), '前回からの変化に畳まれる');
  h.close();

  const h2 = await harness();
  const { caseId: c2 } = await h2.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h2, c2);
  await h2.req('POST', `/api/cases/${c2}/tracking`, { on: true });
  h2.pages['https://example.test/' + encodeURIComponent('ベータメモ')] = 'ベータメモは個人向けのノートアプリです。料金は月額480円です。オフライン対応：あり。書き出し形式はMarkdownに対応しています。';
  await h2.req('POST', `/api/cases/${c2}/tracking/check`);
  const dd = await h2.req('GET', `/api/cases/${c2}`);
  const ch = dd.proposals.find((p: any) => p.kind === 'change');
  await h2.req('POST', `/api/proposals/${ch.id}/dismiss`);
  const t = dd.artifacts.find((a: any) => a.kind === 'table');
  assert.equal((await h2.req('GET', `/api/artifacts/${t.id}`)).draft, null, '不採用なら準備は消える');
  h2.close();
});

test('M-4/⑥：同じ直しが2回続いたら一度だけ尋ねる。1回目では尋ねない', async () => {
  const h = await harness();
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  const d = await h.req('GET', `/api/cases/${caseId}`);
  const doc = d.artifacts.find((a: any) => a.kind === 'doc');
  const art = await h.req('GET', `/api/artifacts/${doc.id}`);
  const [b1, b2] = art.body.blocks.filter((b: any) => b.kind === 'p');
  await h.req('PATCH', `/api/artifacts/${doc.id}/blocks/${b1.id}`, { text: '結論：' + b1.text });
  await new Promise(r => setTimeout(r, 30));
  assert.ok(!(await h.req('GET', `/api/cases/${caseId}`)).proposals.some((p: any) => p.kind === 'handoff'), '1回目では尋ねない');
  await h.req('PATCH', `/api/artifacts/${doc.id}/blocks/${b2.id}`, { text: '結論：' + b2.text });
  await new Promise(r => setTimeout(r, 30));
  const d2 = await h.req('GET', `/api/cases/${caseId}`);
  const ho = d2.proposals.filter((p: any) => p.kind === 'handoff');
  assert.equal(ho.length, 1);
  const res = await h.req('POST', `/api/proposals/${ho[0].id}/handoff`, { choice: 'kind' });
  assert.equal(res.result.source, 'inferred');
  assert.equal(res.result.sourceLabel, '直しから推測');
  assert.equal(res.result.scope, 'case');
  // 3回目の同じ直しでは、もう尋ねない
  await h.req('POST', `/api/artifacts/${doc.id}/blocks`, { after: null, kind: 'p', text: 'x' });
  const blocks = (await h.req('GET', `/api/artifacts/${doc.id}`)).body.blocks;
  await h.req('PATCH', `/api/artifacts/${doc.id}/blocks/${blocks[0].id}`, { text: '結論：x2' });
  await new Promise(r => setTimeout(r, 30));
  assert.equal((await h.req('GET', `/api/cases/${caseId}`)).proposals.filter((p: any) => p.kind === 'handoff').length, 0);
  h.close();
});

test('M-2/M-5：覚え書きの出所・範囲・しばらく使わない・消した項目は戻らない', async () => {
  const h = await harness();
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  const m = await h.req('POST', '/api/memory', { scope: 'always', text: '結論を先頭に書く' });
  assert.equal(m.sourceLabel, '本人から');
  await h.req('PATCH', `/api/memory/${m.id}`, { paused: true });
  assert.equal(h.app.memory.relevant(caseId, 'test').length, 0, 'しばらく使わない');
  await h.req('PATCH', `/api/memory/${m.id}`, { paused: false });
  assert.equal(h.app.memory.relevant(caseId, '執筆').length, 1);
  const list = await h.req('GET', '/api/memory');
  assert.equal(list.always[0].lastUsed.place, '執筆', '直近で使われた場所');
  await h.req('DELETE', `/api/memory/${m.id}`);
  assert.throws(() => h.app.memory.add('always', null, '結論を先頭に書く', 'inferred'), /消された/);
  const again = await h.req('POST', '/api/memory', { scope: 'always', text: '結論を先頭に書く' });
  assert.equal(again.source, 'user', '本人が再び認めれば戻る');
  h.close();
});

test('P-6：同じ種類の提案が2回続けて断られたら、一段控えめにして一度知らせる', async () => {
  const h = await harness();
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  const d = await h.req('GET', `/api/cases/${caseId}`);
  const ps = d.proposals.filter((p: any) => p.kind === 'next' || p.kind === 'gap');
  assert.ok(ps.length >= 2);
  const kind = ps[0].kind;
  const same = d.proposals.filter((p: any) => p.kind === kind);
  // 同じ種類を2回断る（足りなければ種類の統計を直接進めて確かめる）
  await h.req('POST', `/api/proposals/${same[0].id}/dismiss`);
  h.app.db.run(`INSERT INTO proposals(id,case_id,kind,title,why,effect,cond_id,payload,state,created) VALUES('px',?,?,'二つ目','理由','効く','c1','{}','open',1)`, caseId, kind);
  const r = await h.req('POST', `/api/proposals/px/dismiss`);
  assert.equal(r.downgraded, 'show');
  const d2 = await h.req('GET', `/api/cases/${caseId}`);
  assert.equal(d2.events.filter((e: any) => e.type === 'notice' && /控えめにしました/.test(e.body.text)).length, 1);
  h.close();
});

test('S-1〜S-4/S7：プリセット・種類ごとの設定・案件ごとの上書き・例文', async () => {
  const h = await harness();
  const v = await h.req('GET', '/api/delegation');
  assert.equal(v.global.preset, 'normal');
  assert.equal(v.global.proactive.next.mode, 'notify');
  assert.equal(v.global.proactive.obstacle.mode, 'show');
  assert.ok(v.examples.mode.notify && v.examples.act.confirm && v.examples.read.ask);
  assert.equal(v.global.read.web, 'ask', '読ませる範囲の初期値は頼んだときだけ');
  assert.equal(v.global.act.mail, 'confirm', '外への行動の初期値は確認して実行');
  await h.req('PUT', '/api/delegation/preset', { preset: 'quiet' });
  assert.equal((await h.req('GET', '/api/delegation')).global.proactive.next.mode, 'show');
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await h.req('PATCH', `/api/cases/${caseId}/delegation`, { preset: 'active' });
  assert.equal((await h.req('GET', `/api/delegation?caseId=${caseId}`)).effective.proactive.obstacle.mode, 'notify');
  assert.equal((await h.req('GET', '/api/delegation')).effective.proactive.obstacle.mode, 'off', '全体は変わらない');
  h.close();
});

test('N-3/N-4：静かな時間の通知は明けにまとめて1件', async () => {
  const h = await harness(); const sent = sentOf(h);
  const now = new Date(); const from = new Date(now.getTime() - 3600_000), to = new Date(now.getTime() + 3600_000);
  const hm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  await h.req('PUT', '/api/settings/quiet', { quiet: { from: hm(from), to: hm(to) } });
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  assert.equal(await h.app.notifier.flush(Date.now() + 5000), 0, '静かな時間は送らない');
  assert.equal(sent.length, 0);
  assert.ok(h.app.db.get(`SELECT COUNT(*) AS n FROM notifications WHERE status='held'`)!.n >= 2);
  const after = Date.now() + 2 * 3600_000 + 60_000;
  assert.equal(await h.app.notifier.flush(after), 1, '明けに1件');
  assert.equal(sent.length, 1);
  h.close();
});

test('D-5：本人が直した箇所へのAIの案は保留され、1件ずつ採用／戻せる', async () => {
  const h = await harness();
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  const d = await h.req('GET', `/api/cases/${caseId}`);
  const doc = d.artifacts.find((a: any) => a.kind === 'doc');
  const art = await h.req('GET', `/api/artifacts/${doc.id}`);
  const rec = art.body.blocks.find((b: any) => b.key === 'rec');
  await h.req('PATCH', `/api/artifacts/${doc.id}/blocks/${rec.id}`, { text: '自分の文' });
  h.app.runner.start(caseId); // 完了後の再実行はしない。直接 recompose で案を出させる
  await waitCase(h, caseId);
  await h.app.runner.recompose(caseId);
  const ch = await h.req('GET', `/api/artifacts/${doc.id}/changes`);
  const held = ch.held.find((x: any) => x.blockId === rec.id);
  assert.ok(held);
  assert.equal(held.before, '自分の文');
  await h.req('POST', `/api/artifacts/${doc.id}/changes/resolve`, { change: { kind: 'held', id: held.id, blockId: rec.id }, decision: 'adopt' });
  const after = await h.req('GET', `/api/artifacts/${doc.id}`);
  assert.match(after.body.blocks.find((b: any) => b.id === rec.id).text, /ベータメモを推します/);
  h.close();
});

test('C-6：利用の目安に近づくと、実績・見積り・不明分と3つの選択肢を出して止まる', async () => {
  const h = await harness();
  await h.req('PUT', '/api/settings/usage-limit', { tokens: 700 });
  h.app.runner.parallel = 1;
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  const d = await h.req('GET', `/api/cases/${caseId}`);
  assert.equal(d.case.state, 'your_turn');
  const lim = d.events.find((e: any) => e.type === 'limit');
  assert.deepEqual(lim.body.options, ['このまま仕上げる', '範囲を狭める', '止める']);
  assert.ok(lim.body.actual.tokens >= 560);
  assert.ok(lim.body.estimate || lim.body.unknown);
  assert.ok(d.case.progress.done < 5, '全部は進めていない');
  await h.req('POST', `/api/cases/${caseId}/limit/continue`);
  await waitCase(h, caseId);
  assert.equal((await h.req('GET', `/api/cases/${caseId}`)).case.progress.done, 5);
  h.close();
});

test('H-4：言葉で、案件・成果物・資料を横断して探せる。しまった案件も見つかる', async () => {
  const h = await harness();
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  await h.req('POST', `/api/cases/${caseId}/shelve`);
  const r = await h.req('GET', `/api/search?q=${encodeURIComponent('ベータメモ')}`);
  assert.ok(r.some((x: any) => x.kind === 'artifact'));
  assert.ok(r.some((x: any) => x.kind === 'material'));
  assert.ok(r.every((x: any) => x.shelved));
  assert.equal((await h.req('GET', '/api/cases')).length, 0, '一覧からは外れる');
  await h.req('POST', `/api/cases/${caseId}/unshelve`);
  assert.equal((await h.req('GET', '/api/cases')).length, 1);
  h.close();
});

test('S7：読ませる範囲を狭めると、以後は読まない。「この案件で読んだもの」で確かめられる', async () => {
  const h = await harness();
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  const reads = await h.req('GET', `/api/cases/${caseId}/reads`);
  assert.ok(reads.some((r: any) => r.kind === 'web'));
  const before = reads.length;
  await h.req('PATCH', `/api/cases/${caseId}/delegation`, { read: { web: 'never' } });
  h.app.db.run(`UPDATE subjects SET status='pending' WHERE case_id=?`, caseId);
  h.app.runner.start(caseId); await waitCase(h, caseId);
  const reads2 = await h.req('GET', `/api/cases/${caseId}/reads`);
  assert.equal(reads2.reduce((a: number, r: any) => a + r.times, 0), reads.reduce((a: number, r: any) => a + r.times, 0), '新しく読んでいない');
  void before;
  const d = await h.req('GET', `/api/cases/${caseId}`);
  assert.ok(d.events.some((e: any) => e.type === 'report' && e.body.tried.some((t: string) => /Webの閲覧が「読まない」/.test(t))));
  h.close();
});
