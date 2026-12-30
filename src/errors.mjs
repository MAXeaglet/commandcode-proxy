/**
 * 错误映射、重试判定、finishReason 与 usage 归一化（Layer 1）。
 */
import { log } from './config.mjs';

// 区分「传输层闪断」（可安全重试）与「语义错误」（不可重试）。
// STREAM_IDLE_TIMEOUT 是刻意发给下游的「请减少上下文」信号，绝不重试。
export function isRetryableUpstreamError(e) {
  if (!e) return false;
  const blob = [e.message, e.code, e.cause?.message, e.cause?.code].filter(Boolean).join(' | ');
  if (/STREAM_IDLE_TIMEOUT/.test(blob)) return false;
  return /terminated|ECONNRESET|ECONNREFUSED|EPIPE|ETIMEDOUT|UND_ERR_SOCKET|socket hang up|other side closed|fetch failed/i.test(blob);
}

// normalize CC usage stats:
// - outputTokens=0 → zero everything (anti false billing)
export function normalizeUsage(u) {
  if (!u) return;
  const ot = Number(u.outputTokens);
  if (!ot) {  // 0, null, undefined, NaN → zero input + cached (anti false billing)
    u.inputTokens = 0;
    u.cachedInputTokens = 0;
  }
  // 缺少可信的正输入总数时，缓存分项无法核实；保守显示为零，不用事件反推总数。
  if (typeof u.inputTokens !== 'number' || !Number.isFinite(u.inputTokens) || u.inputTokens <= 0) {
    u.inputTokens = 0;
    u.cachedInputTokens = 0;
    if (u.inputTokenDetails) {
      u.inputTokenDetails = { ...u.inputTokenDetails, cacheReadTokens: 0, cacheWriteTokens: 0, noCacheTokens: 0 };
    }
  }
}

// CC 的 inputTokens 是「总数」（含缓存命中部分），而 Anthropic 的 input_tokens 只计
// 非缓存部分 —— 官方 SDK 注释：Total input tokens in a request is the summation of
// `input_tokens`, `cache_creation_input_tokens`, and `cache_read_input_tokens`。
// 直接把 CC 的 inputTokens 当 input_tokens 转发，会让下游把两者当成互不重叠的两部分，
// 相加后约为真实输入的两倍（issue #25）。
//
// CC 实际已经算好：inputTokenDetails.noCacheTokens（实测 noCacheTokens + cacheReadTokens
// === inputTokens）。优先采用该字段；缺失时回退到减法，保证老版本上游也能得到正确值。
export function anthropicInputTokens(usage, noCacheOverride) {
  const u = usage || {};
  if (typeof noCacheOverride === 'number' && noCacheOverride >= 0) return noCacheOverride;
  const noCache = u.inputTokenDetails && u.inputTokenDetails.noCacheTokens;
  if (typeof noCache === 'number' && noCache >= 0) return noCache;
  const cacheRead = u.cachedInputTokens || (u.inputTokenDetails && u.inputTokenDetails.cacheReadTokens) || 0;
  const cacheWrite = (u.inputTokenDetails && u.inputTokenDetails.cacheWriteTokens) || 0;
  return Math.max(0, (u.inputTokens || 0) - cacheRead - cacheWrite);
}

// 上游 finishReason → 本代理内部规范化取值。
// 对齐 CLI 的 normalizeStopReason2 / isNetworkFailureFinish（command-code@1.54.0）：
//   tool_use | tool-calls | tool_calls                    → tool_calls
//   length | max_tokens | max_output_tokens
//          | model_context_window_exceeded                → length
//   error | /^(network|connection|upstream)[-_\s]?error$/i → upstream_error
//   pause_turn                                            → pause_turn（原样保留）
// 关键点：'length' 家族**不止 'length' 一个值**。max_output_tokens 与
// model_context_window_exceeded 都是「输出被截断」，折成 stop/end_turn 等于
// 把半截回答谎报成完整回答。未知值一律原样返回，宁可让它露出来也不要静默折成 stop。
// 这里只是**内部**词汇表：露出来的值到出口会由 toOpenAIFinishReason 处理（连接失败族
// 保原值走可重试 502，其余折成 stop），不会以非法 finish_reason 透给客户端。
//
// 例外：裸 'error' 必须并进 upstream_error。Command Code 在 provider 返回空响应时
// 发 `finish` + `finishReason:"error"`；它不是可透出的业务值，原样返回会变成非法的
// OpenAI finish_reason（严格客户端整条流反序列化失败），也会丢掉可重试语义。
export function readCacheWriteTokensEvent(event) {
  const n = event?.cacheWriteTokens;
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null;
}

