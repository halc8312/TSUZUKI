import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { harness, waitCase, type Harness } from './fake.js';

// ── 試験用のSMTPサーバー ──
let mode: 'ok' | 'drop' = 'ok';
const received: { to: string; data: string }[] = [];
const smtp = net.createServer(sock => {
  let buf = '', inData = false, to = '';
  sock.write('220 test\r\n');
  sock.on('data', d => {
    buf += d.toString();
    while (true) {
      if (inData) {
        const i = buf.indexOf('\r\n.\r\n'); if (i < 0) return;
        received.push({ to, data: buf.slice(0, i) }); buf = buf.slice(i + 5); inData = false;
        if (mode === 'drop') { sock.destroy(); return; }
        sock.write('250 queued\r\n'); continue;
      }
      const i = buf.indexOf('\r\n'); if (i < 0) return;
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (/^EHLO/.test(line)) sock.write('250 hi\r\n');
      else if (/^MAIL/.test(line)) sock.write('250 ok\r\n');
      else if (/^RCPT TO:<(.*)>/.test(line)) { to = line.match(/<(.*)>/)![1]; sock.write('250 ok\r\n'); }
      else if (line === 'DATA') { sock.write('354 go\r\n'); inData = true; }
      else if (line === 'QUIT') sock.end('221 bye\r\n');
    }
  });
});
await new Promise<void>(r => smtp.listen(0, '127.0.0.1', r));
process.env.SMTP_HOST = '127.0.0.1'; process.env.SMTP_PORT = String((smtp.address() as net.AddressInfo).port); process.env.SMTP_SECURE = '0'; process.env.SMTP_FROM = 'me@example.test';
after(() => smtp.close());

const done = async (over: Record<string, any> = {}) => {
  const h = await harness(over);
  const { caseId } = await h.req('POST', '/api/intake', { text: '5つ比べて' });
  await waitCase(h, caseId);
  return { h, caseId };
};
const ev = (d: any, t: string) => d.events.filter((e: any) => e.type === t);

