/**
 * OpenAI Responses API (/v1/responses) 路由处理器（Layer 4）。
 */
import { randomUUID } from 'crypto';
import {
  STREAM_IDLE_TIMEOUT_MS,
  NONSTREAM_IDLE_TIMEOUT_MS,
  UPSTREAM_RETRY_MAX,
  REGION_RETRY_MAX,
  UPSTREAM_RETRY_BASE_MS,
  TIMEOUT_REDUCE_CONTEXT_THRESHOLD,
  runtimeState,
  upstreamRetryStats,
  sleep,
  log,
  summarizeUpstreamError,
  nowUnix,
  tryParseJSON,
} from '../config.mjs';
import {
  isRetryableUpstreamError,
  mapFinishReason,
  incompleteUpstreamDetail,
  incompleteUpstreamError,
  normalizeUsage,
  mapCcError,
  mapCcEventError,
} from '../errors.mjs';
import { readBody, waitDrain, createIdleWatchdog, sendJSON, getApiKey } from '../http.mjs';
import { ensureInitialized } from '../session.mjs';
import { buildCcRequest, forwardToCC } from '../wire.mjs';
import {
  newResponsesId,
  convertResponsesToChat,
  buildResponsesUsage,
  buildResponsesObject,
  sendResponsesError,
  createResponsesSseTranslator,
} from './openai-responses-codec.mjs';

