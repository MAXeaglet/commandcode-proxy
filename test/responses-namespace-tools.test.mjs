// Codex 新版 Responses API 会把 MCP / 多代理工具下发为 type:"namespace"：
//   { type:"namespace", name:"multi_agent_v1", tools:[{type:"function",name:"spawn_agent",...}] }
// Chat Completions 没有 namespace 概念，代理必须把嵌套工具打平后再发上游。
//
// 真机事故（2026-10-04）：第一版修复用 `<namespace>.<tool>` 拼接，点号违反上游
//   ^[a-zA-Z0-9_-]+$
// 直接 400：
//   Invalid 'tools[7].function.name': string does not match pattern
//
// 正确口径：
//   请求侧  <namespace>__<tool>（只含合法字符）
//   响应侧  { name:"<tool>", namespace:"<namespace>" }
// 后者已用真机 mock 验证：Codex 客户端会把它路由到真正的嵌套工具。
// 线上名还必须不超过 64 字符；超长时使用稳定短名并保留可逆映射。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.mjs';

const AUTH = { Authorization: 'Bearer user_test' };
const LEGAL_TOOL_NAME = /^[a-zA-Z0-9_-]+$/;

const NAMESPACE_TOOLS = [
  {
    type: 'namespace',
    name: 'multi_agent_v1',
    description: 'Tools for spawning and managing sub-agents.',
    tools: [
      {
        type: 'function',
        name: 'spawn_agent',
        description: 'Spawn a sub-agent.',
        parameters: {
          type: 'object',
          properties: { message: { type: 'string' } },
          required: ['message'],
        },
      },
      {
        type: 'function',
        name: 'wait_agent',
        description: 'Wait for a sub-agent.',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
      },
    ],
  },
  {
    type: 'namespace',
    name: 'mcp__free_search',
    description: 'MCP search tools.',
    tools: [{
      type: 'function',
      name: 'webSearch',
      description: 'Search the web.',
      parameters: { type: 'object', properties: { query: { type: 'string' } } },
    }],
  },
];

function baseRequest({ stream = false, extra = {} } = {}) {
  return {
    model: 'm',
    stream,
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }],
    tools: [
      {
        type: 'function',
        name: 'exec_command',
        description: 'Run a command.',
        parameters: { type: 'object', properties: { cmd: { type: 'string' } } },
      },
      ...NAMESPACE_TOOLS,
    ],
    ...extra,
  };
}

const toolCallLines = (wireName) => [
  JSON.stringify({
    type: 'tool-call',
    toolCallId: 'call_namespace_1',
    toolName: wireName,
    input: { message: 'say PING' },
  }),
  JSON.stringify({
    type: 'finish',
    finishReason: 'tool_calls',
    totalUsage: { inputTokens: 10, outputTokens: 4, cachedInputTokens: 0 },
  }),
];

test('namespace 工具打平成合法线上名，并保留嵌套 schema', async () => {
  const s = await setup();
  try {
    await s.proxy.post('/v1/responses', baseRequest({
      extra: {
        tool_choice: {
          type: 'function',
          name: 'spawn_agent',
          namespace: 'multi_agent_v1',
        },
      },
    }), AUTH);

    const body = s.mock.lastGenerate().body;
    const names = body.params.tools.map(t => t.name);
    assert.deepEqual(names, [
      'exec_command',
      'multi_agent_v1__spawn_agent',
      'multi_agent_v1__wait_agent',
      'mcp__free_search__webSearch',
    ]);
    for (const name of names) assert.match(name, LEGAL_TOOL_NAME, `非法线上工具名: ${name}`);

    const spawn = body.params.tools.find(t => t.name === 'multi_agent_v1__spawn_agent');
    assert.equal(spawn.description, 'Spawn a sub-agent.');
    assert.deepEqual(spawn.input_schema.required, ['message']);
    assert.equal(body.params.tool_choice.name, 'multi_agent_v1__spawn_agent',
      'tool_choice 也必须使用同一套线上编码');
  } finally { await s.close(); }
});

test('非流式回包把线上名还原成 Responses 的 name + namespace', async () => {
  const s = await setup({ ndjson: toolCallLines('multi_agent_v1__spawn_agent') });
  try {
    const r = await s.proxy.post('/v1/responses',
      baseRequest({ stream: false }), AUTH);
    assert.equal(r.status, 200);
    const body = await r.json();
    const call = body.output.find(item => item.type === 'function_call');
    assert.ok(call, '必须返回 function_call');
    assert.equal(call.name, 'spawn_agent');
    assert.equal(call.namespace, 'multi_agent_v1');
    assert.equal(call.arguments, '{"message":"say PING"}');
    assert.notEqual(call.name, 'multi_agent_v1__spawn_agent');
    assert.doesNotMatch(JSON.stringify(call), /multi_agent_v1\.spawn_agent/);
  } finally { await s.close(); }
});

test('流式回包每个 function_call 事件都带独立 namespace', async () => {
  const s = await setup({ ndjson: toolCallLines('mcp__free_search__webSearch') });
  try {
    const r = await s.proxy.post('/v1/responses',
      baseRequest({ stream: true }), AUTH);
    assert.equal(r.status, 200);
    const text = await r.text();
    assert.match(text, /"name":"webSearch"/);
    assert.match(text, /"namespace":"mcp__free_search"/);
    assert.doesNotMatch(text, /"name":"mcp__free_search__webSearch"/);
  } finally { await s.close(); }
});

