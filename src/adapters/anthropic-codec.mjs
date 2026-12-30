/**
 * Anthropic /v1/messages 协议转换、SSE 翻译器与错误响应（Layer 4）。
 */
import crypto, { randomUUID } from 'crypto';
import {
  CFG,
  STREAM_IDLE_TIMEOUT_MS,
  log,
  tryParseJSON,
} from '../config.mjs';
import {
  mapFinishReason,
  incompleteUpstreamDetail,
  incompleteUpstreamError,
  normalizeUsage,
  applyCapturedCacheWriteTokens,
  readCacheWriteTokensEvent,
  mapCcEventError,
} from '../errors.mjs';
import { createIdleWatchdog } from '../http.mjs';
import { decodeWebSearchResultBlocks } from '../web-search.mjs';

// ── Anthropic /v1/messages 协议转换 ─────────────────

export function mapAnthropicStopReason(finishReason) {
  switch (finishReason) {
    case 'tool_calls': return 'tool_use';
    case 'length': return 'max_tokens';
    case 'stop': return 'end_turn';
    // Anthropic 的原生枚举，必须原样透出：它表示「这一轮被暂停，后面还有内容」。
    // 折成 end_turn 会让下游把半截回答当成写完了（CLI 是靠自动续写把它吸收掉的，
    // 代理不自动续写，就必须如实上报，不能吞掉）。
    case 'pause_turn': return 'pause_turn';
    case 'refusal': return 'refusal';
    default: return 'end_turn';
  }
}

// Generate a Claude-format fake signature for thinking blocks.
// Anthropic validates thinking signatures cryptographically; third-party
// proxies cannot mint valid ones. Claude Code's shallow check only requires
// base64 starting with 'E' (single-layer) / 'R' (double-layer) with payload
// first byte 0x12 — this satisfies that, letting CC display thinking.
// The payload is derived from the thinking text so each block's signature
// differs (closer to spec, avoids identical-signature quirks).
export function fakeThinkingSignature(thinkingText) {
  const seed = crypto.createHash('sha256').update(thinkingText || 'dsh-proxy-thinking').digest().subarray(0, 64);
  const raw = Buffer.concat([Buffer.from([0x12, seed.length]), seed]);
  return raw.toString('base64');
}

// Anthropic 服务端工具的 type → 内部种类。这类工具没有 input_schema，由 Anthropic 服务器执行；
// 经 CC 上游时只能由本 proxy 代为执行（web_search 已实现，见 executeWebSearch）或剥掉。
export const SERVER_TOOL_TYPES = {
  web_search_20250305: 'web_search',
  web_fetch_20250910: 'web_fetch',
};
export const DEFAULT_WEB_SEARCH_MAX_USES = 5;
const strippedServerToolWarned = new Set();
export function warnServerToolStripped(type) {
  if (strippedServerToolWarned.has(type)) return;
  strippedServerToolWarned.add(type);
  log('info', 'Stripped Anthropic server tool (not executable via CC upstream)', {
    type,
    hint: type === 'web_search_20250305' ? 'set CC_WEB_SEARCH=1 to serve it via /v1/web-search' : undefined,
  });
}