export async function handleResponses(req, res) {
  let respReq;
  try {
    respReq = await readBody(req);
  } catch (e) {
    if (e.statusCode === 413) { sendResponsesError(res, 413, 'invalid_request_error', e.message); return; }
    sendResponsesError(res, 400, 'invalid_request_error', 'Invalid JSON body');
    return;
  }

  if (respReq.previous_response_id) {
    sendResponsesError(res, 400, 'invalid_request_error',
      'previous_response_id is not supported (this proxy is stateless); send the full input each turn');
    return;
  }

  const apiKey = getApiKey(req.headers);
  if (!apiKey) {
    sendResponsesError(res, 401, 'authentication_error',
      'Missing API key. Send in Authorization: Bearer <key> or x-api-key header');
    return;
  }

  let chatReq = convertResponsesToChat(respReq);
  if (!chatReq.messages.length) {
    sendResponsesError(res, 400, 'invalid_request_error', 'input is required');
    return;
  }

  const stream = chatReq.stream === true;
  const model = chatReq.model || 'deepseek/deepseek-v4-flash';
  const responseId = newResponsesId('resp_');
  const created = nowUnix();
  const echoOpts = {
    instructions: respReq.instructions === undefined ? null : respReq.instructions,
    max_output_tokens: respReq.max_output_tokens === undefined ? null : respReq.max_output_tokens,
    temperature: respReq.temperature,
    top_p: respReq.top_p,
    reasoning: respReq.reasoning || null,
    tool_choice: typeof respReq.tool_choice === 'string' ? respReq.tool_choice : 'auto',
    tools: respReq.tools || [],
  };
  const toolImages = [];
  const ccBody = buildCcRequest(chatReq, toolImages);
  const promptCacheKey = chatReq.prompt_cache_key;
  // respReq 是 Codex/客户端送来的完整会话，比 chatReq 还大一份，及时释放避免内存驻留
  chatReq = null;
  respReq = null;

  const abortController = new AbortController();
  let aborted = false;
  const startTime = Date.now();
  let bytesReceived = 0;
  let lastCcEvent = '';
  let reader = null;
  let translator = null;
  let precontentRetries = 0;
  const parsedRetryMax = Number.parseInt(process.env.CC_PRECONTENT_RETRY_MAX ?? '', 10);
  const precontentRetryMax = Number.isFinite(parsedRetryMax) && parsedRetryMax >= 0 ? Math.min(parsedRetryMax, 10) : Math.min(UPSTREAM_RETRY_MAX, 10);

  res.on('close', () => {
    if (res.writableEnded) return;
    aborted = true;
    log('warn', 'Client disconnected', {
      path: '/v1/responses', model, responseId, elapsedMs: Date.now() - startTime,
      bytesSent: bytesReceived, lastCcEvent: lastCcEvent || '(none)',
    });
    if (!abortController.signal.aborted) { try { abortController.abort(); } catch (e2) {} }
  });

  try {
    await ensureInitialized(apiKey, abortController.signal);
    // 区域限制（403 region_restricted）代理端内部重试：与 /v1/messages 同口径，默认 3 次。
    // 只在 HTTP 非 200 且可重试时重试；普通 403（含 upgrade_required）不重试、不改状态码。
    const openUpstream = async () => {
      for (let regionAttempt = 0; ; regionAttempt++) {
        const ccResponse = await forwardToCC(ccBody, apiKey, req.headers, abortController.signal, promptCacheKey);
        if (ccResponse.ok) return { response: ccResponse };
        const errorText = await ccResponse.text().catch(() => '');
        const mapped = mapCcError(ccResponse.status, errorText);
        log('error', 'CC API error', {
          status: ccResponse.status, path: '/v1/responses', code: mapped.code,
          ...(mapped.minVersion ? { minVersion: mapped.minVersion } : {}),
          ...(mapped.docs ? { docs: mapped.docs } : {}),
          body: summarizeUpstreamError(errorText),
        });
        if (mapped.retryable && !aborted && regionAttempt < REGION_RETRY_MAX) {
          upstreamRetryStats.rewinds++;
          log('warn', 'Upstream region_restricted (403, Responses) - retrying proxy-side', {
            path: '/v1/responses', code: mapped.code, status: mapped.status,
            attempt: regionAttempt + 1, maxAttempts: REGION_RETRY_MAX + 1, elapsedMs: Date.now() - startTime,
          });
          await sleep(UPSTREAM_RETRY_BASE_MS * (regionAttempt + 1));
          continue;
        }
        const extra = (mapped.code === 'upgrade_required' || mapped.code === 'region_restricted')
          ? { code: mapped.code, ...(mapped.minVersion ? { minVersion: mapped.minVersion } : {}), ...(mapped.docs ? { docs: mapped.docs } : {}) }
          : null;
        return { error: mapped, extra };
      }
    };
    const initial = await openUpstream();
    if (initial.error) {
      const mapped = initial.error;
      sendResponsesError(res, mapped.status, mapped.body.error.type, mapped.body.error.message, mapped.body.retry_after, initial.extra);
      return;
    }
    let ccResponse = initial.response;

    if (stream) {
      translator = createResponsesSseTranslator(model, responseId, created);
      let buffer = '';
      let started = false;
      let decoder = new TextDecoder();
      reader = ccResponse.body.getReader();
      let idle = createIdleWatchdog(STREAM_IDLE_TIMEOUT_MS);
      const SSE_HEADERS = {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
        'X-Accel-Buffering': 'no',
      };
      const writeEvents = async (evts) => {
        if (!started) { res.writeHead(200, SSE_HEADERS); started = true; }
        for (const e2 of evts) res.write(e2);
        await waitDrain(res);
      };

      // 上游已 200：立刻把响应头 + response.created / response.in_progress 推下去。
      // 不能等首个内容事件 —— Codex 实测 reasoning_effort=max + 大 prompt，首字要 15s+，
      // 这段时间此前**零字节出网**，于是 nginx access.log 全是 `499 0`（body_bytes_sent=0）、
      // 中间 CDN（EdgeOne）按源站超时掐掉连接、客户端只能每 15 秒重试一次。
      // created 是不带内容的协议首事件，先发符合 Responses 语义；上游随后失败会走 response.failed。
      await writeEvents(translator.start());

      // SSE 保活：对齐 /v1/messages 的心跳思路，但这里发**注释行**。
      // Responses 协议没有 ping 事件，塞未知 event 类型有被严格解析器判错的风险；
      // 注释行（以 ':' 开头）按 SSE 规范必须被忽略 —— chat 端点在静默事件时也是这么发的。
      // 为什么必须发：首字前的静默期实测 15~40s，中间层的"源站空闲"超时（EdgeOne 实测约 15s）
      // 会把连接掐掉 —— 现象是客户端 ~16s 断连、代理侧 Client disconnected、nginx 只记到很少字节。
      const heartbeat = setInterval(() => {
        // 回调是同步的，无法 await waitDrain，所以用 writableNeedDrain 直接跳过（背压时少一条注释无副作用）
        if (aborted || !started || res.writableEnded || res.writableNeedDrain) return;
        try { res.write(': keepalive\n\n'); } catch (e2) {}
      }, 5000);

      // Only buffered reasoning is reversible. Bound the buffer and commit it when full.
      const pendingLimit = 256 * 1024;
      let pending = [];
      let pendingBytes = 0;
      let committed = precontentRetryMax === 0;
      const queue = async (events) => {
        if (!events || !events.length) return;
        if (committed) { await writeEvents(events); return; }
        pending.push(...events);
        pendingBytes += events.reduce((n, event) => n + Buffer.byteLength(event), 0);
        if (translator.hasCommittedOutput || pendingBytes >= pendingLimit) {
          committed = true;
          const batch = pending; pending = []; pendingBytes = 0;
          await writeEvents(batch);
        }
      };
      const resetTranslator = () => {
        translator = createResponsesSseTranslator(model, responseId, created);
        translator.start(); // created and in_progress were already sent
        pending = []; pendingBytes = 0;
      };
      const retry = async (cause) => {
        if (committed || precontentRetries >= precontentRetryMax || aborted || abortController.signal.aborted) return false;
        // Do not await cancel: an outstanding read can otherwise hold up retry indefinitely.
        try { reader.cancel().catch(() => {}); } catch {}
        idle.dispose();
        // Only retry a smaller history before output. Never change user attachments.
        const budget = (precontentRetries === 0 ? 8 : 2) * 1024 * 1024;
        let retained = 0, omitted = 0;
        for (let i = toolImages.length - 1; i >= 0; --i) {
          const part = toolImages[i];
          if (!part.image) continue;
          if (!retained || retained + part.image.length <= budget) {
            retained += part.image.length;
          } else {
            delete part.image;
            delete part.mimeType;
            part.type = 'text';
            part.text = '[older tool screenshot omitted on retry; inspect again if needed]';
            omitted++;
          }
        }
        log('warn', 'Responses retry details', { cause, bytesReceived, retained, omitted,
          finishStep: lastCcEvent === 'finish-step', elapsedMs: Date.now() - startTime });
        precontentRetries++;
        upstreamRetryStats.rewinds++;
        await sleep(UPSTREAM_RETRY_BASE_MS * precontentRetries);
        if (aborted || abortController.signal.aborted) return false;
        let next;
        try { next = await openUpstream(); } catch (e) {
          log('warn', 'Responses retry connection failed', { message: e.message });
          return false;
        }
        if (next.error) {
          resetTranslator();
          await writeEvents(translator.fail(next.error.body.error.message));
          return 'ended';
        }
        log('warn', 'Responses pre-content retry', { cause, attempt: precontentRetries + 1 });
        resetTranslator();
        reader = next.response.body.getReader();
        decoder = new TextDecoder();
        buffer = ''; bytesReceived = 0; lastCcEvent = '';
        idle = createIdleWatchdog(STREAM_IDLE_TIMEOUT_MS);
        return true;
      };
      const fail = async (message) => {
        if (!committed) resetTranslator();
        await writeEvents(translator.fail(message));
      };

      try {
        attempts: while (!aborted) {
          try {
            readStream: while (true) {
              const { done, value } = await Promise.race([reader.read(), idle.arm()]);
              if (done || aborted || res.destroyed) break;
              bytesReceived += value.length;
              const chunkText = decoder.decode(value, { stream: true });
              buffer += chunkText;
              if (chunkText.includes('\n')) {
                const lines = buffer.split('\n');
                buffer = lines.pop() || '';
                for (const line of lines) {
                  await queue(translator.parseLine(line));
                  if (translator.lastCcEvent) lastCcEvent = translator.lastCcEvent;
                  if (translator.upstreamError) break readStream;
                }
              }
            }
            if (aborted || res.destroyed) break;
            if (!translator.upstreamError) {
              buffer += decoder.decode();
              if (buffer.trim()) await queue(translator.parseLine(buffer));
            }
            if (translator.upstreamError) {
              await fail(translator.upstreamError.body.error.message);
            } else if (incompleteUpstreamDetail(translator.sawFinish, translator.stopReason)) {
              const outcome = await retry('upstream-fin-without-finish');
              if (outcome === true) continue attempts;
              if (outcome === 'ended') break;
              if (committed) await writeEvents(translator.finish());
              else await fail(incompleteUpstreamError(incompleteUpstreamDetail(translator.sawFinish, translator.stopReason)).body.error.message);
            } else if (translator.outputTokens === 0 && !translator.hasOutput) {
              await fail('Empty response from upstream (zero output tokens)');
            } else {
              if (!committed) { committed = true; await writeEvents(pending); pending = []; }
              await writeEvents(translator.finish());
            }
            runtimeState.consecutiveTimeouts = 0;
            break;
          } catch (e) {
            if (aborted || res.destroyed) break;
            const timeout = e.message === 'STREAM_IDLE_TIMEOUT';
            if (timeout || isRetryableUpstreamError(e)) {
              const outcome = await retry(timeout ? 'idle-stall' : 'upstream-terminated');
              if (outcome === true) continue attempts;
              if (outcome === 'ended') break;
            }
            if (timeout) {
              runtimeState.consecutiveTimeouts++;
              const message = runtimeState.consecutiveTimeouts >= TIMEOUT_REDUCE_CONTEXT_THRESHOLD
                ? 'Response timeout - try reducing context length (summarize earlier messages)'
                : 'Response timeout - request timed out';
              await fail(message);
            } else {
              log('error', 'Stream error', { message: e.message, path: '/v1/responses' });
              await fail('Upstream stream disconnected');
            }
            break;
          }
        }
      } finally {
        clearInterval(heartbeat);
        idle.dispose();
        try { if (reader) reader.cancel().catch(() => {}); } catch {}
      }

      if (!res.writableEnded) res.end();
    } else {
      // ── 非流式：缓冲完整 NDJSON 后一次性构造 Responses 对象 ──
      // 状态用 let/const 保持在分支内；readResponsesRound 可重入：区域限制重试时重置状态重新读一轮。
      let fullText = '';
      let thinkingText = '';
      let usage = null;
      let finishReason = 'stop';
      let sawFinish = false;
      let upstreamError = null;
      const toolCalls = [];
      const decoder = new TextDecoder();
      let buf = '';

      const processLines = () => {
        const lines = buf.split('\n');
        buf = lines.pop() || '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed || trimmed === '[DONE]' || trimmed.startsWith(':')) continue;
          let event;
          try { event = JSON.parse(trimmed); } catch (e2) { continue; }
          switch (event.type) {
            case 'text-delta': lastCcEvent = event.type; fullText += event.text || ''; break;
            case 'reasoning-delta': lastCcEvent = event.type; thinkingText += event.text || ''; break;
            case 'tool-call': {
              lastCcEvent = event.type;
              toolCalls.push({
                id: event.toolCallId || ('call_' + randomUUID().slice(0, 8)),
                type: 'function',
                function: {
                  name: event.toolName || '',
                  arguments: typeof event.input === 'string' ? event.input : JSON.stringify(event.input || {}),
                },
              });
              break;
            }
            case 'finish-step':
            case 'finish':
              lastCcEvent = event.type;
              sawFinish = true;
              finishReason = mapFinishReason(event.finishReason || 'stop');
              if (event.totalUsage || event.usage) usage = event.totalUsage || event.usage;
              break;
            case 'error':
              lastCcEvent = event.type;
              upstreamError = mapCcEventError(event);
              log('warn', 'CC stream error (non-stream)', {
                message: event.error ? event.error.message : event.message,
                upstreamStatus: upstreamError.reportedStatus,
                upstreamRetryable: event.error?.isRetryable,
                code: upstreamError.code,
                mappedTo: upstreamError.status,
              });
              break;
            // 无内容的事件：与流式翻译器以及另两条非流式路径保持一致。
            // 这条路径原先**没有静默列表**，于是上游每个响应都会发的一串无内容事件
            //（text-start / text-end / start / start-step / reasoning-start / reasoning-end /
            //  provider-metadata / tool-input-* / tool-error）全部掉进 default 打成
            // 'Unknown CC event type'，线上刷屏、把真正的错误淹掉。
            case 'text-start': case 'text-end': case 'start': case 'start-step':
            case 'reasoning-start': case 'reasoning-end':
            case 'provider-metadata': case 'cache-write-tokens': case 'tool-input-start': case 'tool-input-delta': case 'tool-input-end':
            case 'tool-error':
              // Silent - no user-visible content
              break;
            default:
              log('warn', 'Unknown CC event type', { type: event.type });
              break;
          }
        }
      };

      // 读完一轮（状态已在上方声明，processLines 闭包读写它们）。
      // 每次调用前由驱动循环重置状态；本函数只负责把 resp 的 NDJSON 读完。
      const readResponsesRound = async (resp) => {
        reader = resp.body.getReader();
        const idle = createIdleWatchdog(NONSTREAM_IDLE_TIMEOUT_MS);
        try {
          while (true) {
            const result = await Promise.race([reader.read(), idle.arm()]);
            const done = result.done;
            const value = result.value;
            if (done) break;
            bytesReceived += value.length;
            const chunkText = decoder.decode(value, { stream: true });
            buf += chunkText;
            if (chunkText.indexOf('\n') !== -1) processLines();
          }
        } finally {
          idle.dispose();
        }
        processLines();
      };

      // 驱动：读首轮；流内区域限制（且本轮零产出）时重新打同一请求，最多 REGION_RETRY_MAX 次。
      // HTTP 层区域限制已在上方初始响应处消化；这里的错误来自已 200 的流内 error 事件。
      let regionRetriesDone = 0;
      let roundResp = ccResponse;
      for (;;) {
        fullText = ''; thinkingText = ''; usage = null;
        finishReason = 'stop'; sawFinish = false; upstreamError = null; toolCalls.length = 0; buf = '';
        await readResponsesRound(roundResp);
        if (!upstreamError) break;
        const zeroOutput = !fullText && !thinkingText && !toolCalls.length;
        if (upstreamError.retryable && !aborted && zeroOutput && regionRetriesDone < REGION_RETRY_MAX) {
          let retryErr = upstreamError;
          let retryResp = null;
          let lastMapped = null;
          // 重打同一轮；重打后若 HTTP 层仍是可重试的区域限制，继续消耗剩余预算，拿到 200 再读流。
          // 绝不能把已读空的 !ok 响应塞给 readResponsesRound。
          while (regionRetriesDone < REGION_RETRY_MAX && !aborted) {
            regionRetriesDone++;
            upstreamRetryStats.rewinds++;
            log('warn', 'Upstream region_restricted (Responses non-stream) - retrying proxy-side', {
              path: '/v1/responses', code: retryErr?.code, status: retryErr?.status,
              attempt: regionRetriesDone, maxAttempts: REGION_RETRY_MAX + 1, elapsedMs: Date.now() - startTime,
            });
            await sleep(UPSTREAM_RETRY_BASE_MS * regionRetriesDone);
            const nextResp = await forwardToCC(ccBody, apiKey, req.headers, abortController.signal, promptCacheKey);
            if (nextResp.ok) { retryResp = nextResp; break; }
            const et = await nextResp.text().catch(() => '');
            const mp = mapCcError(nextResp.status, et);
            log('error', 'CC API error', { status: nextResp.status, path: '/v1/responses', code: mp.code, body: summarizeUpstreamError(et) });
            lastMapped = mp;
            retryErr = mp;
            if (!mp.retryable) break;
          }
          if (retryResp) {
            roundResp = retryResp;
            continue;
          }
          const mp = lastMapped || retryErr;
          sendResponsesError(res, mp.status, mp.body.error.type, mp.body.error.message, mp.body.retry_after, (mp.code ? { code: mp.code } : null));
          return;
        }
        sendResponsesError(res, upstreamError.status, upstreamError.body.error.type,
          upstreamError.body.error.message, upstreamError.body.retry_after,
          (upstreamError.code ? { code: upstreamError.code } : null));
        return;
      }

      // 上游没有正常走完 finish —— 对齐 CLI 按可重试 502 处理，不谎报成功
      {
        const incomplete = incompleteUpstreamDetail(sawFinish, finishReason);
        if (incomplete) {
          log('warn', 'Upstream stream incomplete', { path: '/v1/responses', reason: incomplete });
          const err = incompleteUpstreamError(incomplete);
          try { if (!abortController.signal.aborted) abortController.abort(); } catch {}
          sendResponsesError(res, err.status, err.body.error.type, err.body.error.message, err.retry_after);
          return;
        }
      }

      if (!fullText && !thinkingText && !toolCalls.length) {
        try { if (!abortController.signal.aborted) abortController.abort(); } catch (e2) {}
        sendResponsesError(res, 429, 'rate_limit_error',
          'Empty response from upstream (zero output tokens)', 10);
        return;
      }

      runtimeState.consecutiveTimeouts = 0;
      echoOpts.finishReason = finishReason;
      sendJSON(res, 200, buildResponsesObject(
        responseId, model, created, fullText, thinkingText, toolCalls, usage, echoOpts));
    }
  } catch (e) {
    if (e.name === 'AbortError' || e.code === 'ABORT_ERR') return;
    log('error', 'Responses handler error', { message: e.message });
    if (!res.headersSent) {
      sendResponsesError(res, 502, 'proxy_error', 'Upstream error: ' + e.message, 10);
    } else if (!res.writableEnded) {
      try { res.write(translator ? translator.errorEvent(e.message) : ''); } catch (e2) {}
      try { res.end(); } catch (e2) {}
    }
  }
}
