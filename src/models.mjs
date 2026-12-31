/**
 * 内置模型列表、动态目录刷新（ETag/304）与套餐定价过滤（Layer 2）。
 */
import { CFG, log, sleep } from './config.mjs';
import { upstreamFetch } from './transport.mjs';

// ── 模型列表 ───────────────────────────────────────
export const MODELS = [
  // Anthropic
  { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
  { id: 'claude-opus-4-8', name: 'Claude Opus 4.8' },
  { id: 'claude-opus-4-7', name: 'Claude Opus 4.7' },
  { id: 'claude-haiku-4-5-20251001', name: 'Claude Haiku 4.5' },
  // OpenAI
  { id: 'gpt-5.5', name: 'GPT-5.5' },
  { id: 'gpt-5.4', name: 'GPT-5.4' },
  { id: 'gpt-5.4-mini', name: 'GPT-5.4 Mini' },
  { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' },
  // DeepSeek
  { id: 'deepseek/deepseek-v4-pro', name: 'DeepSeek V4 Pro' },
  { id: 'deepseek/deepseek-v4-flash', name: 'DeepSeek V4 Flash' },
  // Kimi
  { id: 'moonshotai/Kimi-K2.6', name: 'Kimi K2.6' },
  { id: 'moonshotai/Kimi-K2.5', name: 'Kimi K2.5' },
  // GLM
  { id: 'zai-org/GLM-5.1', name: 'GLM 5.1' },
  { id: 'zai-org/GLM-5', name: 'GLM 5' },
  // MiniMax
  { id: 'MiniMaxAI/MiniMax-M3', name: 'MiniMax M3' },
  { id: 'MiniMaxAI/MiniMax-M2.7', name: 'MiniMax M2.7' },
  { id: 'MiniMaxAI/MiniMax-M2.5', name: 'MiniMax M2.5' },
  // Qwen
  { id: 'Qwen/Qwen3.6-Max-Preview', name: 'Qwen 3.6 Max Preview' },
  { id: 'Qwen/Qwen3.6-Plus', name: 'Qwen 3.6 Plus' },
  { id: 'Qwen/Qwen3.7-Max', name: 'Qwen 3.7 Max' },
  // Step
  { id: 'stepfun/Step-3.7-Flash', name: 'Step 3.7 Flash' },
  { id: 'stepfun/Step-3.5-Flash', name: 'Step 3.5 Flash' },
  // Xiaomi
  { id: 'xiaomi/mimo-v2.5-pro', name: 'MiMo V2.5 Pro' },
  { id: 'xiaomi/mimo-v2.5', name: 'MiMo V2.5' },
  // Gemini
  { id: 'google/gemini-3.5-flash', name: 'Gemini 3.5 Flash' },
  { id: 'google/gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash Lite' },
];

const BUILTIN_MODEL_IDS = new Set(MODELS.map(model => model.id));

// ── 动态模型列表 ────────────────────────────────────

export function isPricingRow(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && typeof value.id === 'string'
    && value.availability && typeof value.availability === 'object'
    && !Array.isArray(value.availability);
}

export function findPricingRows(value) {
  if (Array.isArray(value)) {
    for (const child of value) {
      const nested = findPricingRows(child);
      if (nested.length) return nested;
    }
  } else if (value && typeof value === 'object') {
    if (Array.isArray(value.rows)) {
      const rows = value.rows.filter(isPricingRow);
      if (rows.length === value.rows.length && rows.length) return rows;
    }
    for (const child of Object.values(value)) {
      const nested = findPricingRows(child);
      if (nested.length) return nested;
    }
  }
  return [];
}

export function extractPricingRows(rsc) {
  for (const line of rsc.split(/\r?\n/)) {
    const separator = line.indexOf(':');
    if (separator < 0) continue;
    try {
      const rows = findPricingRows(JSON.parse(line.slice(separator + 1)));
      if (rows.length) return rows;
    } catch { /* RSC also contains non-JSON control records. */ }
  }
  return [];
}

export function filterModelsByPlan(models, planId, rows) {
  if (!planId) return models;
  const modelKey = id => String(id).split('/').pop().toLowerCase().replace(/[^a-z0-9]/g, '');
  const keysFor = item => [item.id, item.name].filter(Boolean).map(modelKey);
  const availability = new Map();
  for (const row of rows.filter(isPricingRow)) {
    for (const key of keysFor(row)) availability.set(key, row.availability);
  }
  return models.filter(model =>
    !model.hidden &&
    !keysFor(model).some(key => availability.get(key)?.[planId] === false));
}

// 套餐过滤所需的两份数据（订阅 planId、pricing 表）只缓存成功结果。
// 刷新失败先重试；重试仍失败则降级用最后一次成功的结果（即使已过期），
// 从没成功过才返回 null（调用方据此不过滤，输出全量）。失败本身不缓存，下次请求会再试。
const planFilterCache = new Map();      // apiKey → { data: planId|null, expiresAt }
const planFilterInFlight = new Map();
const pricingRowsState = { cache: null, inFlight: null };
const PLAN_FILTER_ATTEMPTS = 3;
const PLAN_FILTER_RETRY_BASE_MS = 300;

/** 不值得重试的失败（如 401/403、页面结构变了）：重试也只会得到同样结果。 */
export class NonRetryableError extends Error {}

export async function withRetry(load) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await load();
    } catch (e) {
      if (e instanceof NonRetryableError || attempt >= PLAN_FILTER_ATTEMPTS) throw e;
      await sleep(PLAN_FILTER_RETRY_BASE_MS * 2 ** (attempt - 1));
    }
  }
}

