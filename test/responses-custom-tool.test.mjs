// Codex 的「自由格式工具」历史：custom_tool_call / custom_tool_call_output。
//
// 背景（真机 2026-10-03）：Codex 把 apply_patch 这类 freeform 工具记成 custom_tool_call，
// input 是模型吐出的自由文本（"*** Begin Patch ..."），不是 JSON 字符串。
// 代理的 convertResponsesToChat 只认 function_call / function_call_output，这两类落进
// default 被**静默丢弃** —— 上游每轮都看不到"模型自己打过这个补丁、结果如何"，
// 等于把模型的动作从它的记忆里抹掉；日志里则是一堆
//   Unknown Responses input item type {"type":"custom_tool_call"}
//   Unknown Responses input item type {"type":"custom_tool_call_output"}
//
// 修法：custom_tool_call 回填成 assistant 的 tool_calls（arguments 包成 {"input": ...}，
// 对上游是合法 JSON 且完整保留补丁全文），custom_tool_call_output 复用 function_call_output
// 的同一套 tool-result 口径（含图片外提）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.mjs';

const AUTH = { Authorization: 'Bearer user_test' };
const PATCH = '*** Begin Patch\n*** Add File: a.txt\n+hello\n*** End Patch\n';
const fakePng = (bytes) => 'data:image/png;base64,' + 'A'.repeat(bytes);

function customToolRequest(output, { stream = false } = {}) {
  return {
    model: 'm', stream,
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '改个文件' }] },
      { type: 'custom_tool_call', id: 'ctc_1', call_id: 'call_ct_1', name: 'apply_patch', input: PATCH },
      { type: 'custom_tool_call_output', id: 'ctco_1', call_id: 'call_ct_1', output },
    ],
  };
}
const wire = (s) => s.mock.lastGenerate().body.params.messages;
// 注意断言的是 **CC 线格**（params.messages），不是中间态的 chat 线格：
//   assistant → { role:'assistant', content:[{ type:'tool-call', toolCallId, toolName, input }] }
//   tool      → { role:'tool',      content:[{ type:'tool-result', toolCallId, toolName, output }] }
// tool-call.input 是对象：toCC 会把 function.arguments 里的 JSON 解析回对象。
const toolCall = (msgs) => {
  for (const m of msgs) {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) continue;
    const c = m.content.find(p => p.type === 'tool-call');
    if (c) return { msg: m, call: c };
  }
  return null;
};
const toolResult = (msgs) => {
  for (const m of msgs) {
    if (m.role !== 'tool' || !Array.isArray(m.content)) continue;
    const c = m.content.find(p => p.type === 'tool-result');
    if (c) return { msg: m, res: c };
  }
  return null;
};

test('custom_tool_call 不再被丢弃：补丁全文进 assistant.tool_calls', async () => {
  const s = await setup();
  try {
    await s.proxy.post('/v1/responses',
      customToolRequest('Exit code: 0\nSuccess. Updated the following files:\nA a.txt'), AUTH);
    const msgs = wire(s);
    assert.doesNotMatch(s.proxy.logs(), /Unknown Responses input item type/,
      'custom_tool_call / custom_tool_call_output 不该再被判成未知类型');
    const found = toolCall(msgs);
    assert.ok(found, 'assistant 侧必须带上这次工具调用（此前整条被丢弃）');
    assert.equal(found.call.toolName, 'apply_patch');
    assert.equal(found.call.toolCallId, 'call_ct_1', 'call_id 必须原样保留，tool 结果靠它配对');
    assert.deepEqual(found.call.input, { input: PATCH },
      '补丁全文一个字都不能少，并且要是对象形态的 input（与声明的 function schema 一致）');
    const result = toolResult(msgs);
    assert.ok(result, '工具结果必须跟着发出去');
    assert.equal(result.res.toolCallId, 'call_ct_1');
    assert.equal(result.res.toolName, 'apply_patch');
    assert.match(result.res.output.value, /Success\. Updated/);
    assert.equal(msgs.indexOf(result.msg), msgs.indexOf(found.msg) + 1,
      'tool 结果必须紧跟 assistant.tool_calls（中间插消息会被上游判 Tool result is missing）');
  } finally { await s.close(); }
});

