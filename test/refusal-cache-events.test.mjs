// refusal / content_filter 归一、cache-write-tokens 兜底与扩展事件静默兼容。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.mjs';

const AUTH = { Authorization: 'Bearer user_test' };

const finish = (reason, outputTokens = 3) => [
  '{"type":"text-start"}',
  '{"type":"text-delta","text":"request declined"}',
  '{"type":"text-end"}',
  `{"type":"finish","finishReason":"${reason}","totalUsage":{"inputTokens":9,"outputTokens":${outputTokens}}}`,
];

const onlyFinish = (reason) => [
  `{"type":"finish","finishReason":"${reason}","totalUsage":{"inputTokens":9,"outputTokens":0}}`,
];

async function postChat(s, body) {
  return s.proxy.post('/v1/chat/completions', body, AUTH);
}

async function postAnthropic(s, body) {
  return s.proxy.post('/v1/messages', body, { 'x-api-key': 'user_test' });
}

async function postResponses(s, body) {
  return s.proxy.post('/v1/responses', body, AUTH);
}

test('refusal：OpenAI Chat 流式映射为合法 finish_reason=content_filter', async () => {
  const s = await setup({ ndjson: finish('refusal') });
  try {
    const r = await postChat(s, {
      model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }],
    });
    const text = await r.text();
    assert.equal(r.status, 200);
    assert.ok(text.includes('"finish_reason":"content_filter"'));
    assert.ok(!text.includes('"finish_reason":"refusal"'));
    assert.ok(text.includes('[DONE]'));
  } finally { await s.close(); }
});

test('refusal：OpenAI Chat 非流式映射为 content_filter', async () => {
  const s = await setup({ ndjson: finish('content_filter') });
  try {
    const r = await postChat(s, {
      model: 'm', messages: [{ role: 'user', content: 'hi' }],
    });
    const json = await r.json();
    assert.equal(r.status, 200);
    assert.equal(json.choices[0].finish_reason, 'content_filter');
  } finally { await s.close(); }
});

test('refusal：content-filter 别名同样归一化', async () => {
  const s = await setup({ ndjson: finish('content-filter') });
  try {
    const r = await postChat(s, {
      model: 'm', messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal((await r.json()).choices[0].finish_reason, 'content_filter');
  } finally { await s.close(); }
});

test('refusal：Anthropic 流式/非流式均透出原生 stop_reason=refusal', async () => {
  const s = await setup({ ndjson: finish('content_filter') });
  try {
    const streamRes = await postAnthropic(s, {
      model: 'm', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hi' }],
    });
    const streamText = await streamRes.text();
    assert.ok(streamText.includes('"stop_reason":"refusal"'));
    assert.ok(streamText.includes('event: message_stop'));
    assert.ok(!streamText.includes('event: error'));

    const jsonRes = await postAnthropic(s, {
      model: 'm', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }],
    });
    const json = await jsonRes.json();
    assert.equal(json.stop_reason, 'refusal');
  } finally { await s.close(); }
});

test('refusal：Responses 流式/非流式均报 incomplete + content_filter', async () => {
  const s = await setup({ ndjson: finish('refusal') });
  try {
    const streamRes = await postResponses(s, { model: 'm', stream: true, input: 'hi' });
    const streamText = await streamRes.text();
    assert.ok(streamText.includes('event: response.incomplete'));
    assert.ok(streamText.includes('"reason":"content_filter"'));
    assert.ok(!streamText.includes('event: response.completed'));
    assert.ok(streamText.includes('request declined'), '拒绝文本必须保留，不能丢回答');

    const jsonRes = await postResponses(s, { model: 'm', input: 'hi' });
    const json = await jsonRes.json();
    assert.equal(json.status, 'incomplete');
    assert.deepEqual(json.incomplete_details, { reason: 'content_filter' });
    assert.equal(json.output_text, 'request declined');
  } finally { await s.close(); }
});

test('refusal 零输出不能被误报成 429 empty response（三协议）', async () => {
  const s = await setup({ ndjson: onlyFinish('refusal') });
  try {
    const chat = await postChat(s, {
      model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }],
    });
    const chatText = await chat.text();
    assert.equal(chat.status, 200);
    assert.ok(chatText.includes('"finish_reason":"content_filter"'));
    assert.ok(!chatText.includes('Empty response from upstream'));

    const anthropic = await postAnthropic(s, {
      model: 'm', max_tokens: 100, stream: true, messages: [{ role: 'user', content: 'hi' }],
    });
    const anthropicText = await anthropic.text();
    assert.ok(anthropicText.includes('"stop_reason":"refusal"'));
    assert.ok(!anthropicText.includes('Empty response from upstream'));

    const responses = await postResponses(s, { model: 'm', stream: true, input: 'hi' });
    const responsesText = await responses.text();
    assert.ok(responsesText.includes('event: response.incomplete'));
    assert.ok(!responsesText.includes('Empty response from upstream'));
  } finally { await s.close(); }
});