// 仅在 usage 未给出有效 cacheWriteTokens 时补入事件值（原地补写以保持引用同步）。
export function applyCapturedCacheWriteTokens(usage, captured) {
  if (!usage || captured === null || captured === undefined) return usage;
  const details = usage.inputTokenDetails && typeof usage.inputTokenDetails === 'object'
    ? usage.inputTokenDetails
    : {};
  if (typeof details.cacheWriteTokens === 'number' && details.cacheWriteTokens > 0) return usage;
  usage.inputTokenDetails = { ...details, cacheWriteTokens: captured };
  return usage;
}

export function mapFinishReason(reason) {
  const r = String(reason ?? '').trim().toLowerCase();
  if (!r) return 'stop';
  if (r === 'tool-calls' || r === 'tool_calls' || r === 'tool_use') return 'tool_calls';
  if (r === 'length' || r === 'max_tokens'
      || r === 'max_output_tokens' || r === 'model_context_window_exceeded') return 'length';
  // CLI 将 provider 的 refusal / content_filter / content-filter 统一为 refusal；
  // 各协议出口再分别映射：OpenAI Chat → content_filter，Anthropic → refusal，Responses → incomplete/content_filter。
  if (r === 'refusal' || r === 'content_filter' || r === 'content-filter') return 'refusal';
  if (r === 'error' || /^(?:network|connection|upstream)[-_\s]?error$/.test(r)) return 'upstream_error';
  return r;
}

// 上游「没有正常走完」的两种情形，CLI 都当成可重试的 502：
//   · 流里根本没有 finish 事件 —— "Stream ended unexpectedly before completion
//     (no finish event) — response was truncated"
//   · provider 报 network/connection/upstream-error —— isNetworkFailureFinish
// 返回 null 表示这次流是正常结束的。
//
// sawFinish 的口径是「上游给过任何完成信号」：终态 finish，以及本代理一直在处理的
// finish-step。（'finish-step' 在 CLI 的事件集里不存在 —— 见 proxy.mjs 各处注释 ——
// 但既然代理认它，就不能让它变成「没完成」，否则会把原本正常的响应误判成 502。
// 真正要拦的是「一个完成信号都没有就断了」。）
export function incompleteUpstreamDetail(sawFinish, finishReason) {
  if (!sawFinish) return 'no finish event';
  if (finishReason === 'upstream_error') return 'provider reported an upstream connection failure';
  return null;
}

export function incompleteUpstreamError(detail) {
  return {
    status: 502,
    // retry_after 同时放在 body 里与顶层：sendJSON 只发 body，
    // 而 sendAnthropicError / sendResponsesError 需要单独的形参。
    body: {
      error: {
        message: `Upstream stream ended without a completion finish (${detail}) — response was truncated`,
        type: 'upstream_error',
      },
      retry_after: 10,
    },
    retry_after: 10,
  };
}

// OpenAI 的 finish_reason 只有 stop | length | tool_calls | content_filter | function_call。
// pause_turn 没有对应值：折成 'stop' 是谎报完成（正是要修的问题），
// 折成 'length' 至少如实表达了「输出不完整」，下游的截断处理会做对的事。
export const OPENAI_FINISH_REASONS = new Set(['stop', 'length', 'tool_calls', 'content_filter', 'function_call']);

