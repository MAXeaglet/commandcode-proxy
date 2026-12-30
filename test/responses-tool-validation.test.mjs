import { test } from 'node:test';
import assert from 'node:assert/strict';
import { convertResponsesToChat } from '../src/adapters/openai-responses-codec.mjs';
import { setup } from './helpers.mjs';

const call = (id) => ({ type: 'function_call', call_id: id, name: 'f', arguments: '{}' });
const output = (id) => ({ type: 'function_call_output', call_id: id, output: id });
const tool = (name) => ({ type: 'function', name });
const ns = (name, child) => ({ type: 'namespace', name, tools: [tool(child)] });

test('flattening rejects namespace and ordinary name collisions in either order', () => {
  for (const tools of [[ns('a', 'b__c'), ns('a__b', 'c')], [ns('a', 'b'), tool('a__b')], [tool('a__b'), ns('a', 'b')]]) {
    assert.throws(() => convertResponsesToChat({ tools, input: 'hi' }), /collision/);
  }
  assert.throws(() => convertResponsesToChat({ tools: [tool('a__b')], input: [{ ...call('x'), namespace: 'a', name: 'b' }, output('x')] }), /collision/);
});

test('parallel outputs match IDs even in reverse order with intervening message', () => {
  const { messages } = convertResponsesToChat({ input: [call('a'), call('b'), output('b'), { role: 'user', content: 'later' }, output('a')] });
  assert.deepEqual(messages.map(m => m.role), ['assistant', 'tool', 'tool', 'user']);
  assert.deepEqual(messages.filter(m => m.role === 'tool').map(m => m.tool_call_id), ['b', 'a']);
});

test('invalid historical call IDs and incomplete runs are rejected', () => {
  const cases = [
    [call('a'), call('a'), output('a')],
    [call('a'), call('b'), output('a'), output('a')],
    [call('a'), output('unknown')],
    [output('unknown')],
    [call('a')],
    [call('a'), { role: 'assistant', content: 'next' }],
    [call(undefined)],
    [call('a'), output(undefined)],
  ];
  for (const input of cases) assert.throws(() => convertResponsesToChat({ input }), /call_id|tool output/i);
});

test('unsupported custom formats and invalid history return HTTP 400', async () => {
  const s = await setup();
  try {
    for (const body of [{ input: 'hi', tools: [{ type: 'custom', name: 'patch', format: { type: 'grammar', syntax: 'lark', definition: 'start: X' } }] }, { input: [call('a'), output('bad')] }, { input: 'hi', tools: [ns('a', 'b'), tool('a__b')] }]) {
      const res = await s.proxy.post('/v1/responses', { model: 'm', ...body }, { Authorization: 'Bearer user_test' });
      assert.equal(res.status, 400);
    }
  } finally { await s.close(); }
});
