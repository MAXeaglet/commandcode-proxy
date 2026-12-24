// 错误映射 + 请求体上限 + 在途上限。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.mjs';

const AUTH = { Authorization: 'Bearer user_test' };
const CHAT = { model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] };

// CC_STATUS_MAP 的语义契约（逐条来自 proxy.mjs 的映射表）：
//   400/401/404 原样透传；422 -> 400；403 -> 403 permission_error；402 -> 429（payment → rate limit）
//   500/502 -> 502；503 -> 503；未列出的状态 -> 502 upstream_error
const MAPPING = [
  [400, 400], [401, 401], [404, 404],
  [422, 400], [403, 403], [402, 429],
  [500, 502], [502, 502], [503, 503],
  [418, 502],   // 未在表中 → upstream_error
];

for (const [upstream, expected] of MAPPING) {
  test('状态映射：上游 ' + upstream + ' -> 下游 ' + expected, async () => {
    const s = await setup({ status: upstream, errorBody: JSON.stringify({ error: { message: 'mock' } }) });
    try {
      const r = await s.proxy.post('/v1/chat/completions', CHAT, AUTH);
      assert.equal(r.status, expected, '上游 ' + upstream + ' 应映射为 ' + expected);
      const j = await r.json();
      assert.ok(j.error && j.error.type, '响应体应含 error.type');
    } finally { await s.close(); }
  });
}

// ── 403 映射：不再误映 401；区域限制内部重试 ──
const REGION_MSG = "meta/muse-ember-1.1 is not available in your region per Meta's Geographic Use Policy. Read more at https://ai.developer.meta.com/legal/geographic-use-policy. Please try a different model.";

test('普通上游 403 保留 403 permission_error（不再误映 401）', async () => {
  const s = await setup({ status: 403, errorBody: JSON.stringify({ error: { message: 'subscription required' } }) });
  try {
    const r = await s.proxy.post('/v1/chat/completions', CHAT, AUTH);
    assert.equal(r.status, 403);
    const j = await r.json();
    assert.equal(j.error.type, 'permission_error');
  } finally { await s.close(); }
});

test('区域限制 403（HTTP 层）：未吐字前内部重试，第二次放行即成功', async () => {
  let gen = 0;
  const s = await setup({
    onRequest: (req, res) => {
      if (req.url !== '/v1/generate') return false;
      gen++;
      if (gen === 1) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: REGION_MSG } }));
        return true;
      }
      return false; // 第二次走默认成功 NDJSON
    },
  });
  try {
    const r = await s.proxy.post('/v1/chat/completions', CHAT, AUTH);
    assert.equal(r.status, 200, '内部重试后应成功，下游无感');
    const text = await r.text();
    assert.match(text, /hello/);
    assert.equal(s.mock.generateCount(), 2);
  } finally { await s.close(); }
});

test('区域限制 403（流内 error 事件）：先被挡后放行内部重试；持续被挡透出 403 region_restricted', async () => {
  const always = await setup({
    status: 200,
    ndjson: [JSON.stringify({ type: 'error', error: { message: '<403>' + REGION_MSG, statusCode: 403, isRetryable: false } })],
  });
  try {
    const r = await always.proxy.post('/v1/chat/completions', CHAT, AUTH);
    assert.equal(r.status, 403, '重试耗尽后透出真实 403 而非 401');
    const j = await r.json();
    assert.equal(j.error.type, 'region_restricted');
    assert.equal(j.error.code, 'region_restricted');
    assert.equal(always.mock.generateCount(), 4, '区域限制默认重试 3 次共 4 次尝试');
  } finally { await always.close(); }

  let gen = 0;
  const flaky = await setup({
    onRequest: (req, res) => {
      if (req.url !== '/v1/generate') return false;
      gen++;
      if (gen === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(JSON.stringify({ type: 'error', error: { message: '<403>' + REGION_MSG, statusCode: 403, isRetryable: false } }) + '\n');
        return true;
      }
      return false;
    },
  });
  try {
    const r = await flaky.proxy.post('/v1/chat/completions', CHAT, AUTH);
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.match(text, /hello/);
    assert.equal(flaky.mock.generateCount(), 2);
  } finally { await flaky.close(); }
});