test('S6/A-1/A-2/A-3：タスクは確認なしで実行、メールは確認待ち、予定は未接続と出す', async () => {
  const { h, caseId } = await done();
  const made = await h.req('POST', `/api/cases/${caseId}/actions/propose`);
  const task = made.find((a: any) => a.kind === 'task'), mail = made.find((a: any) => a.kind === 'mail');
  assert.equal(task.state, 'executed', '自分の領域内で取り消せる行動は確認なし');
  assert.equal(task.canUndo, true);
  assert.equal(mail.state, 'pending');
  assert.equal(mail.target, 'support@example.test', '誰に行うかが示される');
  assert.equal(received.length, 0, '確認前には送られない');
  assert.equal(made.some((a: any) => a.kind === 'event'), false);
  const d = await h.req('GET', `/api/cases/${caseId}`);
  assert.ok(ev(d, 'notice').some((e: any) => /予定はまだつながっていません/.test(e.body.text)));
  // 本文を直して送る
  await h.req('PATCH', `/api/actions/${mail.id}`, { body: { text: '直した本文' } });
  const sent = await h.req('POST', `/api/actions/${mail.id}/execute`);
  assert.equal(sent.state, 'executed');
  assert.match(Buffer.from(received.at(-1)!.data.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString(), /直した本文/);
  // 取り消し
  await h.req('POST', `/api/actions/${task.id}/undo`);
  assert.equal(h.app.db.all('SELECT * FROM tasks').length, 0);
  // 行動欄に時刻つきで残る
  const d2 = await h.req('GET', `/api/cases/${caseId}`);
  assert.ok(d2.actions.length >= 2 && d2.actions.every((a: any) => a.createdAt));
  h.close();
});

test('A-5：結果不明は成功と表示されず、3択が出る。重ねて送る危険を伝える', async () => {
  const { h, caseId } = await done();
  mode = 'drop';
  const a = await h.req('POST', `/api/cases/${caseId}/actions`, { kind: 'mail', target: 'a@example.test', summary: '連絡', body: { text: 'こんにちは' } });
  const r = await h.req('POST', `/api/actions/${a.id}/execute`);
  mode = 'ok';
  assert.equal(r.state, 'unknown');
  assert.notEqual(r.state, 'executed');
  assert.match(r.note, /二重になる恐れ/);
  await assert.rejects(h.req('POST', `/api/actions/${a.id}/execute`), /結果不明/);
  const home = await h.req('GET', '/api/home');
  assert.ok(home.yourTurn.some((c: any) => c.actionId === a.id && /結果不明/.test(c.line)));
  const chk = await h.req('POST', `/api/actions/${a.id}/resolve`, { choice: 'check' });
  assert.equal(chk.state, 'unknown', '確かめる手段がなければ、不明のまま');
  const retry = await h.req('POST', `/api/actions/${a.id}/resolve`, { choice: 'retry' });
  assert.equal(retry.state, 'executed');
  const b = await h.req('POST', `/api/cases/${caseId}/actions`, { kind: 'mail', target: 'b@example.test', summary: '別件', body: {} });
  mode = 'drop'; await h.req('POST', `/api/actions/${b.id}/execute`); mode = 'ok';
  assert.equal((await h.req('POST', `/api/actions/${b.id}/resolve`, { choice: 'drop' })).state, 'dropped');
  h.close();
});

test('A-4：同じ宛先が続いたら範囲つき許可を一度だけ提案。宛先が変わると確認に戻る', async () => {
  const { h, caseId } = await done();
  const send = async (to: string) => { const a = await h.req('POST', `/api/cases/${caseId}/actions`, { kind: 'mail', target: to, summary: `to ${to}`, body: { text: 'x' } }); return a.state === 'pending' ? h.req('POST', `/api/actions/${a.id}/execute`) : a; };
  await send('x@example.test');
  assert.equal(ev(await h.req('GET', `/api/cases/${caseId}`), 'grant_offer').length, 0);
  await send('x@example.test');
  const offers = ev(await h.req('GET', `/api/cases/${caseId}`), 'grant_offer');
  assert.equal(offers.length, 1);
  await send('x@example.test');
  assert.equal(ev(await h.req('GET', `/api/cases/${caseId}`), 'grant_offer').length, 1, '一度だけ');
  // 許可して、任せ方を「範囲内は任せる」に
  await h.req('POST', '/api/grants', { kind: 'mail', target: 'x@example.test' });
  await h.req('PATCH', '/api/delegation', { act: { mail: 'auto' } });
  const same = await h.req('POST', `/api/cases/${caseId}/actions`, { kind: 'mail', target: 'x@example.test', summary: '範囲内', body: {} });
  assert.equal(same.state, 'executed', '範囲内は確認なし');
  const other = await h.req('POST', `/api/cases/${caseId}/actions`, { kind: 'mail', target: 'y@example.test', summary: '範囲外', body: {} });
  assert.equal(other.state, 'pending', '宛先が変わると確認に戻る');
  assert.match(other.note, /許可済みの範囲と宛先が違うため、確認をお願いします/);
  h.close();
});

test('S-6：行動の設定「しない」「下書きまで」', async () => {
  const { h, caseId } = await done();
  await h.req('PATCH', '/api/delegation', { act: { mail: 'never' } });
  await assert.rejects(h.req('POST', `/api/cases/${caseId}/actions`, { kind: 'mail', target: 'a@example.test', summary: 's', body: {} }), /しない/);
  await h.req('PATCH', '/api/delegation', { act: { mail: 'draft' } });
  const a = await h.req('POST', `/api/cases/${caseId}/actions`, { kind: 'mail', target: 'a@example.test', summary: 's', body: {} });
  assert.equal(a.state, 'draft');
  await assert.rejects(h.req('POST', `/api/actions/${a.id}/execute`), /下書きまで/);
  h.close();
});

test('未接続：つながっていない情報源・行動は「未接続」と出す', async () => {
  const { h } = await done();
  const c = await h.req('GET', '/api/connections');
  const ev_ = c.connectors.find((x: any) => x.kind === 'event');
  assert.equal(ev_.connected, false);
  assert.equal(ev_.text, '予定はまだつながっていません。つなぐと、ここに候補日を仮置きできます');
  assert.match(c.apns.text, /通知はまだつながっていません/);
  h.close();
});

test('T-1/T-2：型にする確認画面と、型からの新しい案件（日付・相手先・結論・値を引き継がない）', async () => {
  const { h, caseId } = await done();
  await h.req('POST', `/api/cases/${caseId}/actions`, { kind: 'mail', target: 'support@example.test', summary: '連絡', body: {} });
  h.app.db.run(`UPDATE cases SET goal=json_set(goal,'$.deadline','2026-12-31') WHERE id=?`, caseId);
  await h.req('POST', `/api/cases/${caseId}/memory-dummy`).catch(() => {});
  h.app.memory.add('case', caseId, '結論を先頭に書く', 'user');
  const pv = await h.req('POST', `/api/cases/${caseId}/template/preview`);
  assert.ok(pv.changePerRun.some((x: string) => x.startsWith('題材')) && pv.changePerRun.some((x: string) => x.startsWith('対象')));
  assert.ok(pv.carry.some((x: string) => x.includes('観点：料金')));
  assert.ok(pv.carry.some((x: string) => x.includes('結論を先頭に書く')));
  assert.ok(pv.dontCarry.some((x: string) => x.includes('2026-12-31')));
  assert.ok(pv.dontCarry.some((x: string) => x.includes('support@example.test')));
  assert.ok(pv.dontCarry.some((x: string) => x.includes('結論：ベータメモ')));
  const t = await h.req('POST', `/api/cases/${caseId}/template`, { name: '比較の型', spec: pv.spec });

  const r = await h.req('POST', `/api/templates/${t.id}/start`, { topic: 'タスク管理アプリ', subjects: ['甲', '乙'] });
  const d = await h.req('GET', `/api/cases/${r.caseId}`);
  assert.equal(d.case.goal.deadline, null, '日付を引き継がない');
  assert.equal(d.case.goal.decision, null, '結論を引き継がない');
  assert.deepEqual(d.case.progress.subjects.map((s: any) => s.name), ['甲', '乙']);
  assert.ok(!d.case.goal.purpose.includes('ノートアプリ'));
  assert.ok(d.memory.some((m: any) => m.text === '結論を先頭に書く'), '自分のルールは引き継ぐ');
  assert.equal(h.app.db.get('SELECT COUNT(*) AS n FROM evidences WHERE case_id=?', r.caseId)!.n, 0, '前回の値・根拠を引き継がない（実行前）');
  assert.equal(h.app.db.get('SELECT COUNT(*) AS n FROM actions WHERE case_id=?', r.caseId)!.n, 0, '相手先を引き継がない');
  h.close();
});

test('T-3：型を直せる。型で作った案件での直しは、型へ反映するかを尋ねる', async () => {
  const { h, caseId } = await done();
  const pv = await h.req('POST', `/api/cases/${caseId}/template/preview`);
  const t = await h.req('POST', `/api/cases/${caseId}/template`, { name: '型', spec: pv.spec });
  const patched = await h.req('PATCH', `/api/templates/${t.id}`, { name: '改名した型' });
  assert.equal(patched.name, '改名した型');
  const { caseId: c2 } = await h.req('POST', `/api/templates/${t.id}/start`, { topic: 'x', subjects: ['甲'] });
  await waitCase(h, c2);
  const d = await h.req('GET', `/api/cases/${c2}`);
  const doc = d.artifacts.find((a: any) => a.kind === 'doc');
  const art = await h.req('GET', `/api/artifacts/${doc.id}`);
  await h.req('PATCH', `/api/artifacts/${doc.id}/blocks/${art.body.blocks[1].id}`, { text: '直した文' });
  await new Promise(r => setTimeout(r, 30));
  const d2 = await h.req('GET', `/api/cases/${c2}`);
  const q = d2.proposals.find((p: any) => p.kind === 'handoff');
  assert.equal(q.title, 'この直しを、型にも反映しますか');
  const res = await h.req('POST', `/api/proposals/${q.id}/handoff`, { choice: 'always' });
  assert.equal(res.result, '結論を先頭に書く');
  assert.ok((await h.req('GET', '/api/templates'))[0].spec.rules.includes('結論を先頭に書く'));
  h.close();
});

test('D-6/D-7：別の形式を同じ案件に足せる。数値は元から引き、元が変わると未反映の数が出て、反映先を選べる', async () => {
  const slideItems = (p: string) => {
    const ids = [...p.matchAll(/\[(b_[^\]]+)\] /g)].map(m => m[1]);
    return { items: [{ title: '料金', bullets: ['ベータメモは月額400円', '年額9999円'], src: ids.slice(1, 2) }, { title: 'まとめ', bullets: ['ベータメモを推す'], src: ids.slice(1, 2) }] };
  };
  const { h, caseId } = await done({ derive_slides: (_r: any, p: string) => slideItems(p) });
  const d = await h.req('GET', `/api/cases/${caseId}`);
  const doc = d.artifacts.find((a: any) => a.kind === 'doc');
  const art = await h.req('GET', `/api/artifacts/${doc.id}`);
  await h.req('PATCH', `/api/artifacts/${doc.id}/blocks/${art.body.blocks[1].id}`, { text: 'ベータメモは月額400円です。' });
  const sl = await h.req('POST', `/api/artifacts/${doc.id}/derive`, { form: 'slides' });
  assert.equal(sl.parentId, doc.id);
  const s = await h.req('GET', `/api/artifacts/${sl.id}`);
  assert.deepEqual(s.body.items[0].unverifiedNumbers, ['9999'], '元にない数値は確認できずと示す');
  assert.equal(s.body.items[1].unverifiedNumbers, undefined);
  assert.equal(s.staleCount, 0);
  // 元が変わる
  await h.req('PATCH', `/api/artifacts/${doc.id}/blocks/${art.body.blocks[1].id}`, { text: 'ベータメモは月額450円です。' });
  const s2 = await h.req('GET', `/api/artifacts/${sl.id}`);
  assert.equal(s2.staleCount, 1, '元が更新されています：1箇所未反映');
  assert.equal((await h.req('GET', `/api/artifacts/${doc.id}`)).staleCount, 0);
  // 反映先を選ぶ（2枚目だけ反映しても未反映は残る）
  await h.req('POST', `/api/artifacts/${sl.id}/sync`, { indexes: [1] });
  assert.equal((await h.req('GET', `/api/artifacts/${sl.id}`)).staleCount, 1);
  await h.req('POST', `/api/artifacts/${sl.id}/sync`, { indexes: [0] });
  assert.equal((await h.req('GET', `/api/artifacts/${sl.id}`)).staleCount, 0);
  // 派生から派生はしない
  await assert.rejects(h.req('POST', `/api/artifacts/${sl.id}/derive`, { form: 'summary' }), /派生した成果物/);
  h.close();
});