/**
 * 读缓存或刷新。entry 由 getEntry/setEntry 存取，并发刷新共用 inFlight。
 * 返回 { data, ok }：ok=false 表示本次刷新失败且没有任何历史成功结果。
 */
export async function cachedRefresh({ what, getEntry, setEntry, getInFlight, setInFlight, load }) {
  const entry = getEntry();
  if (entry && entry.expiresAt > Date.now()) return { data: entry.data, ok: true };
  const pending = getInFlight();
  if (pending) return pending;

  const p = withRetry(load)
    .then(data => {
      setEntry({ data, expiresAt: Date.now() + CFG.modelRefreshIntervalMs });
      return { data, ok: true };
    })
    .catch(e => {
      const stale = getEntry();
      if (stale) {
        log('warn', `${what} refresh failed, using last known result`, { error: e.message });
        return { data: stale.data, ok: true };
      }
      log('warn', `${what} refresh failed, using unfiltered list`, { error: e.message });
      return { data: null, ok: false };
    })
    .finally(() => setInFlight(null));
  setInFlight(p);
  return p;
}

export function httpStatusError(what, response) {
  try { response.body?.cancel?.(); } catch {}
  const msg = `${what} HTTP ${response.status}`;
  // 4xx（除 408/429）是确定性失败，不重试
  const s = response.status;
  return s >= 400 && s < 500 && s !== 408 && s !== 429 ? new NonRetryableError(msg) : new Error(msg);
}

export async function fetchPlanId(apiKey) {
  const subscription = await upstreamFetch(`${CFG.apiBase}/alpha/billing/subscriptions`, {
    headers: { 'x-api-key': apiKey },
    signal: AbortSignal.timeout(10000),
  });
  if (!subscription.ok) throw httpStatusError('subscription', subscription);
  const subscriptionBody = await subscription.json();
  // 成功响应但没有 planId（如无订阅）是有效结果，照常缓存，不当失败处理
  const planId = subscriptionBody?.data?.planId;
  return typeof planId === 'string' && planId ? planId : null;
}

export async function fetchPricingRowsOnce() {
  const pricing = await upstreamFetch('https://commandcode.ai/docs/resources/pricing-limits', {
    headers: { rsc: '1' },
    signal: AbortSignal.timeout(10000),
  });
  if (!pricing.ok) throw httpStatusError('pricing', pricing);
  const rows = extractPricingRows(await pricing.text());
  if (!rows.length) throw new NonRetryableError('pricing model rows not recognized');
  return rows;
}