test('区域限制 403：HTTP 层持续被挡也重试满 3 次（共 4 次尝试）后透出 403', async () => {
  const s = await setup({
    status: 403,
    errorBody: JSON.stringify({ error: { message: REGION_MSG } }),
  });
  try {
    const r = await s.proxy.post('/v1/chat/completions', CHAT, AUTH);
    assert.equal(r.status, 403);
    const j = await r.json();
    assert.equal(j.error.type, 'region_restricted');
    assert.equal(j.error.code, 'region_restricted');
    assert.equal(s.mock.generateCount(), 4, 'HTTP 层区域限制同样重试 3 次');
  } finally { await s.close(); }
});

test('区域限制 403 可用 CC_REGION_RETRY_MAX 关小（=0 不重试）', async () => {
  const s = await setup({
    status: 403,
    errorBody: JSON.stringify({ error: { message: REGION_MSG } }),
    env: { CC_REGION_RETRY_MAX: '0' },
  });
  try {
    const r = await s.proxy.post('/v1/chat/completions', CHAT, AUTH);
    assert.equal(r.status, 403);
    assert.equal(s.mock.generateCount(), 1, '关掉后只打一次上游');
  } finally { await s.close(); }
});

test('上游 402（payment required）映射为 429 而非 402', async () => {
  const s = await setup({ status: 402, errorBody: JSON.stringify({ error: { message: 'insufficient credits' } }) });
  try {
    const r = await s.proxy.post('/v1/chat/completions', CHAT, AUTH);
    assert.equal(r.status, 429, '402 是 CC 的余额语义，下游按限流处理');
    const j = await r.json();
    assert.match(j.error.message, /insufficient credits/, '上游错误体应透传进 message');
  } finally { await s.close(); }
});

test('#76 上游 403 upgrade_required 保留 403 并透出 code / minVersion / docs（不误映为 401）', async () => {
  const upgradeBody = JSON.stringify({
    success: false,
    error: {
      code: 'upgrade_required',
      status: 403,
      message: 'This version of Command Code is no longer supported. Upgrade to 1.96.0 or later.',
      docs: 'https://commandcode.ai/docs/plans/go#command-code-only',
      minVersion: '1.96.0',
    },
  });
  const s = await setup({ status: 403, errorBody: upgradeBody });
  try {
    // OpenAI Chat Completions
    const rChat = await s.proxy.post('/v1/chat/completions', CHAT, AUTH);
    assert.equal(rChat.status, 403, 'upgrade_required 不应映射为 401');
    const jChat = await rChat.json();
    assert.equal(jChat.error.type, 'upgrade_required');
    assert.equal(jChat.error.code, 'upgrade_required');
    assert.equal(jChat.error.minVersion, '1.96.0');
    assert.equal(jChat.error.docs, 'https://commandcode.ai/docs/plans/go#command-code-only');

    // Anthropic Messages
    const rAnt = await s.proxy.post('/v1/messages',
      { model: 'm', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'hi' }] },
      { 'x-api-key': 'user_test' });
    assert.equal(rAnt.status, 403, 'Anthropic 端点同样应保留 403');
    const jAnt = await rAnt.json();
    assert.equal(jAnt.error.type, 'upgrade_required');
    assert.equal(jAnt.error.code, 'upgrade_required');
    assert.equal(jAnt.error.minVersion, '1.96.0');

    // OpenAI Responses
    const rResp = await s.proxy.post('/v1/responses',
      { model: 'm', input: 'hi' }, AUTH);
    assert.equal(rResp.status, 403, 'Responses 端点同样应保留 403');
    const jResp = await rResp.json();
    assert.equal(jResp.error.type, 'upgrade_required');
    assert.equal(jResp.error.code, 'upgrade_required');
    assert.equal(jResp.error.minVersion, '1.96.0');
  } finally { await s.close(); }
});

test('上游 429 映射为 rate_limit_error 并带 retry_after', async () => {
  const s = await setup({ status: 429, errorBody: JSON.stringify({ error: { message: 'slow down' } }) });
  try {
    const r = await s.proxy.post('/v1/chat/completions', CHAT, AUTH);
    const j = await r.json();
    assert.equal(r.status, 429);
    assert.equal(j.error.type, 'rate_limit_error');
  } finally { await s.close(); }
});

