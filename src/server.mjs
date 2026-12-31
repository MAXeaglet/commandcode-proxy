/**
 * HTTP 服务器装配、路由分发、存活探针、异常兜底与启动入口（Layer 6）。
 */
import http from 'http';
import {
  CFG,
  MAX_BODY_SIZE,
  STREAM_IDLE_TIMEOUT_MS,
  NONSTREAM_IDLE_TIMEOUT_MS,
  UPSTREAM_RETRY_MAX,
  REGION_RETRY_MAX,
  UPSTREAM_RETRY_BASE_MS,
  MAX_INFLIGHT,
  CLIENT_DRAIN_TIMEOUT_MS,
  KEEPALIVE_TIMEOUT_MS,
  UPSTREAM_PROXY,
  WEB_SEARCH_ROUTE,
  WEB_SEARCH_TIMEOUT_MS,
  getCCVersion,
  log,
  nowUnix,
} from './config.mjs';
import { isRetryableUpstreamError } from './errors.mjs';
import { sendJSON, getApiKey } from './http.mjs';
import { redactProxyUrl, validateUpstreamProxy } from './transport.mjs';
import { startVersionRefresh, startKeyStateEviction } from './session.mjs';
import { MODELS, fetchModels } from './models.mjs';
import { isDisabledModel } from './model-policy.mjs';
import { handleChatCompletions } from './adapters/openai-chat.mjs';
import { handleMessages } from './adapters/anthropic.mjs';
import { handleResponses } from './adapters/openai-responses.mjs';

export async function handleModels(req, res) {
  const apiKey = getApiKey(req.headers);
  const models = (await fetchModels(apiKey)).filter(m => m && (CFG.primaryModelGuard !== true || !isDisabledModel(m.id)));
  const now = nowUnix();
  sendJSON(res, 200, {
    object: 'list',
    data: models.map(m => ({
      id: m.id,
      object: 'model',
      created: now,
      owned_by: 'command-code',
    })),
  });
}

export function handleHealth(req, res) {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('OK');
}

export function createServer() {
  let inflightCount = 0;   // 当前在途请求数（不含 /health）
  return http.createServer(async (req, res) => {
  // CORS
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const host = req.headers.host || 'localhost';
  const url = new URL(req.url, `http://${host}`);

  // 在途上限准入。/health 与 / 例外：探活与编排器不该因业务繁忙而收 503。
  const isLiveness = url.pathname === '/health' || url.pathname === '/';
  if (!isLiveness && MAX_INFLIGHT > 0) {
    if (inflightCount >= MAX_INFLIGHT) {
      log('warn', 'In-flight limit reached, rejecting request', {
        maxInflight: MAX_INFLIGHT, inflight: inflightCount, path: url.pathname,
      });
      sendJSON(res, 503, {
        error: { message: `Too many concurrent requests (limit ${MAX_INFLIGHT}), retry shortly`, type: 'server_busy' },
        retry_after: 5,
      });
      return;
    }
    inflightCount++;
    // 释放时机：响应写完（finish）或连接终止（close）—— 取先到者，且幂等，
    // 保证任何退出路径（成功/出错/客户端断连/超时）都不会泄漏槽位。
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (inflightCount > 0) inflightCount--;
    };
    res.once('finish', release);
    res.once('close', release);
  }

  try {
    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      await handleChatCompletions(req, res);
    } else if (url.pathname === '/v1/messages' && req.method === 'POST') {
      await handleMessages(req, res);
    } else if (url.pathname === '/v1/responses' && req.method === 'POST') {
      await handleResponses(req, res);
    } else if (url.pathname === '/v1/models' && req.method === 'GET') {
      await handleModels(req, res);
    } else if (url.pathname === '/health' || url.pathname === '/') {
      handleHealth(req, res);
    } else {
      sendJSON(res, 404, { error: { message: 'Not found', type: 'not_found' } });
    }
  } catch (e) {
    sendJSON(res, 500, { error: { message: e.message, type: 'internal_error' } });
  }
  });
}

// 全局兜底：abort 触发的异步 rejection 不会让进程崩溃
export function installUnhandledRejectionHandler() {
  process.on('unhandledRejection', (reason) => {
    if (reason?.name === 'AbortError' || reason?.code === 'ABORT_ERR') {
      // 客户端断连触发的 abort — 预期行为，静默处理
      log('info', 'Aborted request cleaned up');
    } else if (isRetryableUpstreamError(reason)) {
      // 上游传输层闪断造成的异步 rejection（如 socket terminated），已被重试机制或上层吸收
      log('info', 'Upstream socket terminated asynchronously (handled)');
    } else {
      log('error', 'Unhandled rejection', { message: reason?.message || String(reason), stack: reason?.stack?.split('\n')[0] });
    }
  });
}

