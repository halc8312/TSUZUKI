import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openaiAdapter, anthropicAdapter, geminiAdapter, compatAdapter, listModels } from '../src/adapters.js';

// 各社のAPIの形を模した試験用サーバー。実際のAPIとの一致は、実キーでの確認が必要（未確認）
const seen: { url: string; headers: any; body: any }[] = [];
const srv = http.createServer((req, res) => {
  let b = ''; req.on('data', d => b += d); req.on('end', () => {
    const body = b ? JSON.parse(b) : null; seen.push({ url: req.url!, headers: req.headers, body });
    const send = (o: any, s = 200) => { res.writeHead(s, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
    if (req.url === '/v1/responses') return send({ output: [{ type: 'web_search_call' }, { type: 'message', content: [{ type: 'output_text', text: '答え', annotations: [{ type: 'url_citation', url: 'https://a.test/1', title: 'A' }] }] }], usage: { input_tokens: 11, output_tokens: 7 } });
    if (req.url === '/v1/messages') return send({ content: [{ type: 'server_tool_use' }, { type: 'web_search_tool_result', content: [{ url: 'https://b.test/1', title: 'B' }] }, { type: 'text', text: '答え', citations: [{ url: 'https://b.test/2', title: 'B2' }] }], usage: { input_tokens: 5, output_tokens: 3 } });
    if (req.url!.startsWith('/v1beta/models/') && req.url!.includes(':generateContent')) return send({ candidates: [{ content: { parts: [{ text: '答え' }] }, groundingMetadata: { groundingChunks: [{ web: { uri: 'https://c.test/1', title: 'C' } }] } }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2 } });
    if (req.url === '/chat/completions') return send({ choices: [{ message: { content: '{"ok":true}' } }], usage: { prompt_tokens: 9, completion_tokens: 1 } });
    if (req.url === '/limited') return send({ error: 'rate' }, 429);
    if (req.url === '/v1/models') return send({ data: [{ id: 'm1' }, { id: 'm2' }] });
    if (req.url!.startsWith('/v1beta/models?')) return send({ models: [{ name: 'models/g1' }] });
    send({ error: 'not found' }, 404);
  });
});
await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(srv.address() as any).port}`;
after(() => srv.close());

test('OpenAI：Responses API・内蔵のWeb検索ツール・出典の取り出し', async () => {
  const r = await openaiAdapter({ kind: 'openai', baseUrl: base, apiKey: 'K', modelName: 'm' }, { prompt: 'p', search: true, searchOpts: { allow: ['a.test'] } });
  const s = seen.at(-1)!;
  assert.equal(s.headers.authorization, 'Bearer K');
  assert.deepEqual(s.body.tools, [{ type: 'web_search' }]);
  assert.match(s.body.input, /a\.test/);
  assert.deepEqual(r.sources, [{ url: 'https://a.test/1', title: 'A' }]);
  assert.equal(r.inTokens, 11);
});
test('Claude：Messages API・Web検索ツール・許可ドメイン', async () => {
  const r = await anthropicAdapter({ kind: 'anthropic', baseUrl: base, apiKey: 'K', modelName: 'm' }, { prompt: 'p', search: true, searchOpts: { allow: ['b.test'] }, system: 's' });
  const s = seen.at(-1)!;
  assert.equal(s.headers['x-api-key'], 'K');
  assert.equal(s.headers['anthropic-version'], '2023-06-01');
  assert.equal(s.body.tools[0].type, 'web_search_20250305');
  assert.deepEqual(s.body.tools[0].allowed_domains, ['b.test']);
  assert.equal(s.body.system, 's');
  assert.deepEqual(r.sources.map(x => x.url).sort(), ['https://b.test/1', 'https://b.test/2']);
});
test('Gemini：generateContent・検索による裏付け・出典', async () => {
  const r = await geminiAdapter({ kind: 'gemini', baseUrl: base, apiKey: 'K', modelName: 'gem-x' }, { prompt: 'p', search: true });
  const s = seen.at(-1)!;
  assert.equal(s.url, '/v1beta/models/gem-x:generateContent');
  assert.equal(s.headers['x-goog-api-key'], 'K');
  assert.deepEqual(s.body.tools, [{ google_search: {} }]);
  assert.deepEqual(r.sources, [{ url: 'https://c.test/1', title: 'C' }]);
});
test('DeepSeek・任意のモデル：OpenAI互換のchat/completions。検索は持たない', async () => {
  const r = await compatAdapter({ kind: 'custom', baseUrl: base, apiKey: 'K', modelName: 'x' }, { prompt: 'p', json: true });
  const s = seen.at(-1)!;
  assert.deepEqual(s.body.response_format, { type: 'json_object' });
  assert.deepEqual(r.sources, []);
  assert.equal(r.text, '{"ok":true}');
});
test('モデル一覧：返せる提供元は取得し、返せなければ空', async () => {
  assert.deepEqual(await listModels('openai', base, 'K'), ['m1', 'm2']);
  assert.deepEqual(await listModels('gemini', base, 'K'), ['g1']);
  assert.deepEqual(await listModels('custom', base + '/nowhere', 'K'), []);
});
test('レート制限は再試行され、それでも失敗したら理由つきで残る', async () => {
  const { harness } = await import('./fake.js');
  const h = await harness();
  let n = 0;
  h.app.llm.adapters.fake = async () => { n++; const { HttpError } = await import('../src/util.js'); throw new HttpError(429, 'rate'); };
  const tried: string[] = [];
  await assert.rejects(h.app.llm.call('write', { prompt: 'x' }, { tried }));
  assert.equal(n, 3);
  assert.equal(tried.length, 3);
  h.close();
});
