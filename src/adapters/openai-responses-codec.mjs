/**
 * OpenAI Responses API (/v1/responses) 协议转换、图片裁剪与 SSE 翻译器（Layer 3）。
 */
import crypto, { randomUUID } from 'crypto';
import { log, nowUnix, tryParseJSON } from '../config.mjs';
import {
  mapFinishReason,
  incompleteUpstreamDetail,
  incompleteUpstreamError,
  normalizeUsage,
  mapCcEventError,
} from '../errors.mjs';
import { sendJSON } from '../http.mjs';

// ── OpenAI Responses API（/v1/responses）──────────────
// 供 Codex 等使用 Responses 协议的客户端接入。代理仍是无状态转换层：
// 把 input 翻译成内部 Chat 格式，复用同一套 CC 转发管线。
// 不支持 previous_response_id / store（需要服务端保存会话，与无状态定位冲突），
// 收到直接 400，避免静默降级成错误答案。

export function responsesTextOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(p => (p && typeof p === 'object' ? (p.text || '') : '')).join('');
}

/** `input_image` 部件（含省略 type 只带 image_url 的写法）。 */
export function isResponsesImagePart(part) {
  return !!part && typeof part === 'object' && (part.type === 'input_image' || part.image_url !== undefined);
}

/** Responses 的图 → Chat 的 `image_url` 部件（对象形的 image_url，CC 侧读 `.url`）。 */
export function responsesImagePartsOf(parts) {
  if (!Array.isArray(parts)) return [];
  return parts.filter(isResponsesImagePart).map(part => {
    const raw = part.image_url !== undefined ? part.image_url : part.input_image;
    const url = typeof raw === 'string' ? raw : (raw && raw.url) || '';
    return url ? { type: 'image_url', image_url: { url } } : null;
  }).filter(Boolean);
}

// data URL 图片：一段文本里超过这个长度的 data URL 就当成"图"，提出来单独发；小图留在文本里
export const INLINE_IMAGE_MIN = 256 * 1024;
// 单张 data URL 上限：再大就不要了，只留一句占位说明（既撑爆上游窗口，也撑爆内存）
export const MAX_TOOL_IMAGE_URL = 12 * 1024 * 1024;
export const DATA_URL_RE = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi;

// 从一段文本里捞出体积可观的 data URL 图片，原地替换成 [image] 占位。
// 必要性：base64 一旦被上游按**文本**分词就极其昂贵 —— 真机实测单张 2.76MB 截图 ≈ 1.92M token。
export function extractInlineImages(text) {
  const images = [];
  const stripped = String(text).replace(DATA_URL_RE, (url) => {
    if (url.length < INLINE_IMAGE_MIN) return url;          // 小图留文本，别把工具输出切碎
    if (url.length > MAX_TOOL_IMAGE_URL) return '[image omitted: too large]';
    images.push(url);
    return '[image]';
  });
  return { text: stripped, images };
}

// Responses 的 function_call_output.output 可能是字符串，也可能是内容块数组；后者能带图。
// Codex Desktop 的截图工具就是 [{type:'input_image', image_url:'data:image/png;base64,...'}]。
// 返回 { text, images }，images 为 data URL 字符串数组。
export function splitToolOutput(output) {
  if (output === undefined || output === null) return { text: '', images: [] };
  const texts = [];
  const images = [];
  const pushText = (raw) => {
    const r = extractInlineImages(raw);
    if (r.text) texts.push(r.text);
    images.push(...r.images);
  };
  if (typeof output === 'string') {
    pushText(output);
  } else if (Array.isArray(output)) {
    for (const part of output) {
      if (!part) continue;
      if (part.type === 'input_image' || part.type === 'image_url') {
        const url = typeof part.image_url === 'string' ? part.image_url : (part.image_url && part.image_url.url) || '';
        if (url.startsWith('data:')) {
          if (url.length <= MAX_TOOL_IMAGE_URL) images.push(url);
          else texts.push('[image omitted: too large]');
        } else if (url) {
          texts.push(`[image: ${url}]`);      // 外链图上游不认，只能留个说明
        }
      } else if (typeof part.text === 'string') {
        pushText(part.text);
      } else {
        pushText(JSON.stringify(part));       // 未知块保持原样，与旧行为一致
      }
    }
  } else {
    pushText(JSON.stringify(output));
  }
  return { text: texts.filter(Boolean).join('\n'), images };
}
// 单条请求内"工具截图"的总字节预算。工具截图会随每一轮请求全量重传，是内存与首字延迟的
// 头号杀手：真机实测一个 Codex 会话里 11 张截图 ≈5.5MB base64，配合 README 记录的内存放大
// ×5.1~7.4，把 1GB 的机器打到 global OOM（node anon-rss 532MB，内核把整机拖死）。
// 策略：从**最新**往回保留，预算内照发，超预算的老图替换成占位说明 —— 让模型知道有图被丢，
// 而不是以为历史里本来就没图。CC_MAX_TOOL_IMAGE_MB=0 关闭该行为。
export const MAX_TOOL_IMAGE_BYTES = (() => {
  const mb = Number.parseFloat(process.env.CC_MAX_TOOL_IMAGE_MB ?? '6');
  return Number.isFinite(mb) && mb > 0 ? Math.round(mb * 1024 * 1024) : 0;
})();