test('cache-write-tokens：Anthropic 与 Responses 在 usage 未给出时采用事件值', async () => {
  const ndjson = [
    '{"type":"text-start"}',
    '{"type":"text-delta","text":"hello"}',
    '{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":100,"outputTokens":3,"inputTokenDetails":{"cacheWriteTokens":0}}}',
    '{"type":"cache-write-tokens","cacheWriteTokens":42}',
  ];
  const s = await setup({ ndjson });
  try {
    const a = await (await postAnthropic(s, {
      model: 'm', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }],
    })).json();
    assert.equal(a.usage.cache_creation_input_tokens, 42);

    const r = await (await postResponses(s, { model: 'm', input: 'hi' })).json();
    assert.equal(r.usage.input_tokens_details.cache_write_tokens, 42);
  } finally { await s.close(); }
});

test('上游扩展事件不产生 Unknown CC event type 日志', async () => {
  const ndjson = [
    '{"type":"tool-input-start"}',
    '{"type":"tool-input-delta","delta":"{}"}',
    '{"type":"file"}',
    '{"type":"source"}',
    '{"type":"abort"}',
    '{"type":"cache-write-tokens","cacheWriteTokens":1}',
    '{"type":"text-start"}',
    '{"type":"text-delta","text":"ok"}',
    '{"type":"finish","finishReason":"stop","totalUsage":{"inputTokens":9,"outputTokens":1}}',
  ];
  const s = await setup({ ndjson });
  try {
    const r = await postChat(s, {
      model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(r.status, 200);
    assert.ok((await r.text()).includes('ok'));
    const logs = await s.proxy.waitLog(/CC Proxy started/);
    assert.ok(!logs.includes('Unknown CC event type'), logs);
  } finally { await s.close(); }
});

function sseEvent(text, name) {
  const lines = text.split('\n\n');
  const block = lines.find(line => line.startsWith(`event: ${name}\n`));
  assert.ok(block, `missing ${name}: ${text}`);
  return JSON.parse(block.split('\n').find(line => line.startsWith('data: ')).slice(6));
}

for (const [label, events, expected] of [
  ['事件先于零 usage', [{ type: 'cache-write-tokens', cacheWriteTokens: 42 }, { type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 100, outputTokens: 3, inputTokenDetails: { cacheWriteTokens: 0 } } }], 42],
  ['正 usage 先于事件', [{ type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 100, outputTokens: 3, inputTokenDetails: { cacheWriteTokens: 10 } } }, { type: 'cache-write-tokens', cacheWriteTokens: 42 }], 10],
  ['重复事件最后有效值', [{ type: 'cache-write-tokens', cacheWriteTokens: 11 }, { type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 100, outputTokens: 3 } }, { type: 'cache-write-tokens', cacheWriteTokens: 42 }, { type: 'cache-write-tokens', cacheWriteTokens: -1 }], 42],
  ['没有 usage', [{ type: 'cache-write-tokens', cacheWriteTokens: 42 }, { type: 'finish', finishReason: 'stop' }], 0],
]) {
  test(`cache 写入：${label}，Anthropic 与 Responses 流式和非流式一致`, async () => {
    const s = await setup({ ndjson: [{ type: 'text-delta', text: 'hello' }, ...events].map(JSON.stringify) });
    try {
      const body = { model: 'm', max_tokens: 100, messages: [{ role: 'user', content: 'hi' }] };
      const a = await (await postAnthropic(s, body)).json();
      const as = sseEvent(await (await postAnthropic(s, { ...body, stream: true })).text(), 'message_delta');
      assert.equal(a.usage.cache_creation_input_tokens, expected);
      assert.equal(as.usage.cache_creation_input_tokens, expected);
      const r = await (await postResponses(s, { model: 'm', input: 'hi' })).json();
      const rs = sseEvent(await (await postResponses(s, { model: 'm', input: 'hi', stream: true })).text(), 'response.completed');
      assert.equal(r.usage.input_tokens_details.cache_write_tokens, expected);
      assert.equal(rs.response.usage.input_tokens_details.cache_write_tokens, expected);
    } finally { await s.close(); }
  });
}