export function convertAnthropicToOpenAI(anthropicReq) {
  // 1. Extract system prompt (top-level, not in messages array)
  let systemPrompt = '';
  let systemBlocks = null;
  if (anthropicReq.system) {
    if (typeof anthropicReq.system === 'string') {
      systemPrompt = anthropicReq.system;
    } else if (Array.isArray(anthropicReq.system)) {
      // 保留 cache_control：buildCcRequest 需要块数组才能把断点下发（CLI 的 params.system 就是块数组）
      systemBlocks = anthropicReq.system
        .filter(b => b && b.type === 'text')
        .map(b => {
          const blk = { type: 'text', text: b.text ?? '' };
          if (b.cache_control) blk.cache_control = b.cache_control;
          return blk;
        });
      systemPrompt = systemBlocks.map(b => b.text).join('\n');
    }
  }

  // 2. Build tool name map + convert messages
  const toolNameFromId = {};
  const openaiMessages = [];

  if (systemPrompt) {
    openaiMessages.push({ role: 'system', content: systemBlocks && systemBlocks.length ? systemBlocks : systemPrompt });
  }

  const messages = anthropicReq.messages || [];
  for (const msg of messages) {
    if (msg.role === 'assistant') {
      // 一条 Anthropic assistant 消息可能内含 [text?, server_tool_use, web_search_tool_result, text]
      //（本 proxy 上一轮代执行搜索后回给客户端、客户端原样带回的形态）。OpenAI 语义要求拆成
      // assistant{tool_calls} → tool{result} → assistant{text}，所以遇到搜索结果块时先 flush。
      let textContent = '';
      // Anthropic 的 thinking block 承载思考内容，需转成 reasoning_content
      // 交给 buildCcRequest 回传，否则 CC 会因缺少 reasoning 而拒绝
      let thinkingContent = '';
      let textParts = [];
      let textHasCache = false;
      let toolCalls = [];
      let pushedAny = false;
      const flushAssistant = () => {
        if (!textParts.length && !thinkingContent && !toolCalls.length) return;
        const assistantMsg = { role: 'assistant', content: (textParts.length > 1 || textHasCache) ? textParts : (textContent || null) };
        if (thinkingContent) assistantMsg.reasoning_content = thinkingContent;
        if (toolCalls.length > 0) assistantMsg.tool_calls = toolCalls;
        openaiMessages.push(assistantMsg);
        pushedAny = true;
        textContent = ''; thinkingContent = ''; textParts = []; textHasCache = false; toolCalls = [];
      };
      const blocks = Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: msg.content || '' }];
      for (const block of blocks) {
        if (block.type === 'text') {
          textContent += block.text || '';
          const part = { type: 'text', text: block.text || '' };
          if (block.cache_control) { part.cache_control = block.cache_control; textHasCache = true; }
          textParts.push(part);
        } else if (block.type === 'thinking') {
          thinkingContent += block.thinking || '';
        } else if (block.type === 'tool_use' || block.type === 'server_tool_use') {
          // server_tool_use = 本 proxy 上一轮代执行的搜索调用，回放成普通 tool_call
          toolNameFromId[block.id] = block.name;
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input || {}),
            },
          });
        } else if (block.type === 'web_search_tool_result') {
          flushAssistant();
          openaiMessages.push({
            role: 'tool',
            tool_call_id: block.tool_use_id,
            name: toolNameFromId[block.tool_use_id] || 'web_search',
            content: decodeWebSearchResultBlocks(block.content),
          });
          pushedAny = true;
        }
      }
      flushAssistant();
      // 保持原行为：空 assistant 消息也推一条 content:null（不能在 tool 消息后多推一条空的）
      if (!pushedAny) openaiMessages.push({ role: 'assistant', content: null });
    } else if (msg.role === 'user') {
      let textContent = '';
      // parts 保持原始顺序（text / image_url），与 CLI 的 toWireMessages 一致
      const parts = [];
      let textHasCache = false;
      const toolResults = [];
      if (typeof msg.content === 'string') {
        textContent = msg.content;
      } else if (Array.isArray(msg.content)) {
        for (const block of msg.content) {
          if (block.type === 'text') {
            textContent += block.text || '';
            const part = { type: 'text', text: block.text || '' };
            if (block.cache_control) { part.cache_control = block.cache_control; textHasCache = true; }
            parts.push(part);
          } else if (block.type === 'image') {
            // Anthropic 图片块：{ type:'image', source:{ type:'base64', media_type, data } } 或 source.url
            const s = block.source || {};
            const url = s.type === 'base64' && s.data
              ? `data:${s.media_type || 'image/png'};base64,${s.data}`
              : (s.url || '');
            if (url) parts.push({ type: 'image_url', image_url: { url } });
          } else if (block.type === 'tool_result') {
            toolResults.push(block);
          }
        }
      }
      if (textContent) {
        // 暂存，tool_result 优先入队：OpenAI 语义要求 tool 消息紧跟 assistant 的
        // tool_calls，同一条 user 消息里的文本要排在 tool 结果之后
      }
      for (const tr of toolResults) {
        const toolContent = typeof tr.content === 'string' ? tr.content
          : Array.isArray(tr.content) ? tr.content.map(c => c.text || '').join('\n')
          : String(tr.content || '');
        // OpenAI 语义里 tool 消息的 name 是可选的；会话恢复等场景下 tool_use_id 可能
        // 找不到对应 assistant tool_use（历史被客户端裁剪），此时不硬塞空 name，
        // 避免 CC 上游报 "Tool result is missing"（issue #15）
        const toolMsg = { role: 'tool', tool_call_id: tr.tool_use_id, content: toolContent };
        if (toolNameFromId[tr.tool_use_id]) toolMsg.name = toolNameFromId[tr.tool_use_id];
        openaiMessages.push(toolMsg);
      }
      if (parts.length || textContent) {
        // 单块纯文本仍用字符串（线格不变）；多块 / 带断点 / 含图片时用块数组（CLI 的形态）。
        // 注意：content 为字符串时 parts 为空，必须用 textContent 判空（否则整条消息会丢）
        const singleText = parts.length <= 1 && (parts.length === 0 || parts[0].type === 'text') && !textHasCache;
        openaiMessages.push({ role: 'user', content: singleText ? textContent : parts });
      }
    }
  }

  // 3. Build OpenAI request
  const openaiReq = {
    model: anthropicReq.model || 'deepseek/deepseek-v4-flash',
    messages: openaiMessages,
    max_tokens: anthropicReq.max_tokens || 64000,
    stream: anthropicReq.stream === true,
  };

  // 4. Map tools
  // Anthropic 服务端工具（web_search_20250305 等）没有 input_schema，原实现会把它压成一个
  // 无描述、空参数的 function tool 喂给模型（模型要么不用，要么瞎调后客户端找不到处理器）。
  // 现在：默认剥掉；CC_WEB_SEARCH=1 时把 web_search 改写成带真实 schema 的 function tool，
  // 并把 max_uses / 域名限制记到 openaiReq._serverTools，由 handleMessages 的搜索循环消费。
  if (anthropicReq.tools && anthropicReq.tools.length > 0) {
    const serverTools = {};
    const mapped = [];
    for (const t of anthropicReq.tools) {
      const serverKind = SERVER_TOOL_TYPES[t.type];
      if (serverKind) {
        if (!CFG.webSearch || serverKind !== 'web_search') {
          warnServerToolStripped(t.type);
          continue;
        }
        serverTools[t.name] = {
          kind: serverKind,
          maxUses: Number.isInteger(t.max_uses) && t.max_uses > 0 ? t.max_uses : DEFAULT_WEB_SEARCH_MAX_USES,
          allowedDomains: Array.isArray(t.allowed_domains) && t.allowed_domains.length ? t.allowed_domains : null,
          blockedDomains: Array.isArray(t.blocked_domains) && t.blocked_domains.length ? t.blocked_domains : null,
          used: 0,
        };
        mapped.push({
          type: 'function',
          function: {
            name: t.name,
            description: 'Search the web for current information. Returns a numbered list of results with title, URL and snippet. Use it when the answer depends on recent events or facts you are not certain about.',
            parameters: {
              type: 'object',
              properties: { query: { type: 'string', description: 'The search query' } },
              required: ['query'],
            },
          },
        });
        continue;
      }
      mapped.push({
        type: 'function',
        function: {
          name: t.name,
          description: t.description || '',
          parameters: t.input_schema || { type: 'object', properties: {} },
        },
      });
    }
    if (mapped.length > 0) openaiReq.tools = mapped;
    if (Object.keys(serverTools).length > 0) openaiReq._serverTools = serverTools;
  }

  // 5. Map tool_choice
  if (anthropicReq.tool_choice) {
    const tc = anthropicReq.tool_choice;
    if (tc.type === 'auto' || tc.type === undefined) {
      openaiReq.tool_choice = 'auto';
    } else if (tc.type === 'any') {
      openaiReq.tool_choice = 'required';
    } else if (tc.type === 'tool') {
      openaiReq.tool_choice = { type: 'function', function: { name: tc.name } };
    } else if (tc.type === 'none') {
      openaiReq.tool_choice = 'none';
    }
  }

  // 6. Optional params
  if (anthropicReq.temperature !== undefined) openaiReq.temperature = anthropicReq.temperature;
  if (anthropicReq.top_p !== undefined) openaiReq.top_p = anthropicReq.top_p;
  if (anthropicReq.stop_sequences) openaiReq.stop = anthropicReq.stop_sequences;
  if (anthropicReq.metadata?.user_id) openaiReq.user = anthropicReq.metadata.user_id;

  // 7. Anthropic thinking → reasoning_effort（LiteLLM 标准映射）
  if (anthropicReq.thinking) {
    const t = anthropicReq.thinking;
    if (t.type === 'disabled' || t.type === 'none') {
      // 不发送 reasoning_effort
    } else if (t.type === 'adaptive') {
      openaiReq.reasoning_effort = t.effort ?? 'medium';
    } else if (t.budget_tokens !== undefined) {
      if (t.budget_tokens >= 10000) openaiReq.reasoning_effort = 'high';
      else if (t.budget_tokens >= 5000) openaiReq.reasoning_effort = 'medium';
      else if (t.budget_tokens >= 2000) openaiReq.reasoning_effort = 'low';
      else openaiReq.reasoning_effort = 'low'; // <2000 → low
    }
  }

  return openaiReq;
}