export let server = null;

export function startServer() {
  validateUpstreamProxy();
  startVersionRefresh();
  startKeyStateEviction();
  installUnhandledRejectionHandler();

  const srv = createServer();
  srv.keepAliveTimeout = KEEPALIVE_TIMEOUT_MS;
  srv.headersTimeout = KEEPALIVE_TIMEOUT_MS + 1000;   // Node 要求 headersTimeout > keepAliveTimeout
  server = srv;

  srv.listen(CFG.port, CFG.host, () => {
    log('info', 'CC Proxy started', {
      url: `http://${CFG.host}:${CFG.port}`,
      api: CFG.apiBase,
      models: MODELS.length,
      ccVersion: getCCVersion(),
      session: 'content-derived x-session-id',
      zdr: CFG.zdr ? 'enabled (x-cmd-zdr: 1 on generation/init requests)' : 'off (CMD_ZDR=1 or per-request x-cmd-zdr: 1 to enable)',
      emptySystemPlaceholder: CFG.emptySystemPlaceholder ? 'on (space placeholder for requests without system prompt, issue #17)' : 'off',
      webSearch: CFG.webSearch ? `on (Anthropic web_search_20250305 served via ${WEB_SEARCH_ROUTE}, timeout ${WEB_SEARCH_TIMEOUT_MS}ms)` : 'off (Anthropic server tools stripped; CC_WEB_SEARCH=1 to enable)',
      logFile: CFG.logFile || '(console only)',
      clientDrainTimeout: CLIENT_DRAIN_TIMEOUT_MS > 0 ? `${CLIENT_DRAIN_TIMEOUT_MS}ms` : 'disabled',
      keepAliveTimeout: `${KEEPALIVE_TIMEOUT_MS}ms (反代侧 keepalive_timeout 必须小于它)`,
      idleTimeouts: `stream ${STREAM_IDLE_TIMEOUT_MS}ms / nonstream ${NONSTREAM_IDLE_TIMEOUT_MS}ms`,
      maxInflight: MAX_INFLIGHT > 0 ? `${MAX_INFLIGHT} (global, /health exempt)` : 'unlimited (CC_MAX_INFLIGHT=0)',
      upstreamProxy: redactProxyUrl(UPSTREAM_PROXY),
      upstreamRetry: UPSTREAM_RETRY_MAX > 0
        ? `${UPSTREAM_RETRY_MAX} retries, base ${UPSTREAM_RETRY_BASE_MS}ms (only before first byte)`
        : 'disabled (CC_UPSTREAM_RETRY_MAX=0)',
      regionRetry: REGION_RETRY_MAX > 0
        ? `${REGION_RETRY_MAX} retries for region_restricted 403 (proxy-side, before first byte)`
        : 'disabled (CC_REGION_RETRY_MAX=0)',
      fingerprint: `derived from API key (salt: ${CFG.fingerprintSalt ? 'set' : 'unset'})`,
    });
    if (CLIENT_DRAIN_TIMEOUT_MS > 0) {
      log('info', 'Client drain timeout enabled', { timeoutMs: CLIENT_DRAIN_TIMEOUT_MS });
    }
    // 内存提示：body 上限隐含的最坏内存 = 上限 × 实测放大系数（见 MAX_BODY_SIZE 注释 / issue #20）
    const bodyCapMB = Math.round(MAX_BODY_SIZE / 1048576);
    const worstCaseMB = Math.round(bodyCapMB * 5.5);
    if (worstCaseMB >= 500) {
      log('warn', 'Request body limit implies high per-request worst-case memory', {
        maxBodyMB: bodyCapMB,
        worstCaseRSSPerRequestMB: worstCaseMB,
        hint: 'lower CC_MAX_BODY_MB, set CC_MAX_INFLIGHT, and/or cap in-flight requests at the reverse proxy (see README)',
      });
    }
    if (!CFG.apiKey) {
      log('info', 'No API key in config. API key must be sent in Authorization: Bearer <key> header per request.');
    }
  });
  return srv;
}