export function fetchPricingRows() {
  return cachedRefresh({
    what: 'Pricing model rows',
    getEntry: () => pricingRowsState.cache,
    setEntry: entry => { pricingRowsState.cache = entry; },
    getInFlight: () => pricingRowsState.inFlight,
    setInFlight: p => { pricingRowsState.inFlight = p; },
    load: fetchPricingRowsOnce,
  });
}

export function fetchPlanIdCached(apiKey) {
  return cachedRefresh({
    what: 'Plan subscription',
    getEntry: () => planFilterCache.get(apiKey),
    setEntry: entry => planFilterCache.set(apiKey, entry),
    getInFlight: () => planFilterInFlight.get(apiKey),
    setInFlight: p => { if (p) planFilterInFlight.set(apiKey, p); else planFilterInFlight.delete(apiKey); },
    load: () => fetchPlanId(apiKey),
  });
}

export async function applyPlanFilter(models, apiKey) {
  if (!CFG.useProviderModelsWithPlanFilter || !apiKey) return models;
  const plan = await fetchPlanIdCached(apiKey);
  if (!plan.ok || !plan.data) return models;
  const pricing = await fetchPricingRows();
  if (!pricing.ok) return models;
  return filterModelsByPlan(models, plan.data, pricing.data);
}
// 列表和版本始终作为同一个快照更新。刷新失败时保留旧快照和刷新时间。
let modelCatalog = null;

/** 当前内置列表或动态 Provider 目录中是否存在该模型。 */
export async function isKnownModel(model, apiKey) {
  const id = String(model ?? '').trim();
  if (!id) return false;
  if (BUILTIN_MODEL_IDS.has(id)) return true;
  if (!apiKey) return false;
  const models = await fetchModels(apiKey);
  return models.some(item => item?.id === id);
}

export async function fetchModels(apiKey) {
  const cached = modelCatalog;
  if (cached && Date.now() - cached.fetchedAt < CFG.modelRefreshIntervalMs) {
    return applyPlanFilter(cached.models, apiKey);
  }
  if (!apiKey || !CFG.useProviderModels) return applyPlanFilter(MODELS, apiKey);

  // 目录接口使用匿名请求。仅当本地有对应的有效列表时才发送条件头。
  const fetchCatalog = (version) => upstreamFetch(`${CFG.apiBase}/provider/v1/models?view=client`, {
    headers: { accept: 'application/json', ...(version ? { 'if-none-match': `"${version}"` } : {}) },
    signal: AbortSignal.timeout(10000),
  });

  try {
    let response = await fetchCatalog(cached?.version);
    if (response.status === 304) {
      if (cached) {
        // 并发刷新可能已经写入另一版目录，不能让旧响应覆盖新快照。
        if (modelCatalog === cached) cached.fetchedAt = Date.now();
        return applyPlanFilter(modelCatalog.models, apiKey);
      }
      response = await fetchCatalog();
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const data = await response.json();
    const version = data?.catalogVersion;
    // 版本用作带双引号的 ETag，不能含引号、空白或控制字符。
    if (typeof version !== 'string' || !/^[\x21\x23-\x7e]+$/.test(version)) {
      throw new Error('Invalid catalog version');
    }
    if (!Array.isArray(data.data) || !data.data.length ||
        data.data.some(m => typeof m?.id !== 'string' || !m.id.trim())) {
      throw new Error('Empty or invalid model list');
    }
    const models = data.data.map(m => ({ id: m.id, name: m.name || m.id, hidden: m.hidden === true }));
    if (modelCatalog !== cached) return applyPlanFilter(modelCatalog.models, apiKey);
    modelCatalog = { models, version, fetchedAt: Date.now() };
    log('info', 'Fetched models from Provider API', { count: models.length, catalogVersion: version });
    return applyPlanFilter(models, apiKey);
  } catch (e) {
    log('warn', 'Provider models fetch failed', {
      error: e.message, fallback: modelCatalog ? 'cached' : 'hardcoded',
    });
    return applyPlanFilter(modelCatalog?.models ?? MODELS, apiKey);
  }
}