// 内部规范化取值 → 可透出的 OpenAI finish_reason。必须**全函数**：任何非标准值
// 原样写进 SSE / JSON body，严格客户端（GrokZen 的 FinishReason 是无兜底的枚举）
// 会把整条流判成反序列化失败，丢的是已经流出去的回答。
//
// 三种未知值，两种待遇：
//   · upstream_error —— 上游连接失败族，保留原值：流尾 incompleteDetail() /
//     incompleteUpstreamDetail() 按可重试 502 上报（语义不动）。
//   · 其余不认识的值（实测 'other'）—— 上游**确实发过** finish，只是原因不在标准
//     词汇表里：AI SDK 把不认识的 finish_reason 归成 other，而「一个完成信号都没
//     收到」在同一实现里归成 error，两者不是一回事。本代理另外两条协议面本来也
//     就是这么判的（/v1/messages 的 mapAnthropicStopReason 默认 end_turn、
//     /v1/responses 在 3152 行只拦 no finish / upstream_error，其余走
//     response.completed），这里对齐成 stop；以前 chat 路径把它折成可重试 502 并
//     写 response was truncated，既把「完成了但原因不认识」说成「没完成」，又白丢
//     一轮回答（provider 若稳定返回 other 会重试到上限后整轮失败）。
export function toOpenAIFinishReason(finishReason) {
  if (finishReason === 'pause_turn') return 'length';
  if (finishReason === 'refusal') return 'content_filter';
  if (finishReason === 'upstream_error') return finishReason;
  if (OPENAI_FINISH_REASONS.has(finishReason)) return finishReason;
  log('warn', 'Unrecognized upstream finish reason', { reason: String(finishReason), mappedTo: 'stop' });
  return 'stop';
}

// ── 错误映射 ───────────────────────────────────────
export const CC_STATUS_MAP = {
  400: { status: 400, type: 'invalid_request_error' },
  401: { status: 401, type: 'authentication_error' },
  402: { status: 429, type: 'rate_limit_error' },       // payment required → rate limit
  // 403 是「已鉴权但无权/不允许」，不是「未鉴权」：原样保留 403。
  // 历史上映成 401 会让下游 SDK/网关误判为 key 失效（换 key、停号、告警误报），
  // 也会掩盖 upgrade_required（issue #76）、Meta 区域限制这类真实根因。
  403: { status: 403, type: 'permission_error' },
  404: { status: 404, type: 'not_found' },
  422: { status: 400, type: 'invalid_request_error' },
  429: { status: 429, type: 'rate_limit_error' },
  500: { status: 502, type: 'upstream_error' },
  502: { status: 502, type: 'upstream_error' },
  503: { status: 503, type: 'temporarily_unavailable' },
};

// Meta 模型（muse 系列）的区域可用性限制：新加坡机房 IP 偶发命中。
// 上游给的是 403 + 一段固定文案，没有机器可读 code；靠文案识别，
// 打上 code='region_restricted' 透传给下游，并标记为「可重试」：
// 它是机房出口 IP 路由抽风，不是配额/权限问题，换一条连接重试常常就通。
// 通用 403（订阅/权限不足）不打这个标记，也不可重试——重试只会重复撞墙。
export const REGION_RESTRICTED_RE = /not available in your region|Geographic Use Policy|ai\.developer\.meta\.com\/legal\/geographic-use-policy/i;
export function isRegionRestrictedMessage(message) {
  return typeof message === 'string' && REGION_RESTRICTED_RE.test(message);
}

// 构造 403 系列的映射结果：upgrade_required / region_restricted各有专属 code，
// 其余普通 403 保留 403 + permission_error（不再映成 401）。
export function forbiddenCcError({ message, code, minVersion, docs, reportedStatus }) {
  let type = 'permission_error';
  let finalCode = code || null;
  let retryable = false;
  if (code === 'upgrade_required') {
    type = 'upgrade_required';
  } else if (isRegionRestrictedMessage(message)) {
    type = 'region_restricted';
    finalCode = 'region_restricted';
    retryable = true;
  }
  const extra = {};
  if (finalCode) extra.code = finalCode;
  if (type === 'upgrade_required' && minVersion) extra.minVersion = minVersion;
  if (type === 'upgrade_required' && docs) extra.docs = docs;
  return {
    status: 403,
    code: finalCode,
    minVersion,
    docs,
    reportedStatus,
    retryable,
    body: { error: { message, type, ...extra } },
  };
}