test('custom_tool_call_output 带图时按 function_call_output 的同一口径外提图片', async () => {
  const s = await setup();
  try {
    await s.proxy.post('/v1/responses',
      customToolRequest([{ type: 'input_image', image_url: fakePng(50 * 1024) }]), AUTH);
    const msgs = wire(s);
    const result = toolResult(msgs);
    assert.ok(result, '自由格式工具的结果也要发出去');
    assert.ok(!JSON.stringify(result.res).includes('data:image'),
      'tool-result 里不能残留 base64（上游按文本分词，会撑爆上下文窗口）');
    const imgParts = msgs.flatMap(m => Array.isArray(m.content)
      ? m.content.filter(c => c.type === 'image').map(c => ({ msg: m, part: c })) : []);
    assert.equal(imgParts.length, 1, '图片要作为独立 image 块发给上游');
    assert.equal(imgParts[0].part.mimeType, 'image/png');
    const imgs = { msg: imgParts[0].msg };
    assert.equal(msgs.indexOf(imgs.msg), msgs.indexOf(result.msg) + 1,
      '图片要挂在紧随 tool 消息之后的 user 消息上（对齐 CLI 排布）');
  } finally { await s.close(); }
});

test('纯文本的 custom_tool_call_output 不会被当成空结果', async () => {
  const s = await setup();
  try {
    await s.proxy.post('/v1/responses',
      customToolRequest('apply_patch verification failed: invalid patch'), AUTH);
    const result = toolResult(wire(s));
    assert.equal(result.res.output.value, 'apply_patch verification failed: invalid patch',
      '失败信息必须原样带给上游，否则模型会以为自己改成功了');
  } finally { await s.close(); }
});

test('custom 定义与新调用在流式和非流式均往返', async () => {
  const input = '*** Begin Patch\n+中文 "quoted" \\ path\n*** End Patch\n';
  for (const stream of [false, true]) {
    const s = await setup({ ndjson: [JSON.stringify({ type: 'tool-call', toolCallId: 'call_new', toolName: 'apply_patch', input: { input } }), JSON.stringify({ type: 'finish', finishReason: 'tool_calls' })] });
    try {
      const res = await s.proxy.post('/v1/responses', { model: 'm', stream, input: 'hi', tools: [{ type: 'custom', name: 'apply_patch', format: { type: 'text' } }] }, AUTH);
      assert.equal(res.status, 200);
      const schema = s.mock.lastGenerate().body.params.tools[0].input_schema;
      assert.deepEqual(schema.required, ['input']);
      assert.equal(schema.properties.input.type, 'string');
      if (stream) {
        const events = (await res.text()).split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
        assert.equal(events.find(e => e.type === 'response.custom_tool_call_input.delta').delta, input);
        assert.equal(events.find(e => e.type === 'response.custom_tool_call_input.done').input, input);
        assert.equal(events.find(e => e.type === 'response.output_item.done').item.type, 'custom_tool_call');
      } else {
        const body = await res.json();
        const item = body.output.find(i => i.type === 'custom_tool_call');
        assert.equal(item.input, input);
        assert.equal(item.call_id, 'call_new');
        assert.equal(item.arguments, undefined);
      }
    } finally { await s.close(); }
  }
});

test('custom 工具拒绝无效上游参数，避免产生错误调用', async () => {
  const s = await setup({ ndjson: [JSON.stringify({ type: 'tool-call', toolCallId: 'call_bad', toolName: 'apply_patch', input: { input: 123 } }), JSON.stringify({ type: 'finish', finishReason: 'tool_calls' })] });
  try {
    const res = await s.proxy.post('/v1/responses', { model: 'm', input: 'hi', tools: [{ type: 'custom', name: 'apply_patch' }] }, AUTH);
    assert.equal(res.status, 502);
  } finally { await s.close(); }
});
