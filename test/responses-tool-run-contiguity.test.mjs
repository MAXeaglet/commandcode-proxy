// 并行工具结果必须连续；其他消息与图片延后到结果全部到齐。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.mjs';

const AUTH = { Authorization: 'Bearer user_test' };
const fakePng = (bytes) => 'data:image/png;base64,' + 'A'.repeat(bytes);
const wire = (s) => s.mock.lastGenerate().body.params.messages;
// system / developer 由 buildCcRequest 统一抽进 params.system（位置无关），
// 所以断言"工具结果串"只看 params.messages，提示内容去 params.system 里找。
const systemText = (s) => JSON.stringify(s.mock.lastGenerate().body.params.system || []);
const roles = (msgs) => msgs.map(m => m.role).join(',');

const resizeNotice = (from, to) => ({
  type: 'message', role: 'developer',
  content: [{ type: 'input_text', text:
    `<image_resize_notice>\nImage 1 of 1 in the preceding tool output was resized from ${from} to ${to} pixels.\n</image_resize_notice>` }],
});

/** 示例历史：两条并行 view_image + 每条结果后各跟一条 developer 提示 */
function twoImagesWithNotices() {
  return [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: '看下这两张图' }] },
    { type: 'function_call', call_id: 'call_image_a', name: 'view_image', arguments: '{"path":"/tmp/light.png"}' },
    { type: 'function_call', call_id: 'call_image_b', name: 'view_image', arguments: '{"path":"/tmp/dark.png"}' },
    { type: 'function_call_output', call_id: 'call_image_a', output: [{ type: 'input_image', image_url: fakePng(1024) }] },
    resizeNotice('2160x1360', '1982x1248'),
    { type: 'function_call_output', call_id: 'call_image_b', output: [{ type: 'input_image', image_url: fakePng(2048) }] },
    resizeNotice('2160x1360', '1982x1248'),
  ];
}

test('两条并行 tool 结果之间插了 developer 提示 → 结果仍必须连续', async () => {
  const s = await setup();
  try {
    await s.proxy.post('/v1/responses', { model: 'm', input: twoImagesWithNotices() }, AUTH);
    const msgs = wire(s);
    const toolIdx = msgs.map((m, i) => m.role === 'tool' ? i : -1).filter(i => i >= 0);
    assert.equal(toolIdx.length, 2, '两条工具结果都必须在');
    assert.equal(toolIdx[1], toolIdx[0] + 1,
      '两条 tool 结果必须紧挨着：中间插任何消息，上游都会报 "Tool result is missing for tool call <第二条>"');
    // 两条结果齐了之后，其它内容才允许出现
    for (const i of toolIdx) assert.equal(msgs[i].role, 'tool');
    const afterRun = msgs.slice(toolIdx[1] + 1);
    assert.ok(afterRun.every(m => m.role !== 'tool'), '结果串之后不该再有 tool 消息');
    assert.ok(systemText(s).includes('image_resize_notice'),
      'developer 提示不能丢：模型要靠它知道图片被缩放过');
    // 图片必须排在整串 tool 结果之后
    const firstImg = msgs.findIndex(m => Array.isArray(m.content)
      && m.content.some(c => c.type === 'image'));
    assert.ok(firstImg > toolIdx[1], '图片消息必须排在两条 tool 结果之后');
    assert.equal(msgs.flatMap(m => Array.isArray(m.content) ? m.content : [])
      .filter(c => c.type === 'image').length, 2, '两张图都要发出去');
  } finally { await s.close(); }
});

test('纯文本并行 tool 结果 + 中间 developer 提示：结果连续（回归）', async () => {
  const s = await setup();
  try {
    const input = [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '跑两条命令' }] },
      { type: 'function_call', call_id: 'call_a', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
      { type: 'function_call', call_id: 'call_b', name: 'exec_command', arguments: '{"cmd":"ls"}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'Chunk ID: 1\nOutput:\n/tmp\n' },
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<note>第一条命令完成</note>' }] },
      { type: 'function_call_output', call_id: 'call_b', output: 'Chunk ID: 2\nOutput:\nfile.txt\n' },
    ];
    await s.proxy.post('/v1/responses', { model: 'm', input }, AUTH);
    const msgs = wire(s);
    assert.equal(roles(msgs), 'user,assistant,tool,tool',
      'tool 结果必须相邻；developer 提示归入 params.system');
    assert.equal(msgs.filter(m => m.role === 'tool').length, 2);
    assert.ok(systemText(s).includes('第一条命令完成'), '提示内容原样保留');
  } finally { await s.close(); }
});

test('工具串之后的消息顺序不变（不因延后机制错位）', async () => {
  const s = await setup();
  try {
    const input = [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第一问' }] },
      { type: 'function_call', call_id: 'call_a', name: 'exec_command', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'Chunk ID: 1\nOutput:\nok\n' },
      { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<note>dev-1</note>' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第二问' }] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '第二答' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '第三问' }] },
    ];
    await s.proxy.post('/v1/responses', { model: 'm', input }, AUTH);
    const msgs = wire(s);
    assert.equal(roles(msgs), 'user,assistant,tool,user,assistant,user', '' + roles(msgs));
    assert.ok(systemText(s).includes('dev-1'), 'developer 提示保留（进 params.system）');
    assert.ok(JSON.stringify(msgs).indexOf('第二问') < JSON.stringify(msgs).indexOf('第三问'),
      '后续用户消息顺序不变');
  } finally { await s.close(); }
});

test('工具结果串中间夹了 user 消息 → 结果仍连续，user 消息挪到串后', async () => {
  const s = await setup();
  try {
    const input = [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '跑两条' }] },
      { type: 'function_call', call_id: 'call_a', name: 'exec_command', arguments: '{"cmd":"pwd"}' },
      { type: 'function_call', call_id: 'call_b', name: 'exec_command', arguments: '{"cmd":"ls"}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'a-ok' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '夹在中间的插话' }] },
      { type: 'function_call_output', call_id: 'call_b', output: 'b-ok' },
    ];
    await s.proxy.post('/v1/responses', { model: 'm', input }, AUTH);
    const msgs = wire(s);
    const toolIdx = msgs.map((m, i) => m.role === 'tool' ? i : -1).filter(i => i >= 0);
    assert.equal(toolIdx[1], toolIdx[0] + 1,
      '两条 tool 结果必须相邻：中间插 user 消息同样会让上游报 "Tool result is missing"');
    assert.ok(JSON.stringify(msgs.slice(toolIdx[1] + 1)).includes('夹在中间的插话'),
      '插话内容不能丢，只是挪到结果串之后');
  } finally { await s.close(); }
});