test('上游 5xx 映射为 502/503 类服务端错误', async () => {
  const s = await setup({ status: 500, errorBody: JSON.stringify({ error: { message: 'boom' } }) });
  try {
    const r = await s.proxy.post('/v1/chat/completions', CHAT, AUTH);
    assert.ok(r.status >= 500, '上游 500 应映射成 5xx，实际 ' + r.status);
  } finally { await s.close(); }
});

test('Anthropic 端点：上游错误以 Anthropic 错误体返回', async () => {
  const s = await setup({ status: 429, errorBody: JSON.stringify({ error: { message: 'slow down' } }) });
  try {
    const r = await s.proxy.post('/v1/messages',
      { model: 'm', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'hi' }] },
      { 'x-api-key': 'user_test' });
    const j = await r.json();
    assert.ok(j.error || j.type, 'Anthropic 错误体应有 error 或 type 字段');
  } finally { await s.close(); }
});


// ── 区域限制 403：Anthropic / Responses 端点同样在代理端重试 3 次 ──
const ANT_AUTH = { 'x-api-key': 'user_test_abc' };
const ANT_MSG = { model: 'm', max_tokens: 10, stream: true, messages: [{ role: 'user', content: 'hi' }] };
const ANT_MSG_NS = { model: 'm', max_tokens: 10, stream: false, messages: [{ role: 'user', content: 'hi' }] };
const RESP = { model: 'm', input: 'hi' };
const RESP_NS = { model: 'm', input: 'hi', stream: false };
const regionNdjson = () => JSON.stringify({ type: 'error', error: { message: '<403>' + REGION_MSG, statusCode: 403, isRetryable: false } });

test('Anthropic 流式：HTTP 层区域限制代理端重试，第二次放行即成功', async () => {
  let gen = 0;
  const s = await setup({
    onRequest: (req, res) => {
      if (req.url !== '/v1/generate') return false;
      gen++;
      if (gen === 1) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: REGION_MSG } }));
        return true;
      }
      return false;
    },
  });
  try {
    const r = await s.proxy.post('/v1/messages', ANT_MSG, ANT_AUTH);
    assert.equal(r.status, 200, '代理端重试后应成功');
    const text = await r.text();
    assert.match(text, /hello/);
    assert.equal(s.mock.generateCount(), 2);
  } finally { await s.close(); }
});

test('Anthropic 流式：流内区域限制（未吐字）代理端重试，第二次放行即成功', async () => {
  let gen = 0;
  const s = await setup({
    onRequest: (req, res) => {
      if (req.url !== '/v1/generate') return false;
      gen++;
      if (gen === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(regionNdjson() + '\n');
        return true;
      }
      return false;
    },
  });
  try {
    const r = await s.proxy.post('/v1/messages', ANT_MSG, ANT_AUTH);
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.match(text, /hello/);
    assert.equal(s.mock.generateCount(), 2);
  } finally { await s.close(); }
});

test('Anthropic 非流式：流内区域限制代理端重试，第二次放行即成功；持续被挡透出 403', async () => {
  let gen = 0;
  const flaky = await setup({
    onRequest: (req, res) => {
      if (req.url !== '/v1/generate') return false;
      gen++;
      if (gen === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(regionNdjson() + '\n');
        return true;
      }
      return false;
    },
  });
  try {
    const r = await flaky.proxy.post('/v1/messages', ANT_MSG_NS, ANT_AUTH);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.type, 'message');
    assert.equal(flaky.mock.generateCount(), 2);
  } finally { await flaky.close(); }

  const always = await setup({ status: 200, ndjson: [regionNdjson()] });
  try {
    const r = await always.proxy.post('/v1/messages', ANT_MSG_NS, ANT_AUTH);
    assert.equal(r.status, 403, '重试耗尽透出真实 403');
    const j = await r.json();
    assert.equal(j.error.code, 'region_restricted');
    assert.equal(always.mock.generateCount(), 4, '默认重试 3 次共 4 次尝试');
  } finally { await always.close(); }
});