test('零输出 refusal：三协议清除全部缓存计数且 Anthropic 输出保持零', async () => {
  const s = await setup({ ndjson: [
    JSON.stringify({ type: 'cache-write-tokens', cacheWriteTokens: 42 }),
    JSON.stringify({ type: 'finish', finishReason: 'refusal', totalUsage: { inputTokens: 100, outputTokens: 0, cachedInputTokens: 20, inputTokenDetails: { noCacheTokens: 38, cacheReadTokens: 20, cacheWriteTokens: 42 } } }),
  ] });
  try {
    for (const stream of [false, true]) {
      const chat = await postChat(s, { model: 'm', stream, messages: [{ role: 'user', content: 'hi' }] });
      const c = stream ? JSON.parse((await chat.text()).split('\n').filter(x => x.startsWith('data: {')).map(x => x.slice(6)).find(x => JSON.parse(x).usage)) : await chat.json();
      assert.equal(c.usage.prompt_tokens, 0);
      assert.equal(c.usage.prompt_tokens_details.cached_tokens, 0);
      const ar = await postAnthropic(s, { model: 'm', max_tokens: 100, stream, messages: [{ role: 'user', content: 'hi' }] });
      const a = stream ? sseEvent(await ar.text(), 'message_delta') : await ar.json();
      assert.deepEqual([a.usage.input_tokens, a.usage.output_tokens, a.usage.cache_read_input_tokens, a.usage.cache_creation_input_tokens], [0, 0, 0, 0]);
      const rr = await postResponses(s, { model: 'm', stream, input: 'hi' });
      const r = stream ? sseEvent(await rr.text(), 'response.incomplete').response : await rr.json();
      assert.deepEqual([r.usage.input_tokens, r.usage.output_tokens, r.usage.input_tokens_details.cached_tokens, r.usage.input_tokens_details.cache_write_tokens], [0, 0, 0, 0]);
    }
  } finally { await s.close(); }
});

for (const [label, finishEvent, eventFirst] of [
  ['无 usage，事件在 finish 前', { type: 'finish', finishReason: 'refusal' }, true],
  ['无 usage，事件在 finish 后', { type: 'finish', finishReason: 'refusal' }, false],
  ['usage 缺少输入总数', { type: 'finish', finishReason: 'stop', totalUsage: { outputTokens: 3, cachedInputTokens: 20, inputTokenDetails: { noCacheTokens: 7, cacheReadTokens: 20 } } }, true],
  ['usage 输入总数为零', { type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 0, outputTokens: 3, cachedInputTokens: 20 } }, false],
]) {
  test(`无法核实输入总数：${label}，三协议两种模式均清零输入及缓存`, async () => {
    const cacheEvent = { type: 'cache-write-tokens', cacheWriteTokens: 42 };
    const events = eventFirst ? [cacheEvent, finishEvent] : [finishEvent, cacheEvent];
    const s = await setup({ ndjson: [{ type: 'text-delta', text: 'hello' }, ...events].map(JSON.stringify) });
    try {
      for (const stream of [false, true]) {
        const cr = await postChat(s, { model: 'm', stream, messages: [{ role: 'user', content: 'hi' }] });
        assert.equal(cr.status, 200);
        const c = stream ? (await cr.text()).split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6))).find(chunk => chunk.usage) : await cr.json();
        assert.deepEqual([c.usage.prompt_tokens, c.usage.prompt_tokens_details.cached_tokens], [0, 0]);
        const ar = await postAnthropic(s, { model: 'm', max_tokens: 100, stream, messages: [{ role: 'user', content: 'hi' }] });
        assert.equal(ar.status, 200);
        const a = stream ? sseEvent(await ar.text(), 'message_delta') : await ar.json();
        assert.deepEqual([a.usage.input_tokens, a.usage.cache_read_input_tokens, a.usage.cache_creation_input_tokens], [0, 0, 0]);
        const rr = await postResponses(s, { model: 'm', stream, input: 'hi' });
        assert.equal(rr.status, 200);
        const r = stream ? sseEvent(await rr.text(), finishEvent.finishReason === 'refusal' ? 'response.incomplete' : 'response.completed').response : await rr.json();
        assert.deepEqual([r.usage.input_tokens, r.usage.input_tokens_details.cached_tokens, r.usage.input_tokens_details.cache_write_tokens], [0, 0, 0]);
      }
    } finally { await s.close(); }
  });
}