export function trimToolImages(messages) {
  if (!MAX_TOOL_IMAGE_BYTES) return;
  const refs = [];
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) if (part && part._toolImage) refs.push({ m, part });
  }
  if (!refs.length) return;
  const keep = new Set();
  let used = 0;
  for (let i = refs.length - 1; i >= 0; i--) {           // 从最新往回挑，至少保一张
    const len = (refs[i].part.image_url && refs[i].part.image_url.url || '').length;
    if (keep.size === 0 || used + len <= MAX_TOOL_IMAGE_BYTES) { keep.add(i); used += len; }
  }
  if (keep.size === refs.length) return;                 // 没超预算，原样不动
  let droppedBytes = 0;
  for (let i = 0; i < refs.length; i++) {
    if (keep.has(i)) continue;
    const idx = refs[i].m.content.indexOf(refs[i].part);
    if (idx === -1) continue;
    droppedBytes += (refs[i].part.image_url && refs[i].part.image_url.url || '').length;
    refs[i].m.content[idx] = { type: 'text', text: '[older tool screenshot omitted: image budget exceeded]' };
  }
  log('warn', 'Tool images trimmed to budget', {
    total: refs.length, kept: keep.size, dropped: refs.length - keep.size,
    keptBytes: used, droppedBytes, budgetBytes: MAX_TOOL_IMAGE_BYTES,
  });
}

export function responsesReasoningOf(item) {
  if (!item) return '';
  if (Array.isArray(item.summary) && item.summary.length) return item.summary.map(p => (p && p.text) || '').join('');
  if (Array.isArray(item.content) && item.content.length) return item.content.map(p => (p && p.text) || '').join('');
  return typeof item.text === 'string' ? item.text : '';
}

export function newResponsesId(prefix) {
  return prefix + randomUUID().replace(/-/g, '').slice(0, 24);
}

const NAMESPACE_TOOL_SEPARATOR = '__';
const MAX_WIRE_TOOL_NAME_LENGTH = 64;
const WIRE_TOOL_HASH_LENGTH = 12;
function flattenNamespacedToolName(namespace, name) {
  const raw = namespace ? namespace + NAMESPACE_TOOL_SEPARATOR + name : name;
  if (raw.length <= MAX_WIRE_TOOL_NAME_LENGTH) return raw;
  // Command Code 要求线上工具名不超过 64 字符。哈希基于原始 namespace/name，
  // 同一工具在请求定义、历史回填和回包还原时都会得到同一个可逆短名。
  const digest = crypto.createHash('sha256')
    .update(JSON.stringify([namespace || '', name]))
    .digest('hex')
    .slice(0, WIRE_TOOL_HASH_LENGTH);
  const prefixLength = MAX_WIRE_TOOL_NAME_LENGTH - WIRE_TOOL_HASH_LENGTH - 1;
  const prefix = raw.slice(0, prefixLength).replace(/[^a-zA-Z0-9_-]/g, '_');
  return `${prefix}_${digest}`;
}
function splitNamespacedToolName(name, toolNamespaceMap) {
  if (!name || !(toolNamespaceMap instanceof Map)) return null;
  return toolNamespaceMap.get(name) || null;
}
// 对无效的 Responses 输入返回明确的客户端错误。
export class ResponsesInputError extends Error {}
function requireCallId(item) {
  if (typeof item.call_id !== 'string' || !item.call_id.trim()) {
    throw new ResponsesInputError('Tool call and output require a non-empty call_id');
  }
  return item.call_id;
}