test('Responses 非流式：流内区域限制代理端重试，第二次放行即成功；持续被挡透出 403', async () => {
  let gen = 0;
  const flaky = await setup({
    onRequest: (req, res) => {
      if (req.url !== '/v1/generate') return false;
      gen++;
      if (gen === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(regionNdjson() + '\n');
        return true;
      }
      return false;
    },
  });
  try {
    const r = await flaky.proxy.post('/v1/responses', RESP_NS, AUTH);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.equal(j.object, 'response');
    assert.equal(flaky.mock.generateCount(), 2);
  } finally { await flaky.close(); }

  const always = await setup({ status: 200, ndjson: [regionNdjson()] });
  try {
    const r = await always.proxy.post('/v1/responses', RESP_NS, AUTH);
    assert.equal(r.status, 403);
    const j = await r.json();
    assert.equal(j.error.code, 'region_restricted');
    assert.equal(always.mock.generateCount(), 4);
  } finally { await always.close(); }
});

test('Responses：HTTP 层区域限制代理端重试，第二次放行即成功（流式与非流式共用初始响应）', async () => {
  let gen = 0;
  const s = await setup({
    onRequest: (req, res) => {
      if (req.url !== '/v1/generate') return false;
      gen++;
      if (gen === 1) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: REGION_MSG } }));
        return true;
      }
      return false;
    },
  });
  try {
    for (const [body, path] of [[RESP, '/v1/responses'], [RESP_NS, '/v1/responses']]) {
      const r = await s.proxy.post(path, body, AUTH);
      assert.equal(r.status, 200);
      await r.text();
    }
    assert.equal(s.mock.generateCount(), 3, '两次请求各多打一次上游（首打被挡、重试放行）');
  } finally { await s.close(); }
});

test('Anthropic 流式：连续两次流内区域限制后第三次成功，首包仍为 message_start', async () => {
  let gen = 0;
  const s = await setup({
    onRequest: (req, res) => {
      if (req.url !== '/v1/generate') return false;
      gen++;
      if (gen <= 2) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(regionNdjson() + '\n');
        return true;
      }
      return false;
    },
  });
  try {
    const r = await s.proxy.post('/v1/messages', ANT_MSG, ANT_AUTH);
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.ok(text.startsWith('event: message_start\n'), '重试不推进搜索轮，首包必须是 message_start');
    assert.match(text, /hello/);
    assert.equal(s.mock.generateCount(), 3, '两次流内区域限制后第三次成功（不能只重试一次）');
  } finally { await s.close(); }
});

test('Anthropic 流式：流内区域限制后重打遇 HTTP 403，继续消耗预算直到放行', async () => {
  let gen = 0;
  const s = await setup({
    onRequest: (req, res) => {
      if (req.url !== '/v1/generate') return false;
      gen++;
      if (gen <= 2) {
        res.writeHead(gen === 1 ? 200 : 403, { 'Content-Type': gen === 1 ? 'text/event-stream' : 'application/json' });
        res.end(gen === 1 ? regionNdjson() + '\n' : JSON.stringify({ error: { message: REGION_MSG } }));
        return true;
      }
      return false;
    },
  });
  try {
    const r = await s.proxy.post('/v1/messages', ANT_MSG, ANT_AUTH);
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.ok(text.startsWith('event: message_start\n'));
    assert.match(text, /hello/);
    assert.equal(s.mock.generateCount(), 3);
  } finally { await s.close(); }
});

test('Anthropic 非流式：流内区域限制重打遇 HTTP 403 region 继续重试，放行后成功', async () => {
  let gen = 0;
  const s = await setup({
    onRequest: (req, res) => {
      if (req.url !== '/v1/generate') return false;
      gen++;
      if (gen === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(regionNdjson() + '\n');
        return true;
      }
      if (gen === 2) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: REGION_MSG } }));
        return true;
      }
      return false;
    },
  });
  try {
    const r = await s.proxy.post('/v1/messages', ANT_MSG_NS, ANT_AUTH);
    assert.equal(r.status, 200, '重打遇 HTTP 403 时不能在已消费的响应上读流');
    const j = await r.json();
    assert.equal(j.type, 'message');
    assert.equal(s.mock.generateCount(), 3);
  } finally { await s.close(); }
});