test('历史 function_call 带 namespace 时，回填上游仍用合法线上名', async () => {
  const s = await setup();
  try {
    await s.proxy.post('/v1/responses', baseRequest({
      extra: {
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'spawn' }] },
          {
            type: 'function_call',
            call_id: 'call_hist_1',
            name: 'spawn_agent',
            namespace: 'multi_agent_v1',
            arguments: '{"message":"ping"}',
          },
          {
            type: 'function_call_output',
            call_id: 'call_hist_1',
            output: '{"agent_id":"a1"}',
          },
        ],
      },
    }), AUTH);

    const msgs = s.mock.lastGenerate().body.params.messages;
    const assistant = msgs.find(m => m.role === 'assistant');
    const callPart = assistant.content.find(c => c.type === 'tool-call');
    assert.equal(callPart.toolName, 'multi_agent_v1__spawn_agent');
    const tool = msgs.find(m => m.role === 'tool');
    assert.equal(tool.content[0].toolName, 'multi_agent_v1__spawn_agent');
  } finally { await s.close(); }
});

test('超过 64 字符的 MCP 工具名稳定缩短，并在回包时还原原始 name + namespace', async () => {
  const longNamespace = 'mcp__blender-official';
  const longTool = 'get_blendfile_summary_missing_files_for_cli';
  const longDirect = 'mcp__long_direct_tool_' + 'x'.repeat(50);
  assert.equal((longNamespace + '__' + longTool).length, 66);
  assert.ok(longDirect.length > 64);

  const request = {
    model: 'm',
    stream: false,
    tools: [
      {
        type: 'namespace',
        name: longNamespace,
        tools: [{
          type: 'function',
          name: longTool,
          parameters: { type: 'object', properties: { blend_file: { type: 'string' } } },
        }],
      },
      { type: 'function', name: longDirect, parameters: { type: 'object', properties: {} } },
    ],
    tool_choice: { type: 'function', name: longTool, namespace: longNamespace },
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'inspect' }] },
      {
        type: 'function_call',
        call_id: 'call_long_hist',
        name: longTool,
        namespace: longNamespace,
        arguments: '{"blend_file":"a.blend"}',
      },
      { type: 'function_call_output', call_id: 'call_long_hist', output: '{"ok":true}' },
    ],
  };

  let wireNamespaced;
  let wireDirect;
  const first = await setup();
  try {
    const r = await first.proxy.post('/v1/responses', request, AUTH);
    assert.equal(r.status, 200);
    const body = first.mock.lastGenerate().body;
    [wireNamespaced, wireDirect] = body.params.tools.map(t => t.name);
    assert.notEqual(wireNamespaced, `${longNamespace}__${longTool}`);
    assert.ok(wireNamespaced.length <= 64);
    assert.ok(wireDirect.length <= 64);
    assert.notEqual(wireDirect, longDirect);
    assert.match(wireNamespaced, LEGAL_TOOL_NAME);
    assert.match(wireDirect, LEGAL_TOOL_NAME);
    assert.notEqual(wireNamespaced, wireDirect);
    assert.equal(body.params.tool_choice.name, wireNamespaced);

    const assistant = body.params.messages.find(m => m.role === 'assistant');
    const historyCall = assistant.content.find(c => c.type === 'tool-call');
    assert.equal(historyCall.toolName, wireNamespaced);
    const toolResult = body.params.messages.find(m => m.role === 'tool');
    assert.equal(toolResult.content[0].toolName, wireNamespaced);
  } finally { await first.close(); }

  const second = await setup({ ndjson: [
    JSON.stringify({ type: 'tool-call', toolCallId: 'call_long_ns', toolName: wireNamespaced, input: { blend_file: 'a.blend' } }),
    JSON.stringify({ type: 'tool-call', toolCallId: 'call_long_direct', toolName: wireDirect, input: {} }),
    JSON.stringify({ type: 'finish', finishReason: 'tool_calls', totalUsage: { inputTokens: 10, outputTokens: 4, cachedInputTokens: 0 } }),
  ] });
  try {
    const r = await second.proxy.post('/v1/responses', request, AUTH);
    assert.equal(r.status, 200);
    const calls = (await r.json()).output.filter(item => item.type === 'function_call');
    assert.equal(calls.length, 2);
    assert.equal(calls[0].name, longTool);
    assert.equal(calls[0].namespace, longNamespace);
    assert.equal(calls[1].name, longDirect);
    assert.equal(calls[1].namespace, undefined);

    const streamed = await second.proxy.post('/v1/responses', { ...request, stream: true }, AUTH);
    assert.equal(streamed.status, 200);
    const text = await streamed.text();
    assert.match(text, new RegExp(`"name":"${longTool}"`));
    assert.match(text, /"namespace":"mcp__blender-official"/);
    assert.ok(!text.includes(wireNamespaced), '流式回包不能泄露缩短后的线上名');
  } finally { await second.close(); }
});