export function convertResponsesToChat(respReq) {
  const messages = [];

  // namespace 映射要在处理 input 历史之前建好：历史里的 function_call 带 namespace
  // 字段，回填 Chat 线格时要用同一张表恢复出上游声明过的线上名。
  const toolNamespaceMap = new Map();
  const wireIdentities = new Map();
  const registerName = (namespace, name) => {
    const wire = flattenNamespacedToolName(namespace, name);
    const identity = JSON.stringify([namespace || '', name]);
    if (wireIdentities.has(wire) && wireIdentities.get(wire) !== identity) {
      throw new ResponsesInputError('Tool name collision after namespace flattening');
    }
    wireIdentities.set(wire, identity);
    return wire;
  };
  const declaredNames = new Set();
  const declareName = (wire) => {
    if (declaredNames.has(wire)) throw new ResponsesInputError('Duplicate tool definition');
    declaredNames.add(wire);
  };
  const customSchema = { type: 'object', properties: { input: { type: 'string' } }, required: ['input'], additionalProperties: false };
  const validateCustom = (t) => {
    if (t.format && t.format.type !== 'text') throw new ResponsesInputError('Custom tool grammar formats are not supported');
  };
  let tools;
  if (Array.isArray(respReq.tools) && respReq.tools.length) {
    tools = [];
    for (const t of respReq.tools) {
      if (!t) continue;
      if (t.type === 'namespace' && Array.isArray(t.tools)) {
        // 容器只是分组，里面的 function 才是可调用工具；容器名并入线上名。
        const namespace = t.name || '';
        for (const nt of t.tools) {
          if (!nt || !nt.name) continue;
          if (nt.type && nt.type !== 'function' && nt.type !== 'custom') throw new ResponsesInputError('Unsupported namespace tool type');
          if (nt.type === 'custom') validateCustom(nt);
          const wireName = registerName(namespace, nt.name);
          declareName(wireName);
          if (namespace || nt.type === 'custom' || wireName !== nt.name) {
            toolNamespaceMap.set(wireName, { namespace, name: nt.name, custom: nt.type === 'custom' });
          }
          tools.push({
            type: 'function',
            function: {
              name: wireName,
              description: nt.description || '',
              parameters: nt.type === 'custom' ? customSchema : nt.parameters || { type: 'object', properties: {} },
            },
          });
        }
      } else if (t.type === 'function' || t.type === 'custom' || t.name) {
        if (t.type === 'custom') validateCustom(t);
        const name = t.name || '';
        const wireName = registerName(t.namespace, name);
        if (!wireName) continue;
        declareName(wireName);
        if (t.namespace || t.type === 'custom' || wireName !== name) {
          toolNamespaceMap.set(wireName, { namespace: t.namespace, name, custom: t.type === 'custom' });
        }
        tools.push({
          type: 'function',
          function: {
            name: wireName,
            description: t.description || '',
            parameters: t.type === 'custom' ? customSchema : t.parameters || { type: 'object', properties: {} },
          },
        });
      }
    }
    if (!tools.length) tools = undefined;
  }

  if (respReq.instructions !== undefined && respReq.instructions !== null) {
    const sys = responsesTextOf(respReq.instructions);
    if (sys) messages.push({ role: 'system', content: sys });
  }

  // Responses 把 reasoning / message / function_call 拆成并列 item，
  // Chat 要求它们挂在同一条 assistant 消息上，故先累积再冲刷。
  let pending = null;

  // 工具结果按 call_id 配对，未收齐前延后其他消息。
  const awaitingResults = new Set();
  const seenCallIds = new Set();
  let toolRunOpen = false;
  const deferredAfterToolRun = [];
  const emit = (msg) => { if (toolRunOpen) deferredAfterToolRun.push(msg); else messages.push(msg); };
  const flushDeferred = () => {
    if (awaitingResults.size) throw new ResponsesInputError('Missing tool output for one or more call_id values');
    if (deferredAfterToolRun.length) messages.push(...deferredAfterToolRun.splice(0));
    toolRunOpen = false;
  };

  // 并行 tool_call 的图片必须集中放在所有 tool_result 之后：CC/Anthropic 要求
  // tool_result 紧跟 tool_use，若图片 user 消息插在多个 tool_result 之间，会打断
  // 配对 —— 上游报 "Tool result is missing for tool call ..."。
  // 单个 tool_call 带图时图片本就在序列末尾，不受影响；并行多个都带图时才触发。
  let pendingToolImages = [];
  const flushToolImages = () => {
    if (!pendingToolImages.length) return;
    emit({
      role: 'user',
      content: [
        { type: 'text', text: '[images returned by tool calls]' },
        ...pendingToolImages,
      ],
    });
    pendingToolImages = [];
  };
  // 这一串 tool 结果收齐了：图片与延后的内容此时才允许落线格
  // （图片必须排在**整串** tool 结果之后，否则又是一次 "Tool result is missing"）。
  const completeToolRun = () => {
    flushToolImages();
    flushDeferred();
  };
  const ensurePending = () => (pending = pending || { role: 'assistant', content: null, tool_calls: [] });
  const flushPending = () => {
    if (!pending) return;
    if (!pending.tool_calls.length) delete pending.tool_calls;
    if (!pending.reasoning_content) delete pending.reasoning_content;
    if (pending.content === null && !pending.tool_calls) { pending = null; return; }
    if (pending.tool_calls) {
      // tool_calls 是这一串结果的头，必须直接落线格（绝不能进延后队列）
      messages.push(pending);
      for (const call of pending.tool_calls) {
        if (seenCallIds.has(call.id)) throw new ResponsesInputError('Duplicate tool call_id');
        seenCallIds.add(call.id);
        awaitingResults.add(call.id);
      }
      toolRunOpen = true;
    } else {
      emit(pending);
    }
    pending = null;
  };

  const input = respReq.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== 'object') continue;
      const _itemType = item.type ?? (item.role ? 'message' : undefined);
      // 非「工具结果」的 item 打断了 tool_result 序列，先把累积的图片 flush
      // （custom_tool_call_output 也是工具结果，见下面 case 的说明）
      const isToolResultItem = _itemType === 'function_call_output' || _itemType === 'custom_tool_call_output';
      if (!isToolResultItem) {
        // 新一轮 assistant 开始（reasoning / 正文 / function_call）→ 上一串工具结果必然
        // 已经结束，这里兜底收尾；否则只在不处于结果串里时才收尾（串内的图片由
        // completeToolRun 负责，提前发就会插进两条 tool 结果中间 → 上游 502）。
        const startsAssistantTurn = _itemType === 'reasoning' || _itemType === 'function_call'
          || _itemType === 'custom_tool_call' || (_itemType === 'message' && item.role === 'assistant');
        if (startsAssistantTurn || !awaitingResults.size) { flushToolImages(); flushDeferred(); }
      }
      // OpenAI 规范里 input 数组的联合类型第一个成员是 EasyInputMessage，它的
      // required 只有 role 与 content —— type 是可选的（官方文档与 SDK 示例普遍写作
      // { role: 'user', content: 'hi' }）。item.type 为 undefined 但有 role 时按
      // message 处理，否则这类 item 会落进 default 被丢弃：全部省略时只剩
      // "input is required" 的误导性报错；混合形态时更糟 —— 校验能过，用户在
      // HTTP 200 下静默丢消息。这里只在 type 缺失时兜底，带 type 的 item 判定不变。
      switch (_itemType) {
        case 'reasoning': {
          const t = responsesReasoningOf(item);
          if (t) ensurePending().reasoning_content = t;
          break;
        }
        case 'message': {
          const text = responsesTextOf(item.content);
          const images = responsesImagePartsOf(item.content);
          if (item.role === 'assistant') {
            // assistant 消息上的图没有落点：Chat 的 assistant 内容只有文本槽
            if (text) ensurePending().content = text;
          } else if (item.role === 'system' || item.role === 'developer') {
            flushPending();
            // buildCcRequest 会把 system/developer 统一抽进 params.system（位置无关），
            // 但结果串没走完时也不能直接落 messages，免得把 tool 结果串切开。
            emit({ role: 'system', content: text });
          } else if (images.length) {
            // 用户槽的图必须原样保留：CC 只收 user 角色上的图，丢掉时上游照样回 200，
            // 客户端侧看不见任何异常（只表现为模型"没看到图"）。
            flushPending();
            emit({
              role: 'user',
              content: [...(text ? [{ type: 'text', text }] : []), ...images],
            });
          } else {
            flushPending();
            emit({ role: 'user', content: text });
          }
          break;
        }
        case 'function_call': {
          ensurePending().tool_calls.push({
            id: requireCallId(item),
            type: 'function',
            function: { name: registerName(item.namespace, item.name), arguments: item.arguments || '{}' },
          });
          break;
        }
        case 'custom_tool_call': {
          // 自由格式工具历史的 input 是原始文本，例如 apply_patch：
          // input 是模型吐出的自由文本（"*** Begin Patch ..."），不是 JSON 字符串。
          // 此前这类 item 落进 default 被**静默丢弃** —— 上游每轮都看不到"模型自己打过这个
          // 补丁、结果如何"，等于把模型自己的动作从它的上下文里抹掉（真机观察：补丁反复
          // 重打、路径猜错）。回填时统一包成 {"input": ...}：对上游是合法 JSON，
          // 同时完整保留自由文本全文。
          const rawInput = typeof item.input === 'string' ? item.input : JSON.stringify(item.input ?? '');
          ensurePending().tool_calls.push({
            id: requireCallId(item),
            type: 'function',
            function: {
              name: registerName(item.namespace, item.name),
              arguments: JSON.stringify({ input: rawInput }),
            },
          });
          break;
        }
        case 'function_call_output':
        case 'custom_tool_call_output': {
          flushPending();
          // 工具结果里可能带图（Codex Desktop 截图工具即 output=[{type:'input_image', image_url:'data:image/png;base64,...'}]）。
          // 绝不能 JSON.stringify 成文本送上游：base64 会按文本分词，真机实测单张 2.76MB 截图 ≈ 1.92M token，
          // 直接撞穿模型 1M 窗口（"maximum context length is 1048576 tokens ... 1922800 in the messages"）。
          // 官方 CLI 的排布是：tool-result 只放文本，图片提出来放进紧跟其后的一条 user 消息
          // （见 command-code@1.66.0 dist/cli.mjs 的 convertUserMessage / tool_result 分支）。
          const { text, images } = splitToolOutput(item.output);
          const callId = requireCallId(item);
          if (!awaitingResults.has(callId)) throw new ResponsesInputError('Unknown or duplicate tool output call_id');
          awaitingResults.delete(callId);
          messages.push({ role: 'tool', tool_call_id: callId, content: text });
          if (images.length) {
            log('info', 'Deferred tool-output images (batched after tool results)', {
              call_id: item.call_id, count: images.length, bytes: images.reduce((a, u) => a + u.length, 0),
            });
            // 不立即 push：并行 tool_call 的图片统一累积，由 flushToolImages() 放到所有
            // tool_result 之后。content 走 image_url 形态，交给 buildCcRequest 的 user 图片分支转换。
            pendingToolImages.push(
              ...images.map(url => ({ type: 'image_url', image_url: { url }, _toolImage: true })),
            );
          }
          // 结果条数对齐：这一条是不是最后一条？（是 → 图片与延后内容此刻才允许落线格）
          if (!awaitingResults.size) completeToolRun();
          break;
        }
        default: {
          log('warn', 'Unknown Responses input item type', { type: item.type });
          break;
        }
      }
    }
  }
  flushPending();
  flushToolImages();
  flushDeferred();

  // 统一裁剪图片（此时所有 item 都已转成 chat 形态，按顺序处理最直观）
  trimToolImages(messages);

  let toolChoice;
  const tc = respReq.tool_choice;
  if (typeof tc === 'string') toolChoice = tc;
  else if (tc && typeof tc === 'object' && (tc.name || tc.function?.name)) {
    const name = tc.name || tc.function?.name;
    const namespace = tc.namespace || tc.function?.namespace;
    toolChoice = {
      type: 'function',
      function: { name: registerName(namespace, name) },
    };
  }

  const out = { model: respReq.model, messages, stream: respReq.stream === true };
  if (toolNamespaceMap.size) out.toolNamespaceMap = toolNamespaceMap;
  if (tools) out.tools = tools;
  if (toolChoice) out.tool_choice = toolChoice;
  if (respReq.max_output_tokens !== undefined) out.max_tokens = respReq.max_output_tokens;
  if (respReq.temperature !== undefined) out.temperature = respReq.temperature;
  if (respReq.top_p !== undefined) out.top_p = respReq.top_p;
  if (respReq.parallel_tool_calls !== undefined) out.parallel_tool_calls = respReq.parallel_tool_calls;
  const eff = respReq.reasoning && typeof respReq.reasoning === 'object' ? respReq.reasoning.effort : undefined;
  if (eff) out.reasoning_effort = eff;
  return out;
}