/**
 * Async generator that reads CC NDJSON response body and yields
 * Anthropic SSE events for streaming.
 */
export async function* createAnthropicSseTranslator(response, model, messageId, ctx) {
  // 搜索循环会用多个翻译器实例续写同一条消息：块索引从 ctx 接续，结束时写回（见 finally）
  let nextBlockIndex = ctx.nextBlockIndex ?? 0;
  let currentBlockIndex = -1;
  let currentBlockType = null;
  let blockStarted = false;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteTokens = 0;
  let capturedCacheWriteTokens = null;
  let lastUsage = null;
  let noCacheTokens = -1;   // -1 = 上游未提供该字段，改用减法兜底
  let stopReason = null;
  // 归一化后的 finishReason（mapAnthropicStopReason 之前的值），用于判定「是否正常结束」
  let finishNorm = null;
  // 是否见过终态 finish 事件。CLI 用同一个标志判定流是否被截断 —— 它只认 'finish'，
  // 'finish-step' 不在 CLI 的事件集里，故这里同样只认 'finish'。
  let sawFinish = false;
  let hasError = false;
  let currentThinkingText = ''; // accumulated thinking text for the open block

  // Close the current block (text or thinking) if one is active.
  // For thinking blocks, emit a signature_delta (Anthropic standard) before stop.
  function closeBlock() {
    if (blockStarted) {
      const idx = currentBlockIndex;
      const type = currentBlockType;
      let out = '';
      if (type === 'thinking') {
        out += `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: idx, delta: { type: 'signature_delta', signature: fakeThinkingSignature(currentThinkingText) } })}\n\n`;
        currentThinkingText = '';
      }
      blockStarted = false;
      currentBlockType = null;
      return out + `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: idx })}\n\n`;
    }
    return '';
  }
  const closeTextBlock = closeBlock;

  // Open a new block of the given type (closing any previous block first)
  function startBlock(type, contentBlock) {
    if (!blockStarted || currentBlockType !== type) {
      const close = closeBlock();
      currentBlockIndex = nextBlockIndex++;
      currentBlockType = type;
      blockStarted = true;
      return close + `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: currentBlockIndex, content_block: contentBlock })}\n\n`;
    }
    return '';
  }

  // Open a new text block (closing any previous block first)
  function startTextBlock() {
    return startBlock('text', { type: 'text', text: '' });
  }

  // Open a new thinking block (closing any previous block first)
  function startThinkingBlock() {
    return startBlock('thinking', { type: 'thinking', thinking: '' });
  }

  // Emit message_start (always the first event)；搜索循环第 2 轮起由 ctx.suppressMessageStart 抑制
  if (!ctx.suppressMessageStart) yield `event: message_start\ndata: ${JSON.stringify({
    type: 'message_start',
    message: {
      id: messageId,
      type: 'message',
      role: 'assistant',
      content: [],
      model,
      usage: { input_tokens: 0, output_tokens: 0 },
    }
  })}\n\n`;

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const idle = createIdleWatchdog(STREAM_IDLE_TIMEOUT_MS);

  try {
    while (true) {
      const result = await Promise.race([reader.read(), idle.arm()]);
      const { done, value } = result;
      if (done) break;
      ctx.bytesReceived += value.length;
      const chunkText = decoder.decode(value, { stream: true });
      buffer += chunkText;
      // 同 handleChatCompletions：无换行即无完整行，跳过全量 split
      let lines = [];
      if (chunkText.indexOf('\n') !== -1) {
        lines = buffer.split('\n');
        buffer = lines.pop() || '';
      }

      let hadOutput = false;
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed === '[DONE]') continue;
        let event;
        try { event = JSON.parse(trimmed); } catch { continue; }
        if (!event.type) continue;
        ctx.lastCcEvent = event.type;

        switch (event.type) {
          case 'start': case 'start-step': case 'text-start': case 'reasoning-start':
            // Signal events, no user-visible data
            break;

          case 'reasoning-delta': {
            // CC reasoning → Anthropic thinking block (Claude Code shows this as thinking)
            const text = event.text || '';
            if (!text) break;
            const startBlock = startThinkingBlock();
            currentThinkingText += text;
            if (ctx.serverTools) ctx.thinkingAll = (ctx.thinkingAll || '') + text; // 搜索循环追加历史时回传 reasoning
            yield startBlock + `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: currentBlockIndex, delta: { type: 'thinking_delta', thinking: text } })}\n\n`;
            hadOutput = true;
            break;
          }

          case 'text-delta': {
            const text = event.text || '';
            const startBlock = startTextBlock();
            yield startBlock + `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: currentBlockIndex, delta: { type: 'text_delta', text } })}\n\n`;
            outputTokens += 1;
            hadOutput = true;
            if (ctx.serverTools) ctx.roundText = (ctx.roundText || '') + text; // 搜索循环追加历史时保留本轮已发文本
            break;
          }

          case 'tool-call': {
            // Close any pending text block
            const closeBlock = closeTextBlock();
            if (closeBlock) yield closeBlock;

            const id = event.toolCallId || `toolu_${randomUUID().slice(0, 12)}`;
            const name = event.toolName || '';
            const input = typeof event.input === 'string' ? event.input : JSON.stringify(event.input || {});

            // 服务端工具（web_search）：不当客户端 tool_use 下发——客户端没有它的处理器——
            // 改发 Anthropic 的 server_tool_use 块，并登记到 ctx.pendingSearches 交给
            // handleMessages 的搜索循环执行。本轮不终结消息（见 finalize 处的早退）。
            if (ctx.serverTools && ctx.serverTools[name]) {
              const srvId = 'srvtoolu_' + randomUUID().slice(0, 12);
              const srvIndex = nextBlockIndex++;
              yield `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: srvIndex, content_block: { type: 'server_tool_use', id: srvId, name, input: {} } })}\n\n`;
              yield `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: srvIndex, delta: { type: 'input_json_delta', partial_json: input } })}\n\n`;
              yield `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: srvIndex })}\n\n`;
              outputTokens += 20;
              hadOutput = true;
              (ctx.pendingSearches ||= []).push({
                id: srvId,                                    // 发给客户端的 id（回放时客户端原样带回）
                name,
                input: tryParseJSON(input),
                upstreamToolCallId: event.toolCallId || srvId, // 追加历史时对齐上游生成的 id
              });
              break;
            }

            const tcIndex = nextBlockIndex++;
            yield `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: tcIndex, content_block: { type: 'tool_use', id, name, input: {} } })}\n\n`;
            yield `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: tcIndex, delta: { type: 'input_json_delta', partial_json: input } })}\n\n`;
            yield `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: tcIndex })}\n\n`;
            outputTokens += 20;
            break;
          }

          case 'finish-step':
          case 'finish': {
            // 上游的 finishReason 是 'tool-calls'（连字符），必须先过 mapFinishReason 规范化成
            // 'tool_calls'，否则会掉进 mapAnthropicStopReason 的 default 变成 end_turn。
            // 真机实测踩到过：工具调用成功但 stop_reason 报 end_turn。
            sawFinish = true;   // finish-step 与 finish 都算完成信号
            if (event.finishReason) {
              finishNorm = mapFinishReason(event.finishReason);
              stopReason = mapAnthropicStopReason(finishNorm);
              ctx.finishReason = finishNorm;
            }
            const u = event.totalUsage || event.usage;
            if (u) {
              lastUsage = u;
              inputTokens = u.inputTokens ?? inputTokens;
              outputTokens = u.outputTokens ?? outputTokens;
              cachedInputTokens = u.cachedInputTokens ?? cachedInputTokens;
              if (typeof u.inputTokenDetails?.noCacheTokens === 'number') {
                noCacheTokens = u.inputTokenDetails.noCacheTokens;
              }
              ctx.inputTokens = inputTokens;
              ctx.outputTokens = outputTokens;
              ctx.cachedInputTokens = cachedInputTokens;
            }
            // 上游未回报 usage 时保留本地按 delta 计数的估算值——清零会把有内容的
            // 响应误判成零输出（触发 429）。未知字段保持原值即可。
            break;
          }

          case 'error': {
            hasError = true;
            const upstreamError = mapCcEventError(event);
            ctx.upstreamError = upstreamError;
            // 未 started 时不下发流内错误事件：外层据此决定代理端重试或回 JSON 403。
            if (ctx.started) {
              yield `event: error\ndata: ${JSON.stringify({ type: 'error', error: upstreamError.body.error })}\n\n`;
            }
            break;
          }

          case 'cache-write-tokens': {
            const cw = readCacheWriteTokensEvent(event);
            if (cw !== null) capturedCacheWriteTokens = cw;
            break;
          }

          case 'reasoning-end': case 'provider-metadata': case 'tool-input-start': case 'tool-input-delta': case 'tool-input-end': case 'tool-error': case 'text-end':
          case 'file': case 'source': case 'abort':
            // Silent - no user-visible content
            break;
          default:
            log('warn', 'Unknown CC event type', { type: event.type });
            break;
        }
      }
    }

    // 事件按最后一个有效值处理；usage 的正值优先，最终统一归一化。
    const finalRoundUsage = lastUsage || {};
    applyCapturedCacheWriteTokens(finalRoundUsage, capturedCacheWriteTokens);
    normalizeUsage(finalRoundUsage);
    if (lastUsage) {
      inputTokens = finalRoundUsage.inputTokens ?? inputTokens;
      outputTokens = finalRoundUsage.outputTokens ?? outputTokens;
      cachedInputTokens = finalRoundUsage.cachedInputTokens ?? cachedInputTokens;
      noCacheTokens = finalRoundUsage.inputTokenDetails?.noCacheTokens ?? noCacheTokens;
    }
    cacheWriteTokens = finalRoundUsage.inputTokenDetails?.cacheWriteTokens ?? 0;

    // 无论上游是否回报 usage，都把本地计数同步进 ctx（零输出判定与超时日志依赖它）。
    // 注意：ctx.inputTokens 保存的是上游原始总数，仅供日志排查；
    // message_delta 的 input_tokens 走 anthropicInputTokens / noCacheTokens 换算，不读它。
    ctx.inputTokens = inputTokens;
    ctx.outputTokens = outputTokens;
    ctx.cachedInputTokens = cachedInputTokens;
    ctx.cacheWriteTokens = cacheWriteTokens;

    // Finalize — close pending text block, emit message_delta + message_stop
    if (!hasError) {
      const closeBlock = closeTextBlock();
      if (closeBlock) yield closeBlock;

      // 搜索循环：本轮有待执行的服务端工具调用 → 不发 message_delta / message_stop，
      // 把本轮 usage 累进 ctx.usageCarry，由 handleMessages 执行搜索后开下一轮续写。
      if (ctx.pendingSearches && ctx.pendingSearches.length) {
        const c = (ctx.usageCarry ||= { input: 0, output: 0, cached: 0, cacheWrite: 0 });
        c.input += noCacheTokens >= 0 ? noCacheTokens : Math.max(0, inputTokens - cachedInputTokens - (cacheWriteTokens || 0));
        c.output += outputTokens;
        c.cached += cachedInputTokens;
        c.cacheWrite += cacheWriteTokens || 0;
        return;
      }

      // 上游没有正常走完 finish（无 finish 事件 / provider 报连接失败）：
      // 绝不能补一个 end_turn 就 message_stop —— 那等于把截断谎报成完整回答。
      // 对齐 CLI：这一族一律按可重试错误处理。
      const incomplete = incompleteUpstreamDetail(sawFinish, finishNorm);
      if (incomplete) {
        log('warn', 'Upstream stream incomplete', { path: '/v1/messages', reason: incomplete });
        yield `event: error\ndata: ${JSON.stringify({ type: 'error', error: incompleteUpstreamError(incomplete).body.error })}\n\n`;
      // 输出 token 为 0 时记为错误，避免下游异常计费
      } else if (outputTokens === 0 && finishNorm !== 'refusal') {
        yield `event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'Empty response from upstream (zero output tokens)' }, retry_after: 10 })}\n\n`;
      } else {
        // 搜索循环：前几轮的 usage 记在 ctx.usageCarry，这里一并汇总（下游只看这一条 message_delta 计费）
        const carry = ctx.usageCarry || { input: 0, output: 0, cached: 0, cacheWrite: 0 };
        const finalUsage = {
          output_tokens: outputTokens + carry.output,
          cache_read_input_tokens: cachedInputTokens + carry.cached,
          cache_creation_input_tokens: (cacheWriteTokens || 0) + carry.cacheWrite,
          // 只计非缓存部分；否则下游把 input 与 cache_read 相加会得到约两倍（issue #25）
          input_tokens: (noCacheTokens >= 0
            ? noCacheTokens
            : Math.max(0, inputTokens - cachedInputTokens - (cacheWriteTokens || 0))) + carry.input,
        };
        if (ctx.searchCount) finalUsage.server_tool_use = { web_search_requests: ctx.searchCount };
        yield `event: message_delta\ndata: ${JSON.stringify({
          type: 'message_delta',
          delta: { stop_reason: stopReason || 'end_turn' },
          usage: finalUsage,
        })}\n\n`;

        yield `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`;
      }
    }
  } finally {
    ctx.nextBlockIndex = nextBlockIndex; // 搜索循环下一轮 / 结果块从这里接着编号
    // 确保流中断时通知上游
    idle.dispose();
    try { reader.cancel().catch(() => {}); } catch {}
  }
}

export function sendAnthropicError(res, status, type, message, retryAfter, extra = null) {
  const body = { type: 'error', error: { type, message, ...(extra || {}) } };
  const headers = { 'Content-Type': 'application/json' };
  if (retryAfter !== undefined) {
    body.retry_after = retryAfter;
    headers['Retry-After'] = String(retryAfter);
  }
  res.writeHead(status, headers);
  res.end(JSON.stringify(body));
}
