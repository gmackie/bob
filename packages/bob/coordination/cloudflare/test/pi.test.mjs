import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryStorage } from '@earendil-works/pi-durable';
import { runPi } from '../pi.mjs';

test('Pi Durable goes through AI Gateway, calls only scoped tools and counts usage', async t => {
  const calls = [], writes = [];
  const env = { ACCOUNT_ID: 'abc', GATEWAY_ID: 'bob', MODEL: 'openai/gpt-4.1-mini', GATEWAY_TOKEN: 'private-token' };
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const req = new Request(url, init);
    assert.equal(req.headers.get('authorization'), null);
    const body = await req.json();
    calls.push({ url: req.url, auth: req.headers.get('cf-aig-authorization'), body });
    const delta = calls.length === 1 ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call_1', type: 'function',
      function: { name: 'write_file', arguments: JSON.stringify({ path: 'a.js', text: 'hello' }) } }] }
      : { role: 'assistant', content: 'Ready to verify' };
    const data = { id: 'chat', object: 'chat.completion.chunk', created: 1, model: env.MODEL, choices: [
      { index: 0, delta, finish_reason: calls.length === 1 ? 'tool_calls' : 'stop' }],
      usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } };
    return new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const result = await runPi({ storage: new MemoryStorage(), env,
    request: { requestId: 'req', work: { title: 'Task', instructions: 'Edit', acceptanceCriteria: ['Test'] } },
    files: { write: async (...args) => { writes.push(args); return 'saved'; } } });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://gateway.ai.cloudflare.com/v1/abc/bob/compat/chat/completions');
  assert.equal(calls[0].auth, 'Bearer private-token');
  assert.equal(calls[0].body.model, env.MODEL);
  assert.ok(!JSON.stringify(calls[0].body).includes(env.GATEWAY_TOKEN));
  assert.deepEqual(calls[0].body.tools.map(t => t.function.name).sort(), ['list_files', 'read_file', 'write_file']);
  assert.deepEqual(writes, [['a.js', 'hello']]);
  assert.deepEqual(result, { inputTokens: 20, outputTokens: 8 });
});
