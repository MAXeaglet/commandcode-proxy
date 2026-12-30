/**
 * Command Code → OpenAI 兼容代理（入口与模块门面）
 * 基于真实 CLI 流量抓包数据构建
 *
 * 直接运行：node proxy.mjs
 * 作为模块导入：re-export src/ 下的全部核心接口，导入时不触发监听或定时器。
 */
import { realpathSync } from 'fs';
import { resolve } from 'path';
import { fileURLToPath } from 'url';
import { startServer } from './src/server.mjs';

export * from './src/config.mjs';
export * from './src/model-policy.mjs';
export * from './src/errors.mjs';
export * from './src/http.mjs';
export * from './src/transport.mjs';
export * from './src/session.mjs';
export * from './src/models.mjs';
export * from './src/web-search.mjs';
export * from './src/wire.mjs';
export * from './src/adapters/openai-chat.mjs';
export * from './src/adapters/anthropic-codec.mjs';
export * from './src/adapters/anthropic.mjs';
export * from './src/adapters/openai-responses-codec.mjs';
export * from './src/adapters/openai-responses.mjs';
export * from './src/server.mjs';

function safeRealpath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const isMain = Boolean(process.argv[1])
  && safeRealpath(resolve(process.argv[1])) === safeRealpath(fileURLToPath(import.meta.url));
if (isMain) {
  startServer();
}
