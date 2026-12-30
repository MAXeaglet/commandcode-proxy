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
