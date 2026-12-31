import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startMockUpstream, startProxy } from './helpers.mjs';

const request = { model: 'm', stream: true, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] };
const event = (x) => JSON.stringify(x) + '\n';
const finish = event({ type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 1, outputTokens: 1 } });

async function run(actions, env = {}) {
  let calls = 0, closed = 0;
  const upstream = await startMockUpstream({ onRequest(req, res) {
    if (req.url !== '/v1/generate') return false;
    const action = actions[Math.min(calls++, actions.length - 1)];
    res.on('close', () => closed++);
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.flushHeaders();
    action(res);
    return true;
  } });
  const proxy = await startProxy({ upstreamPort: upstream.port, env: { CC_STREAM_IDLE_MS: '120', CC_UPSTREAM_RETRY_BASE_MS: '10', ...env } });
  try {
    const response = await proxy.post('/v1/responses', request, { Authorization: 'Bearer user_test' });
    const text = await response.text();
    return { text, calls, closed };
  } finally { await proxy.kill(); await upstream.close(); }
}
const good = res => res.end(event({ type: 'text-delta', text: '成功' }) + finish);
const reasoning = res => res.end(event({ type: 'reasoning-delta', text: 'discard me' }));
const stall = res => res.write(event({ type: 'start' }));

test('首内容前截断重试丢弃推理并保持事件序号连续', async () => {
  const r = await run([reasoning, good]);
  assert.equal(r.calls, 2); assert.doesNotMatch(r.text, /discard me/);
  assert.match(r.text, /成功/); assert.match(r.text, /response.completed/);
  const sequences = [...r.text.matchAll(/"sequence_number":(\d+)/g)].map(x => Number(x[1]));
  assert.deepEqual(sequences, sequences.map((_, i) => i));
  assert.equal((r.text.match(/event: response.created/g) || []).length, 1);
});

test('首内容前超时重试并取消旧连接', async () => {
  const r = await run([stall, good]);
  assert.equal(r.calls, 2); assert.ok(r.closed >= 1); assert.match(r.text, /response.completed/);
});

test('预算耗尽以失败终态结束', async () => {
  const r = await run([stall], { CC_PRECONTENT_RETRY_MAX: '1' });
  assert.equal(r.calls, 2); assert.match(r.text, /response.failed/);
});

test('正文或工具输出后超时不重试', async () => {
  for (const first of [
    { type: 'text-delta', text: 'partial' },
    { type: 'tool-call', toolCallId: 'test-call', toolName: 'test', input: {} },
  ]) {
    const r = await run([res => res.write(event(first)), good]);
    assert.equal(r.calls, 1); assert.match(r.text, /response.failed/);
  }
});

test('跨尝试重建 UTF-8 解码器，分片字符保持完整', async () => {
  const partial = res => { res.write(Buffer.from([0xe4])); res.end(); };
  const split = res => {
    const b = Buffer.from(event({ type: 'text-delta', text: '中文' }) + finish);
    const i = b.indexOf(Buffer.from('中文'));
    res.write(b.subarray(0, i + 1)); setTimeout(() => res.end(b.subarray(i + 1)), 10);
  };
  const r = await run([partial, split]);
  assert.equal(r.calls, 2); assert.match(r.text, /中文/); assert.doesNotMatch(r.text, /�/);
  assert.match(r.text, /response.completed/);
});

test('首内容前传输中断可重试', async () => {
  const reset = res => { res.write(event({ type: 'start' })); setTimeout(() => res.socket?.destroy(), 30); };
  const r = await run([reset, good]);
  assert.equal(r.calls, 2); assert.match(r.text, /response.completed/);
});

test('推理达到缓冲上限后视为提交，后续断流不重试', async () => {
  const r = await run([res => res.end(event({ type: 'reasoning-delta', text: 'x'.repeat(270000) })), good]);
  assert.equal(r.calls, 1); assert.match(r.text, /response.failed/);
});


