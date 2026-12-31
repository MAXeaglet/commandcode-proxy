/**
 * 可选模型策略守卫（默认关闭）：本地拦截 GPT/OpenAI Codex；目录内非 GPT 模型保持可选，未知辅助模型跟随主模型。
 * 只读取配置文件顶层 model，不修改任何外部文件（Layer 2，无下游适配器依赖）。
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { homedir } from 'os';
import { CFG, log } from './config.mjs';
import { isKnownModel } from './models.mjs';

const DISABLED_MODEL_RE = /(^|[/:_\s-])(gpt|codex-auto-review)([\s._:/-]|$)/i;
// CC Switch 代理会把自己的路由前缀写进 Codex 顶层 model（如 ccs-commandcode/...）；
// 发给上游前它只保留后面的真实模型 ID。这里按同一规则归一化后比较和回落。
const CC_SWITCH_ROUTE_PREFIX_RE = /^ccs-[a-z0-9_-]+\/(.+)$/i;

export function isDisabledModel(model) {
  return DISABLED_MODEL_RE.test(String(model ?? '').trim());
}

export function disabledModelMessage(model) {
  return `Model "${model}" is disabled by model policy; GPT/OpenAI Codex models are not allowed`;
}

export function normalizeRoutedModel(model) {
  return String(model ?? '').trim().replace(CC_SWITCH_ROUTE_PREFIX_RE, '$1');
}

export function expandHomePath(path) {
  const p = String(path ?? '').trim();
  if (!p) return '';
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return resolve(homedir(), p.slice(2));
  return resolve(p);
}

// 只读取 TOML 顶层 model，不碰 [model_providers.*] 等表内的同名键。
export function readPrimaryModelFromToml(path) {
  try {
    const text = readFileSync(path, 'utf8');
    let inTopLevel = true;
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      if (trimmed.startsWith('[')) { inTopLevel = false; continue; }
      if (!inTopLevel) continue;
      const m = trimmed.match(/^model\s*=\s*(["'])(.*?)\1(?:\s*#.*)?$/);
      if (m) return m[2].trim();
    }
  } catch {}
  return '';
}

export function getPrimaryModel() {
  if (CFG.primaryModelGuard !== true) return '';
  return readPrimaryModelFromToml(expandHomePath(CFG.primaryModelConfig));
}

/**
 * 返回生效模型；若请求被策略拒绝，调用 reportBlocked(message) 写入协议原生错误并返回 null。
 */
export async function applyModelPolicy(requestedModel, path, reportBlocked, apiKey = '') {
  if (CFG.primaryModelGuard !== true) return requestedModel;
  const requested = normalizeRoutedModel(requestedModel);
  if (isDisabledModel(requested)) {
    log('warn', 'Blocked GPT/OpenAI Codex model request', { path, model: requested });
    reportBlocked(disabledModelMessage(requested));
    return null;
  }
  const primary = normalizeRoutedModel(getPrimaryModel());
  // An explicit catalog selection is independent of other Codex sessions.
  if (requested && requested !== primary && await isKnownModel(requested, apiKey)) return requested;
  if (primary && isDisabledModel(primary)) {
    log('warn', 'Blocked GPT/OpenAI Codex primary model', { path, model: primary });
    reportBlocked(disabledModelMessage(primary));
    return null;
  }
  if (!requested || requested === primary) return requested || primary;
  if (!primary) return requested;
  log('warn', 'Rewrote auxiliary model to current primary model', {
    path, requestedModel: requested, model: primary,
  });
  return primary;
}