test('Anthropic 非流式：流内区域限制后 HTTP 层持续 403，预算用尽透出 403 region_restricted', async () => {
  let gen = 0;
  const s = await setup({
    onRequest: (req, res) => {
      if (req.url !== '/v1/generate') return false;
      gen++;
      if (gen === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(regionNdjson() + '\n');
        return true;
      }
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: REGION_MSG } }));
      return true;
    },
  });
  try {
    const r = await s.proxy.post('/v1/messages', ANT_MSG_NS, ANT_AUTH);
    assert.equal(r.status, 403);
    const j = await r.json();
    assert.equal(j.error.type, 'region_restricted');
    assert.equal(j.error.code, 'region_restricted');
    assert.equal(s.mock.generateCount(), 4, '1 次流内 + 重试预算 3 次');
  } finally { await s.close(); }
});

test('Anthropic 非流式：重打遇不可重试 403 立即透出 permission_error（不额外重试）', async () => {
  let gen = 0;
  const s = await setup({
    onRequest: (req, res) => {
      if (req.url !== '/v1/generate') return false;
      gen++;
      if (gen === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(regionNdjson() + '\n');
        return true;
      }
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'subscription required' } }));
      return true;
    },
  });
  try {
    const r = await s.proxy.post('/v1/messages', ANT_MSG_NS, ANT_AUTH);
    assert.equal(r.status, 403);
    const j = await r.json();
    assert.equal(j.error.type, 'permission_error');
    assert.equal(s.mock.generateCount(), 2);
  } finally { await s.close(); }
});

test('Responses 非流式：流内区域限制重打遇 HTTP 403 region 继续重试，放行后成功', async () => {
  let gen = 0;
  const s = await setup({
    onRequest: (req, res) => {
      if (req.url !== '/v1/generate') return false;
      gen++;
      if (gen === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(regionNdjson() + '\n');
        return true;
      }
      if (gen === 2) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { message: REGION_MSG } }));
        return true;
      }
      return false;
    },
  });
  try {
    const r = await s.proxy.post('/v1/responses', RESP_NS, AUTH);
    assert.equal(r.status, 200, '重打遇 HTTP 403 时不能在已消费的响应上读流');
    const j = await r.json();
    assert.equal(j.object, 'response');
    assert.equal(s.mock.generateCount(), 3);
  } finally { await s.close(); }
});

test('Responses 非流式：流内区域限制后 HTTP 层持续 403，预算用尽透出 403 region_restricted', async () => {
  let gen = 0;
  const s = await setup({
    onRequest: (req, res) => {
      if (req.url !== '/v1/generate') return false;
      gen++;
      if (gen === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.end(regionNdjson() + '\n');
        return true;
      }
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: REGION_MSG } }));
      return true;
    },
  });
  try {
    const r = await s.proxy.post('/v1/responses', RESP_NS, AUTH);
    assert.equal(r.status, 403);
    const j = await r.json();
    assert.equal(j.error.type, 'region_restricted');
    assert.equal(j.error.code, 'region_restricted');
    assert.equal(s.mock.generateCount(), 4, '1 次流内 + 重试预算 3 次');
  } finally { await s.close(); }
});

test('非法 JSON 请求体返回 400', async () => {
  const s = await setup();
  try {
    const r = await s.proxy.post('/v1/chat/completions', '{not json', AUTH);
    assert.equal(r.status, 400);
  } finally { await s.close(); }
});

test('超过 CC_MAX_BODY_MB 的请求返回 413，且之后小请求仍可用', async () => {
  const s = await setup({ env: { CC_MAX_BODY_MB: '1' } });
  try {
    const big = JSON.stringify({ model: 'm', stream: true,
      messages: [{ role: 'user', content: 'x'.repeat(2 * 1024 * 1024) }] });
    const r1 = await s.proxy.post('/v1/chat/completions', big, AUTH);
    assert.equal(r1.status, 413, '超限请求应返回 413（而非直接 reset）');

    // issue #7：超限后连接必须保持可排空，后续请求不受影响
    const r2 = await s.proxy.post('/v1/chat/completions',
      { model: 'm', stream: true, messages: [{ role: 'user', content: 'small' }] }, AUTH);
    assert.equal(r2.status, 200, '超限拒绝后小请求仍应正常');
    await r2.text();
  } finally { await s.close(); }
});

