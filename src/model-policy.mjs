/**
 * 可选模型策略守卫（默认关闭）：本地拦截 GPT/OpenAI Codex 请求，并可让非 GPT 辅助请求跟随主模型。
 * 只读取配置文件顶层 model，不修改任何外部文件（Layer 2，无下游适配器依赖）。
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { homedir } from 'os';
import { CFG, log } from './config.mjs';

const DISABLED_MODEL_RE = /(^|[/:_\s-])(gpt|codex-auto-review)([\s._:/-]|$)/i;

export function isDisabledModel(model) {
  return DISABLED_MODEL_RE.test(String(model ?? '').trim());
}

export function disabledModelMessage(model) {
  return `Model "${model}" is disabled by model policy; GPT/OpenAI Codex models are not allowed`;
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
export function applyModelPolicy(requestedModel, path, reportBlocked) {
  if (CFG.primaryModelGuard !== true) return requestedModel;
  const requested = String(requestedModel ?? '').trim();
  if (isDisabledModel(requested)) {
    log('warn', 'Blocked GPT/OpenAI Codex model request', { path, model: requested });
    reportBlocked(disabledModelMessage(requested));
    return null;
  }
  const primary = getPrimaryModel();
  if (primary && isDisabledModel(primary)) {
    log('warn', 'Blocked GPT/OpenAI Codex primary model', { path, model: primary });
    reportBlocked(disabledModelMessage(primary));
    return null;
  }
  if (primary && requested && requested !== primary) {
    log('warn', 'Rewrote auxiliary model to current primary model', {
      path, requestedModel: requested, model: primary,
    });
    return primary;
  }
  return requested || primary;
}