test('重试再次断流时安全结束', async () => {
  const reset = res => { res.write(event({ type: 'start' })); setTimeout(() => res.socket?.destroy(), 30); };
  const r = await run([reset], { CC_PRECONTENT_RETRY_MAX: '1' });
  assert.equal(r.calls, 2); assert.match(r.text, /response.failed/);
});

test('流内明确错误后立即结束，连接停住或断开都不重试', async () => {
  for (const disconnect of [false, true]) {
    const r = await run([res => {
      res.write(event({ type: 'error', error: { message: 'explicit upstream failure', statusCode: 503 } }));
      if (disconnect) setTimeout(() => res.socket?.destroy(), 30);
    }, good]);
    assert.equal(r.calls, 1);
    assert.match(r.text, /explicit upstream failure/);
    assert.match(r.text, /response.failed/);
  }
});

test('未单独配置时继承上游重试开关，显式配置可覆盖', async () => {
  const disabled = await run([stall, good], { CC_UPSTREAM_RETRY_MAX: '0' });
  assert.equal(disabled.calls, 1);
  const enabled = await run([stall, good], { CC_UPSTREAM_RETRY_MAX: '0', CC_PRECONTENT_RETRY_MAX: '1' });
  assert.equal(enabled.calls, 2); assert.match(enabled.text, /response.completed/);
});

test('关闭重试时推理在上游结束前实时到达', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const upstream = await startMockUpstream({ async onRequest(req, res) {
    if (req.url !== '/v1/generate') return false;
    res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    res.write(event({ type: 'reasoning-delta', text: 'live-thinking' }));
    await gate;
    res.end(event({ type: 'text-delta', text: 'done' }) + finish);
    return true;
  } });
  const proxy = await startProxy({ upstreamPort: upstream.port, env: { CC_UPSTREAM_RETRY_MAX: '0', CC_STREAM_IDLE_MS: '3000' } });
  try {
    const response = await proxy.post('/v1/responses', request, { Authorization: 'Bearer user_test' });
    const reader = response.body.getReader();
    let text = '';
    let timedOut = false;
    const deadline = setTimeout(() => { timedOut = true; release(); }, 2000);
    while (!text.includes('live-thinking')) {
      const chunk = await reader.read();
      if (chunk.done) break;
      text += new TextDecoder().decode(chunk.value);
    }
    clearTimeout(deadline);
    assert.equal(timedOut, false, '推理必须在上游结束前到达');
    assert.match(text, /live-thinking/);
    assert.doesNotMatch(text, /response.completed/);
    release(); await reader.cancel();
  } finally { release(); await proxy.kill(); await upstream.close(); }
});

test('large screenshot retries preserve user images and latest tool output', async () => {
  const counts = [];
  const upstream = await startMockUpstream({ onRequest(req, res, seen) {
    if (req.url !== '/v1/generate') return false;
    const images = JSON.parse(seen.raw).params.messages.flatMap(m => m.content).filter(p => p.type === 'image');
    counts.push(images.map(p => p.image.at(-1)).join(''));
    res.writeHead(200);
    if (counts.length < 3) res.end(event({ type: 'finish-step' }));
    else good(res);
    return true;
  } });
  const proxy = await startProxy({ upstreamPort: upstream.port, env: { CC_MAX_TOOL_IMAGE_MB: '32', CC_UPSTREAM_RETRY_BASE_MS: '10' } });
  const img = c => ({ type: 'input_image', image_url: 'data:image/png;base64,' + c.repeat(3*1024*1024) });
  try {
    const r = await proxy.post('/v1/responses', { ...request, input: [
      { type: 'message', role: 'user', content: [img('U')] },
      { type: 'function_call', call_id: 'call_1', name: 'screenshot', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: ['A','B','C'].map(img) },
    ] }, { Authorization: 'Bearer user_test' });
    const text = await r.text();
    assert.deepEqual(counts, ['UABC','UBC','UC']);
    assert.match(text, /response.completed/);
  } finally { await proxy.kill(); await upstream.close(); }
});