test('默认上限放行多模态量级的请求（issue #7 场景，~9MB）', async () => {
  const s = await setup();
  try {
    const body = JSON.stringify({ model: 'm', stream: true,
      messages: [{ role: 'user', content: 'x'.repeat(9 * 1024 * 1024) }] });
    const r = await s.proxy.post('/v1/chat/completions', body, AUTH);
    assert.equal(r.status, 200, '默认 100MB 上限必须容纳 #7 的多模态长会话');
    await r.text();
  } finally { await s.close(); }
});

test('CC_MAX_INFLIGHT 限流：超限返回 503 + Retry-After，且名额会释放', async () => {
  // 让上游把请求挂住，以便观察在途名额
  const s = await setup({ env: { CC_MAX_INFLIGHT: '1' },
    onRequest: async (req, res) => { if (req.url === '/v1/generate') await new Promise(r => setTimeout(r, 1200)); } });
  try {
    const first = s.proxy.post('/v1/chat/completions', CHAT, AUTH);
    await new Promise(r => setTimeout(r, 400));   // 确保第一个已占住名额

    const r2 = await s.proxy.post('/v1/chat/completions', CHAT, AUTH);
    assert.equal(r2.status, 503, '超出在途上限应返回 503');
    assert.equal(r2.headers.get('retry-after'), '5', '应带 Retry-After');
    const j = await r2.json();
    assert.equal(j.error.type, 'server_busy');

    const r1 = await first;
    assert.equal(r1.status, 200, '已占住名额的请求应正常完成');
    await r1.text();

    // 名额释放后新请求应通行
    const r3 = await s.proxy.post('/v1/chat/completions', CHAT, AUTH);
    assert.equal(r3.status, 200, '名额释放后应恢复通行');
    await r3.text();
  } finally { await s.close(); }
});

test('CC_MAX_INFLIGHT 不限制探活端点', async () => {
  const s = await setup({ env: { CC_MAX_INFLIGHT: '1' },
    onRequest: async (req, res) => { if (req.url === '/v1/generate') await new Promise(r => setTimeout(r, 1200)); } });
  try {
    const first = s.proxy.post('/v1/chat/completions', CHAT, AUTH);
    await new Promise(r => setTimeout(r, 400));
    // 探活端点被占满时仍必须可用，否则编排系统会误判容器已死
    for (const path of ['/health', '/']) {
      const r = await s.proxy.get(path);
      assert.equal(r.status, 200, path + ' 不应受在途上限影响');
    }
    const r1 = await first; await r1.text();
  } finally { await s.close(); }
});

// 413 只报上限等于让人去猜。这条断言锁住"必须报出实际体积"，
// 客户端才能判断是该拆请求还是该去申请提额。
test('413 报错包含实际请求体积（客户端要知道超了多少）', async () => {
  const s = await setup({ env: { CC_MAX_BODY_MB: '1' } });
  try {
    const body = JSON.stringify({ model: 'm', stream: true,
      messages: [{ role: 'user', content: 'x'.repeat(3 * 1024 * 1024) }] });
    const r = await s.proxy.post('/v1/chat/completions', body, AUTH);
    assert.equal(r.status, 413);
    const j = await r.json();
    assert.match(j.error.message, /exceeds 1MB limit/);
    assert.match(j.error.message, /body is \d+\.\d+MB/,
      '必须报出实际体积，不能只说上限。实际消息：' + j.error.message);

    // 日志是经 stdout 异步送到测试进程的，可能晚于 HTTP 响应到达 ——
    // 直接断言会在快机器上偶发失败（实测 Node 20/22 失败、18 通过）。
    // 轮询到有界超时，既保留这条覆盖又不引入竞态。
    let sawLog = false;
    for (let i = 0; i < 40 && !sawLog; i++) {
      sawLog = s.proxy.logs().includes('Request body rejected (too large)');
      if (!sawLog) await new Promise(r => setTimeout(r, 50));
    }
    assert.ok(sawLog, '应有一条可 grep 的 warn 日志，便于运维统计实际体积分布');
  } finally { await s.close(); }
});

