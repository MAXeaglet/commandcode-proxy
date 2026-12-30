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
