/**
 * CC 自带 /v1/web-search 执行、广告与域名过滤及历史回放解码（Layer 3）。
 */
import {
  CFG,
  DEVICE_PROFILE,
  WEB_SEARCH_ROUTE,
  WEB_SEARCH_TIMEOUT_MS,
  getCCVersion,
  log,
  slugifyProjectPath,
  generateTraceparent,
} from './config.mjs';
import { upstreamFetch } from './transport.mjs';
import { getSessionId } from './session.mjs';

export const WEB_SEARCH_AD_RE = /duckduckgo\.com\/y\.js|[?&]ad_type=|[?&]ad_provider=/i;

export function hostnameOf(url) {
  try { return new URL(url).hostname.toLowerCase(); } catch { return ''; }
}
export function domainMatches(hostname, domain) {
  const d = String(domain || '').toLowerCase().replace(/^\*\./, '');
  return !!d && (hostname === d || hostname.endsWith('.' + d));
}

// 返回 { blocks, textForModel } 或 { errorCode }。errorCode 对齐 Anthropic 的
// web_search_tool_result_error：too_many_requests / invalid_input / max_uses_exceeded / unavailable。
export async function executeWebSearch(query, apiKey, incomingHeaders = {}, signal, opts = {}) {
  if (typeof query !== 'string' || !query.trim()) return { errorCode: 'invalid_input' };
  const want = Math.max(1, Math.min(10, Number.isInteger(opts.numResults) ? opts.numResults : 5));

  // 头与 forwardToCC 完全一致（CLI 对 generate / web-search 用同一套 buildCommandAuthHeaders）
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'cli',
    'x-command-code-version': getCCVersion(),
    'x-cli-environment': 'production',
    'x-cli-surface': 'cli',
    'x-project-slug': slugifyProjectPath(DEVICE_PROFILE.projectDir),
    'x-taste-learning': 'false',
    'x-session-id': getSessionId(incomingHeaders, apiKey),
    'Authorization': `Bearer ${apiKey}`,
    'traceparent': generateTraceparent(),
  };
  if (CFG.zdr || incomingHeaders['x-cmd-zdr'] === '1') headers['x-cmd-zdr'] = '1';

  const timeout = AbortSignal.timeout(WEB_SEARCH_TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  let data;
  try {
    // 经 upstreamFetch：配置了 CC_UPSTREAM_PROXY 时与 generate 一样走代理（issue #18）
    const r = await upstreamFetch(`${CFG.apiBase}${WEB_SEARCH_ROUTE}`, {
      method: 'POST',
      headers,
      signal: combined,
      // 多要几条抵消被剥掉的广告
      body: JSON.stringify({ query: query.trim(), numResults: Math.min(10, want + 3) }),
    });
    if (!r.ok) {
      log('warn', 'Web search upstream error', { status: r.status });
      return { errorCode: r.status === 429 ? 'too_many_requests' : 'unavailable' };
    }
    data = await r.json();
  } catch (e) {
    if (signal?.aborted) throw e; // 客户端断连，交给上层收尾
    log('warn', 'Web search failed', { message: e.message, timedOut: timeout.aborted });
    return { errorCode: 'unavailable' };
  }
  if (!Array.isArray(data?.results)) return { errorCode: 'unavailable' };

  const results = data.results
    .filter(x => x && typeof x.url === 'string' && x.url && !WEB_SEARCH_AD_RE.test(x.url))
    .filter(x => {
      const h = hostnameOf(x.url);
      if (opts.allowedDomains?.length && !opts.allowedDomains.some(d => domainMatches(h, d))) return false;
      if (opts.blockedDomains?.length && opts.blockedDomains.some(d => domainMatches(h, d))) return false;
      return true;
    })
    .slice(0, want);

  // encrypted_content 是 Anthropic 加密的正文，客户端只透传；这里放自编码的摘要，
  // 只有本 proxy 回放历史时读（decodeWebSearchResultBlocks）。
  const blocks = results.map(x => ({
    type: 'web_search_result',
    url: x.url,
    title: x.title || '',
    encrypted_content: Buffer.from(JSON.stringify({ s: x.snippet || '' }), 'utf8').toString('base64'),
    page_age: null,
  }));
  const textForModel = `Search results for: ${query.trim()}\n\n` + (results.length
    ? results.map((x, i) => `${i + 1}. **${x.title || x.url}**\n   ${x.url}\n   ${x.snippet || ''}`).join('\n\n')
    : '(no results)');
  return { blocks, textForModel };
}

// 历史回放：把客户端原样带回的 web_search_tool_result.content 还原成模型可读文本
export function decodeWebSearchResultBlocks(content) {
  if (!Array.isArray(content)) {
    return `Search failed: ${content?.error_code || 'unavailable'}`;
  }
  if (content.length === 0) return '(no results)';
  return content.map((x, i) => {
    let snippet = '';
    try { snippet = JSON.parse(Buffer.from(String(x.encrypted_content || ''), 'base64').toString('utf8')).s || ''; } catch {}
    return `${i + 1}. **${x.title || x.url || ''}**\n   ${x.url || ''}\n   ${snippet}`;
  }).join('\n\n');
}