// Responses 的 input_tokens 是总数，cached / cache_write 均为其子集 ——
// 与 Anthropic 相反（那里 cache_read 是独立增量，必须做减法，见 issue #25）。
// 本代理上游 CC 的 inputTokens 同样已含缓存，故此处直接沿用、不做减法。
// 实测：total_tokens === input_tokens + output_tokens（即使 cached 占绝大多数）。
export function buildResponsesUsage(usage, fallbackOutputTokens) {
  const u = usage || {};
  normalizeUsage(u);
  const inTok = u.inputTokens || 0;
  const outTok = u.outputTokens || fallbackOutputTokens || 0;
  return {
    input_tokens: inTok,
    // 规范里 cached_tokens 与 cache_write_tokens 都是 required
    input_tokens_details: {
      cached_tokens: u.cachedInputTokens || 0,
      cache_write_tokens: (u.inputTokenDetails && u.inputTokenDetails.cacheWriteTokens) || 0,
    },
    output_tokens: outTok,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: inTok + outTok,
  };
}

function customInput(raw) {
  let value;
  try { value = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { throw new Error('Invalid custom tool arguments from upstream'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.input !== 'string' || Object.keys(value).some(k => k !== 'input')) throw new Error('Invalid custom tool arguments from upstream');
  return value.input;
}

export function buildResponsesOutput(fullText, thinkingText, toolCalls, toolNamespaceMap) {
  const output = [];
  if (thinkingText) {
    output.push({ type: 'reasoning', id: newResponsesId('rs_'), summary: [{ type: 'summary_text', text: thinkingText }] });
  }
  if (fullText) {
    output.push({
      type: 'message', id: newResponsesId('msg_'), status: 'completed', role: 'assistant',
      content: [{ type: 'output_text', text: fullText, annotations: [] }],
    });
  }
  for (const tc of (toolCalls || [])) {
    const rawArgs = tc.function ? tc.function.arguments : '{}';
    const rawName = tc.function ? (tc.function.name || '') : '';
    const item = {
      type: 'function_call', id: newResponsesId('fc_'), call_id: tc.id,
      name: rawName,
      arguments: typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs || {}),
      status: 'completed',
    };
    // namespace 工具：上游只认打平后的线上名，Codex 只认 {name, namespace} 双字段形态
    const split = splitNamespacedToolName(rawName, toolNamespaceMap);
    if (split) { item.name = split.name; if (split.namespace) item.namespace = split.namespace; }
    if (split?.custom) { item.type = 'custom_tool_call'; item.id = newResponsesId('ctc_'); item.input = customInput(rawArgs); delete item.arguments; }
    output.push(item);
  }
  return output;
}

export function buildResponsesObject(responseId, model, created, fullText, thinkingText, toolCalls, usage, opts, toolNamespaceMap) {
  const o = opts || {};
  const truncated = o.finishReason === 'length';
  const paused = o.finishReason === 'pause_turn';
  return {
    id: responseId,
    object: 'response',
    created_at: created,
    status: (truncated || paused) ? 'incomplete' : 'completed',
    completed_at: nowUnix(),
    error: null,
    incomplete_details: truncated ? { reason: 'max_output_tokens' }
      : paused ? { reason: 'pause_turn' } : null,
    input: o.input || [],
    instructions: o.instructions === undefined ? null : o.instructions,
    max_output_tokens: o.max_output_tokens === undefined ? null : o.max_output_tokens,
    model,
    output: buildResponsesOutput(fullText, thinkingText, toolCalls, toolNamespaceMap),
    output_text: fullText || '',
    parallel_tool_calls: true,
    previous_response_id: null,
    reasoning: o.reasoning || null,
    store: false,
    temperature: o.temperature === undefined ? 1 : o.temperature,
    text: { format: { type: 'text' } },
    tool_choice: o.tool_choice || 'auto',
    tools: o.tools || [],
    top_p: o.top_p === undefined ? 1 : o.top_p,
    truncation: 'disabled',
    usage: buildResponsesUsage(usage, 0),
    user: null,
    metadata: {},
  };
}

export function sendResponsesError(res, status, type, message, retryAfter, extra = null) {
  const body = { error: { message, type, code: null, param: null, ...(extra || {}) } };
  if (retryAfter !== undefined) body.retry_after = retryAfter;
  sendJSON(res, status, body);
}

// CC NDJSON → Responses 具名 SSE 事件（每个事件都必需的 sequence_number 递增发送）
export function createResponsesSseTranslator(model, responseId, created, toolNamespaceMap) {
  let seq = 0;
  const sse = (type, data) => 'event: ' + type + '\ndata: ' + JSON.stringify(Object.assign({ type, sequence_number: seq++ }, data)) + '\n\n';
  let createdSent = false;
  let current = null;
  let outputIndex = 0;
  const doneItems = [];
  let usage = null;
  let textAcc = '';
  let finishReason = null;
  // 是否见过完成信号（见 incompleteUpstreamDetail 的口径说明）
  let sawFinish = false;

  const baseResponse = (status, output) => ({
    id: responseId, object: 'response', created_at: created, status,
    output: output || [], output_text: '', model, error: null, incomplete_details: null,
    parallel_tool_calls: true, previous_response_id: null, store: false, tools: [], metadata: {},
  });

  function startResponse() {
    createdSent = true;
    return [
      sse('response.created', { response: baseResponse('in_progress') }),
      sse('response.in_progress', { response: baseResponse('in_progress') }),
    ];
  }

  function closeItem() {
    if (!current) return [];
    const out = [];
    const item = current.item;
    const idx = current.index;
    if (current.kind === 'message') {
      out.push(sse('response.output_text.done', { item_id: item.id, output_index: idx, content_index: 0, text: current.textBuf, logprobs: [] }));
      out.push(sse('response.content_part.done', {
        item_id: item.id, output_index: idx, content_index: 0,
        part: { type: 'output_text', text: current.textBuf, annotations: [] },
      }));
      item.content = [{ type: 'output_text', text: current.textBuf, annotations: [] }];
      item.status = 'completed';
    } else if (current.kind === 'function_call') {
      out.push(sse('response.function_call_arguments.done', { item_id: item.id, output_index: idx, arguments: item.arguments }));
      item.status = 'completed';
    } else if (current.kind === 'custom_tool_call') {
      out.push(sse('response.custom_tool_call_input.done', { item_id: item.id, output_index: idx, input: item.input }));
      item.status = 'completed';
    } else if (current.kind === 'reasoning') {
      out.push(sse('response.reasoning_summary_text.done', { item_id: item.id, output_index: idx, summary_index: 0, text: current.textBuf }));
      out.push(sse('response.reasoning_summary_part.done', {
        item_id: item.id, output_index: idx, summary_index: 0,
        part: { type: 'summary_text', text: current.textBuf },
      }));
      item.summary = [{ type: 'summary_text', text: current.textBuf }];
      item.status = 'completed';
    }
    out.push(sse('response.output_item.done', { output_index: idx, item }));
    doneItems.push(item);
    current = null;
    return out;
  }

  function openItem(kind, item) {
    const out = closeItem();
    current = { kind, index: outputIndex++, item, textBuf: '' };
    out.push(sse('response.output_item.added', { output_index: current.index, item }));
    if (kind === 'message') {
      out.push(sse('response.content_part.added', {
        item_id: item.id, output_index: current.index, content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      }));
    } else if (kind === 'reasoning') {
      out.push(sse('response.reasoning_summary_part.added', {
        item_id: item.id, output_index: current.index, summary_index: 0,
        part: { type: 'summary_text', text: '' },
      }));
    }
    return out;
  }

  return {
    lastCcEvent: '',
    upstreamError: null,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    // 提前发 created/in_progress（不带内容）：上游是 reasoning 模型，大 prompt 首字可能要十几秒，
    // 这期间一个字节都不出网就会被中间层（实测 EdgeOne 源站 ~15s）或客户端首字节超时掐掉
    start: startResponse,
    get started() { return createdSent; },
    // 是否真的产出过 output item（开过 item 或收尾过 item 都算）。
    // #54 之后 created/in_progress 在收到 200 时就先行发出，started 恒为 true，
    // 零输出防护不能再拿它当判据 —— 只能看「有没有实际内容」。
    get hasOutput() { return outputIndex > 0 || doneItems.length > 0; },
    get stopReason() { return finishReason; },
    parseLine(line) {
      const trimmed = line.trim();
      if (!trimmed || trimmed === '[DONE]' || trimmed.startsWith(':')) return null;
      let event;
      try { event = JSON.parse(trimmed); } catch { return null; }
      if (!event.type) return null;
      this.lastCcEvent = event.type;
      const out = [];

      switch (event.type) {
        case 'text-start': case 'reasoning-start': case 'start': case 'start-step':
          break;

        case 'text-delta': {
          const text = event.text || event.delta || '';
          if (!text) break;
          if (!createdSent) out.push.apply(out, startResponse());
          if (!current || current.kind !== 'message') {
            out.push.apply(out, openItem('message', { type: 'message', id: newResponsesId('msg_'), status: 'in_progress', role: 'assistant', content: [] }));
          }
          current.textBuf += text;
          textAcc += text;
          out.push(sse('response.output_text.delta', { item_id: current.item.id, output_index: current.index, content_index: 0, delta: text, logprobs: [] }));
          break;
        }

        case 'reasoning-delta': {
          const text = event.text || '';
          if (!text) break;
          if (!createdSent) out.push.apply(out, startResponse());
          if (!current || current.kind !== 'reasoning') {
            out.push.apply(out, openItem('reasoning', { type: 'reasoning', id: newResponsesId('rs_'), summary: [], status: 'in_progress' }));
          }
          current.textBuf += text;
          out.push(sse('response.reasoning_summary_text.delta', {
            item_id: current.item.id, output_index: current.index, summary_index: 0, delta: text,
          }));
          break;
        }

        case 'tool-call': {
          if (!createdSent) out.push.apply(out, startResponse());
          const callId = event.toolCallId || newResponsesId('call_');
          const args = typeof event.input === 'string' ? event.input : JSON.stringify(event.input || {});
          const item = {
            type: 'function_call', id: newResponsesId('fc_'), call_id: callId,
            name: event.toolName || '', arguments: '', status: 'in_progress',
          };
          const split = splitNamespacedToolName(item.name, toolNamespaceMap);
          if (split) { item.name = split.name; if (split.namespace) item.namespace = split.namespace; }
          if (split?.custom) {
            const input = customInput(args);
            item.type = 'custom_tool_call'; item.id = newResponsesId('ctc_'); item.input = ''; delete item.arguments;
            out.push.apply(out, openItem('custom_tool_call', item));
            item.input = input;
            out.push(sse('response.custom_tool_call_input.delta', { item_id: item.id, output_index: current.index, delta: input }));
          } else {
            out.push.apply(out, openItem('function_call', item));
            current.item.arguments = args;
            out.push(sse('response.function_call_arguments.delta', { item_id: current.item.id, output_index: current.index, delta: args }));
          }
          break;
        }

        case 'finish': {
          sawFinish = true;
          // 必须归一化：截断类不止 'length'（还有 max_output_tokens /
          // model_context_window_exceeded），原来直接比对原始值会漏判成 completed。
          finishReason = event.finishReason ? mapFinishReason(event.finishReason) : null;
          const u = event.totalUsage || event.usage || null;
          if (u) {
            normalizeUsage(u);
            usage = u;
            this.inputTokens = u.inputTokens || 0;
            this.outputTokens = u.outputTokens || 0;
            this.cachedInputTokens = u.cachedInputTokens || 0;
          }
          break;
        }

        case 'error': {
          this.upstreamError = mapCcEventError(event);
          // 上游在 HTTP 200 之后于**流内**报错时，这里以前只赋值不打日志：客户端收到 400，
          // 而 journalctl 里一片安静（本次排障就是靠 nginx 的 body_bytes_sent=0 反推的）。
          // 对齐 /v1/chat/completions 路径的 CC stream error。
          log('warn', 'CC stream error', {
            path: '/v1/responses',
            message: event.error?.message || event.message || 'Unknown error',
            upstreamStatus: this.upstreamError.reportedStatus,
            upstreamRetryable: event.error?.isRetryable,
            retryable: this.upstreamError.retryable,
            code: this.upstreamError.code,
            mappedTo: this.upstreamError.status,
          });
          break;
        }

        default: break;
      }
      return out.length ? out : null;
    },
    finish() {
      if (!createdSent) return [];
      const out = closeItem();
      // 上游没有正常走完 finish —— 不能报 response.completed（那是把截断谎报成完整）。
      // 对齐 CLI：按可重试的 upstream_error 处理。
      const incomplete = incompleteUpstreamDetail(sawFinish, finishReason);
      if (incomplete) {
        log('warn', 'Upstream stream incomplete', { path: '/v1/responses', reason: incomplete });
        out.push(sse('response.failed', {
          response: Object.assign(baseResponse('failed'), {
            error: { code: 'upstream_error', message: incompleteUpstreamError(incomplete).body.error.message },
          }),
        }));
        return out;
      }
      // 'length' 表示被截断（max_output_tokens / model_context_window_exceeded 都归一到这里）；
      // 'pause_turn' 同样是「后面还有内容没发完」，规范要求 status=incomplete。
      const truncated = finishReason === 'length';
      const paused = finishReason === 'pause_turn';
      out.push(sse(truncated || paused ? 'response.incomplete' : 'response.completed', {
        response: Object.assign(baseResponse(truncated || paused ? 'incomplete' : 'completed', doneItems.slice()), {
          output_text: textAcc,
          incomplete_details: truncated ? { reason: 'max_output_tokens' }
            : paused ? { reason: 'pause_turn' } : null,
          usage: buildResponsesUsage(usage, this.outputTokens),
        }),
      }));
      return out;
    },
    fail(message) {
      if (!createdSent) return [];
      return [sse('response.failed', {
        response: Object.assign(baseResponse('failed'), {
          error: { code: 'upstream_error', message: message || 'Upstream error' },
        }),
      })];
    },
    errorEvent(message) {
      return sse('error', { code: null, message: message || 'Upstream error', param: null });
    },
  };
}