export function mapCcError(ccStatus, ccBody) {
  let mapped = CC_STATUS_MAP[ccStatus] || { status: 502, type: 'upstream_error' };
  let message = `CC API error (${ccStatus})`;
  let code = null;
  let minVersion = null;
  let docs = null;

  if (ccBody) {
    try {
      const parsed = JSON.parse(ccBody);
      message = parsed.error?.message || parsed.message || message;
      // 上游错误体：{"success":false,"error":{"code":"BAD_REQUEST"|"USAGE_EXCEEDED"|"upgrade_required",...}}
      // code 是上游的机器可读错误分类（BAD_REQUEST / USAGE_EXCEEDED / upgrade_required 等），透出来便于下游 SDK 与运维判定
      code = parsed.error?.code || parsed.code || null;
      minVersion = parsed.error?.minVersion || parsed.minVersion || null;
      docs = parsed.error?.docs || parsed.docs || null;
    } catch {
      message = ccBody.slice(0, 200) || message;
    }
  }

  // 上游 403 （鉴权通过但被拒）：upgrade_required 表示 CLI 版本过低（issue #76）；
  // Meta 区域限制表示机房出口 IP 命中地理策略。两者都不应被误映成 401。
  if (ccStatus === 403) {
    return forbiddenCcError({ message, code, minVersion, docs, reportedStatus: ccStatus });
  }

  // CC 429 响应可能带 retry-after
  if (ccStatus === 429) {
    return {
      status: 429,
      code,
      body: {
        error: { message, type: 'rate_limit_error', ...(code ? { code } : {}) },
        retry_after: 30,
      },
    };
  }

  return { status: mapped.status, code, body: { error: { message, type: mapped.type, ...(code ? { code } : {}) } } };
}

export function mapCcEventError(event) {
  const message = event.error?.message || event.message || 'Unknown CC error';
  const code = event.error?.code || event.code || null;
  const minVersion = event.error?.minVersion || event.minVersion || null;
  const docs = event.error?.docs || event.docs || null;
  // 上游 error 事件除了 message 还可能自带 statusCode / isRetryable ——
  // CLI 的 readStreamErrorEvent 读的正是这两个字段，取值链是
  //   parseEmbeddedErrorJSON(message)?.status ?? error.statusCode ?? null
  // 原实现只看 message 里的 "<NNN>" 前缀，statusCode 一律被丢掉，
  // 于是 429 / 503 这类「该退避重试」的信号在代理这一层被抹平成 502「服务端错误」：
  // 客户端不再按限流退避，监控也会把它错误归类成后端故障。
  const statusMatch = message.match(/^<(\d{3})>/);
  const reportedStatus = statusMatch
    ? Number(statusMatch[1])
    : (Number.isInteger(event.error?.statusCode) ? event.error.statusCode : null);
  const ccStatus = reportedStatus ?? 502;
  const mapped = CC_STATUS_MAP[ccStatus] || { status: 502, type: 'upstream_error' };

  if (ccStatus === 403) {
    return forbiddenCcError({ message, code, minVersion, docs, reportedStatus });
  }

  // 与 mapCcError 保持一致：终态为 429 时带上 retry_after，
  // 否则客户端 SDK 拿不到退避提示（402 也映射成 429，一视同仁）
  if (mapped.status === 429) {
    return {
      status: 429,
      code,
      reportedStatus,
      body: { error: { message, type: 'rate_limit_error', ...(code ? { code } : {}) }, retry_after: 30 },
    };
  }

  return { status: mapped.status, code, reportedStatus,
    body: { error: { message, type: mapped.type, ...(code ? { code } : {}) } } };
}
