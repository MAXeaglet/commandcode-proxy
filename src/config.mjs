/**
 * 配置加载、环境常量、共享运行时状态与纯工具函数（Layer 0，无内部模块依赖）。
 */
import crypto from 'crypto';
import { readFileSync, existsSync, appendFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

export function loadConfig() {
  const defaults = {
    port: 3000,
    host: '0.0.0.0',
    apiBase: 'https://api.commandcode.ai',
    projectSlug: 'cc-proxy',
    logFile: '',
    logLevel: 'info',
    useProviderModels: true,
    useProviderModelsWithPlanFilter: false,
    modelRefreshIntervalMs: 5 * 60 * 1000,  // 5 minutes
    zdr: false,
    cliMode: 'agent', // 信封 mode。服务端枚举（真机 400 报出来的）：agent|learning|custom-agent|custom-agent-create|title-gen|tool-desc|compact|vision
    cliSessionMode: 'interactive', // lifecycle metadata 的 mode —— 注意这是另一个枚举：interactive | non-interactive
    primaryModelGuard: false,      // 可选模型守卫：拦截 GPT/OpenAI Codex，并让非 GPT 辅助请求跟随主模型
    primaryModelConfig: '~/.codex/config.toml', // 主模型来源（仅读取顶层 model）
    fingerprintSalt: '',
    deviceProjectDir: '', // 伪造的项目目录（留空则用内置的 C:\Users\dev\projects\app） // 改这个值 = 让所有账号换一台设备（见设备指纹注释）
    emptySystemPlaceholder: true, // 无 system prompt 时发空格占位，阻止 CC 上游注入 ~7.5K token 默认提示词（issue #17）
    upstreamProxy: '',            // 上游 HTTP 代理，如 http://127.0.0.1:7890（issue #18）
    webSearch: false, // Claude Code 的 web_search_20250305 服务端工具：默认剥掉；true 时由本 proxy 调 CC 的 /v1/web-search 代为执行（CC_WEB_SEARCH=1）
  };

  const configPath = resolve(REPO_ROOT, 'config.json');
  if (existsSync(configPath)) {
    try {
      const user = JSON.parse(readFileSync(configPath, 'utf-8'));
      Object.assign(defaults, user);
    } catch (e) {
      console.error('[config] Failed to parse config.json:', e.message);
    }
  }

  // 环境变量覆写
  if (process.env.PORT) defaults.port = parseInt(process.env.PORT);
  if (process.env.HOST) defaults.host = process.env.HOST;
  if (process.env.CC_API_BASE) defaults.apiBase = process.env.CC_API_BASE;
  if (process.env.PROJECT_SLUG) defaults.projectSlug = process.env.PROJECT_SLUG;
  if (process.env.LOG_FILE) defaults.logFile = process.env.LOG_FILE;
  if (process.env.CC_USE_PROVIDER_MODELS) defaults.useProviderModels = process.env.CC_USE_PROVIDER_MODELS !== 'false';
  if (process.env.CMD_ZDR !== undefined) defaults.zdr = process.env.CMD_ZDR === '1';
  if (process.env.CC_FINGERPRINT_SALT !== undefined) defaults.fingerprintSalt = process.env.CC_FINGERPRINT_SALT;
  if (process.env.CC_DEVICE_PROJECT_DIR) defaults.deviceProjectDir = process.env.CC_DEVICE_PROJECT_DIR;
  if (process.env.CC_CLI_MODE) defaults.cliMode = process.env.CC_CLI_MODE;
  if (process.env.CC_CLI_SESSION_MODE) defaults.cliSessionMode = process.env.CC_CLI_SESSION_MODE;
  if (process.env.CC_EMPTY_SYSTEM_PLACEHOLDER) defaults.emptySystemPlaceholder = process.env.CC_EMPTY_SYSTEM_PLACEHOLDER !== 'false';
  if (process.env.CC_UPSTREAM_PROXY) defaults.upstreamProxy = process.env.CC_UPSTREAM_PROXY;
  if (process.env.CC_PRIMARY_MODEL_GUARD !== undefined) defaults.primaryModelGuard = process.env.CC_PRIMARY_MODEL_GUARD !== 'false';
  if (process.env.CC_PRIMARY_MODEL_CONFIG !== undefined) defaults.primaryModelConfig = process.env.CC_PRIMARY_MODEL_CONFIG;
  if (process.env.CC_WEB_SEARCH !== undefined) defaults.webSearch = process.env.CC_WEB_SEARCH === '1';

  return defaults;
}

export const CFG = loadConfig();

// 设备档案：指纹 / config.environment / config.workingDir / x-project-slug / lifecycle.os 共用同一份，
// 避免出现「指纹说 win32、环境说 linux」这类自相矛盾，也避免把宿主机真实信息（平台、Node 版本、cwd）交给上游。
export const DEVICE_PROFILE = {
  platform: 'win32',
  arch: 'x64',
  osRelease: '10.0.22631',
  isContainer: false,
  // 伪造的项目目录：与 x-project-slug 同源（真机里 slug = slugify(workingDir)）
  projectDir: CFG.deviceProjectDir || 'C:\\Users\\dev\\projects\\app',
};

// ── CC CLI 版本：启动拉取 + 每 24 小时刷新 ─────────────
// x-command-code-version 与 lifecycle.cliVersion 跟随 npm 上 command-code 的最新版：
// 启动立即拉一次，之后按 CC_VERSION_REFRESH_MS（默认 24h）刷新。拉取失败或返回
// 非法版本时保留当前值，不阻塞启动与请求。CC_VERSION 可固定版本并关闭自动拉取。
// 协议形状以本仓库已对齐的 command-code@1.96.2 为基线（1.95.0 起端点改用 /v1/ 前缀）；
// 自动更新只改版本号，若新版本带来协议变化，需要按新包复核实现。
export const CC_FALLBACK_VERSION = '1.96.2';
export const CC_VERSION_REFRESH_MS = (() => {
  const ms = Number.parseInt(process.env.CC_VERSION_REFRESH_MS ?? '', 10);
  return Number.isFinite(ms) && ms >= 0 ? ms : 24 * 60 * 60 * 1000; // 0 = 关闭启动拉取与定时刷新
})();
export const CC_VERSION_URLS = (() => {
  const custom = (process.env.CC_VERSION_URL || '').trim();
  return custom ? [custom] : [
    'https://registry.npmjs.org/command-code/latest',
    'https://registry.npmmirror.com/command-code/latest',
  ];
})();
export const CC_VERSION_PIN = (process.env.CC_VERSION || '').trim() || null;
export const CC_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

// 请求体大小上限：默认 100MB，可用环境变量 CC_MAX_BODY_MB 覆盖（正整数，单位 MB）。
// 默认值保持 100MB（573e260 为修 issue #7 设定）——不要下调，理由是有实际证据的：
//   #7 的真实触发场景是多模态长会话，21 张 Base64 图片累积到约 10.11 MiB 的合法请求，
//   下调到 4~8MB 会把这类请求整体挡在门外。#7 的「Connection error」症状由
//   「超限返回 413 + 排空连接」这条路径解决，与阈值取值无关；但阈值决定了功能边界，
//   所以默认值必须容纳真实的多模态上下文。
// ⚠️ 内存特性（issue #20 实测）：请求体在转发到上游前会同时存在多份副本 ——
//    chunks[] / Buffer.concat / utf8 字符串 / JSON.parse 对象树 / buildCcRequest 重建对象树 / JSON.stringify 序列化体。
//    实测峰值 ≈ body 大小 × 5.1~7.4（7MB→+52MB，20MB→+116MB；而 413 拒绝路径只要 ×1.05）。
//    故 100MB 上限意味着「单个请求」最坏可吃 ~550MB，且该上限是每请求的、不是全局的。
//    正因为阈值必须留足，#20 的第二半必须补齐：并发侧要有约束。
//    进程内可用 CC_MAX_INFLIGHT，边缘侧用反向代理 limit_conn
//    （见 README「内存与部署」）。
export const MAX_BODY_SIZE = (() => {
  const mb = Number.parseInt(process.env.CC_MAX_BODY_MB ?? '', 10);
  return Number.isFinite(mb) && mb > 0 ? mb * 1024 * 1024 : 100 * 1024 * 1024;
})();
// 上游读空闲超时（issue #19）：只计「reader.read() 的等待」，每收到一个 chunk 重置，
// 不是整个请求的总时长。默认值保持不变（30s / 90s），可用环境变量覆盖 ——
// 官方 CLI 对上游没有任何 idle timeout（反编译 command-code@1.50.0 已验证，
// createApiClient 调用点均未传 timeout），合法的长思考停顿可达数百秒，
// 遇到推理模型被 30s 误杀 / 触发 429 重试放大时，调大这两个值即可。
export const STREAM_IDLE_TIMEOUT_MS = (() => {
  const ms = Number.parseInt(process.env.CC_STREAM_IDLE_MS ?? '', 10);
  return Number.isFinite(ms) && ms > 0 ? ms : 30000;   // 默认 30s — 流式无新数据中断
})();
export const NONSTREAM_IDLE_TIMEOUT_MS = (() => {
  const ms = Number.parseInt(process.env.CC_NONSTREAM_IDLE_MS ?? '', 10);
  return Number.isFinite(ms) && ms > 0 ? ms : 90000;   // 默认 90s — 非流式超时更宽容
})();

// ── 上游闪断透明重试（未吐字前 bounded retry）─────────
// CC 上游在高峰期会中途掐断流，undici 抛 `TypeError: terminated`
// （cause 多为 SocketError: other side closed）。若此刻尚未向下游写出任何字节，
// 这个请求对下游而言从未开始过 —— 代理内部重试即可消化抖动，下游（CPA / 客户端）
// 不必看到 502 再自行退避。
// 只在「未吐字」时重试：一旦写过头或输出过事件，语义就已提交，重试会造成重复文本。
// 默认 2 = 最多重试 2 次（共 3 次尝试）；CC_UPSTREAM_RETRY_MAX=0 可整体关闭。
// 例外：Meta 区域限制（403 region_restricted）是按机房出口 IP 抽风的非确定性失败，
// 且 DSH 把 401/403 一律归 AUTH 直接停、不重试 —— 代理端固定多给 3 次内部重试
// （共 4 次尝试），不随 CC_UPSTREAM_RETRY_MAX 缩减；要整体关用 CC_REGION_RETRY_MAX=0。
export const UPSTREAM_RETRY_MAX = (() => {
  const n = Number.parseInt(process.env.CC_UPSTREAM_RETRY_MAX ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : 2;
})();
export const REGION_RETRY_MAX = (() => {
  const n = Number.parseInt(process.env.CC_REGION_RETRY_MAX ?? '', 10);
  return Number.isFinite(n) && n >= 0 ? n : 3;
})();
export const UPSTREAM_RETRY_BASE_MS = (() => {
  const ms = Number.parseInt(process.env.CC_UPSTREAM_RETRY_BASE_MS ?? '', 10);
  return Number.isFinite(ms) && ms > 0 ? ms : 400;   // 退避 = base × 尝试序号
})();

// 仅用于日志：rewinds = 实际重试次数，recovered = 重试后成功交付的次数
// 已迁入 runtimeState.upstreamRetryStats，保留同引用导出保证跨模块单一真相源。
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 客户端「僵死」保护：既不读也不断开时，该请求会连带上游连接一直挂着（背压修复后的残留）。
// 实测残留在途成本约 5MB/连接 —— 有界、不泄漏、断开即回收，但连接数本身无上限。
// 默认 0 = 禁用，保持既有行为不变：僵死客户端与「卡在工具执行的合法客户端」在协议层无法
// 区分，而官方 CLI 对上游没有任何 idle timeout（issue #19），贸然加超时会误杀健康请求。
// 在途请求上限（可选，默认关闭）。项目定位是纯反代层，并发控制属于下游（nginx
// limit_conn，per-IP / per-key）；本项仅为「不挂反代裸跑」的场景提供一个可选的
// 进程内全局兜底，不替代下游方案，也不感知客户端身份。
// 内存 = 在途数 × (0.13MB + 5.5 × body_MB)：body 上限只管住单请求量级，乘数由本项封顶。
// 超限返回 503 + Retry-After（SDK 会自行退避重试），而不是放任进程被 OOM 杀掉。
// 默认 0 = 关闭，不限制并发（既有的反代层定位不变，行为零变化）；需要时按需开启：
//   CC_MAX_INFLIGHT=32 npm start
// 注意：body 上限只管住单请求量级，乘数由本项封顶。默认 body 上限 100MB 时，
// N × 最坏 550MB —— 要硬性内存上界需同时下调 CC_MAX_BODY_MB。
export const MAX_INFLIGHT = (() => {
  const n = Number.parseInt(process.env.CC_MAX_INFLIGHT ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : 0;            // 默认 0 = 不限
})();

export const CLIENT_DRAIN_TIMEOUT_MS = (() => {
  const ms = Number.parseInt(process.env.CC_CLIENT_DRAIN_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
})();

// 连续超时计数：连续 3 次超时才提醒压缩上下文，任意成功请求后重置
// 已迁入 runtimeState.consecutiveTimeouts，保留单一真相源。
export const TIMEOUT_REDUCE_CONTEXT_THRESHOLD = 3;

// ── 传输 / 搜索 / 服务器 / 媒体常量 ────────────────────
export const UPSTREAM_PROXY = CFG.upstreamProxy || '';
export const PROXY_CONNECT_TIMEOUT_MS = 15000;
export const IS_BUN = !!process.versions.bun;

export const WEB_SEARCH_ROUTE = '/v1/web-search';
export const WEB_SEARCH_TIMEOUT_MS = (() => {
  const ms = Number.parseInt(process.env.CC_WEB_SEARCH_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(ms) && ms > 0 ? ms : 8000;
})();

// ── keep-alive 时序（放在反向代理后面时是必调项） ──────────────
// 反代（nginx/OpenResty）的 upstream keepalive_timeout 必须**小于**这里的值，
// 否则反代会复用一条后端已经关掉的连接：它把请求体写过去，后端早已 FIN，
// 写这一侧就是 EPIPE —— nginx 侧表现为
//   sendfile() failed (32: Broken pipe) while sending request to upstream
// 而这条请求是 POST（非幂等），nginx 默认不会重试 → 客户端直接吃 502。
//
// Node 默认 keepAliveTimeout=5s。反代若用常见的 4s，余量只有 1 秒；一旦反代的
// 空闲判定基准与后端差一点（大响应体读完的时刻 vs 后端写完的时刻），就会踩上。
// 这里显式抬到 65s，让「谁先关」不再取决于一两秒的抖动 —— 与 Node 官方在
// 反向代理后部署的建议一致（keepAliveTimeout > 前端 idle timeout）。
// 反代侧仍建议设 keepalive_timeout 60s 以内。
export const KEEPALIVE_TIMEOUT_MS = (() => {
  const ms = Number.parseInt(process.env.CC_KEEPALIVE_TIMEOUT_MS ?? '', 10);
  return Number.isFinite(ms) && ms > 0 ? ms : 65000;
})();

// ── 共享可变运行时状态（单一真相源）──────────────────
export const runtimeState = {
  ccVersion: CC_VERSION_PIN || CC_FALLBACK_VERSION,
  consecutiveTimeouts: 0,
  upstreamRetryStats: { rewinds: 0, recovered: 0 },
};

export const upstreamRetryStats = runtimeState.upstreamRetryStats;

export function getCCVersion() {
  return runtimeState.ccVersion;
}

export function setCCVersion(version) {
  runtimeState.ccVersion = version;
}

// ── 日志 ─────────────────────────────────────────────
export function log(level, msg, data) {
  const line = `[${new Date().toISOString()}] [${level}] ${msg}${data ? ' ' + JSON.stringify(data) : ''}`;
  console.log(line);
  if (CFG.logFile) {
    try { appendFileSync(CFG.logFile, line + '\n', 'utf-8'); } catch {}
  }
}

// 把上游错误体摘要成单行，便于日志排查。
// 之前 CC API error 只记 status，不记 body —— 遇到 400 只能靠猜（问题来源见 hk_sji 排查）。
// 截断到 500 字符，避免异常大的 body 刷爆日志；同时压掉换行，保证一条日志一行。
export function summarizeUpstreamError(text, limit = 500) {
  if (!text) return '';
  const flat = String(text).replace(/\s+/g, ' ').trim();
  return flat.length > limit ? flat.slice(0, limit) + '…(' + (flat.length - limit) + ' more)' : flat;
}

// CC 线上信封的 threadId 只接受合法 UUID —— 对应 CLI 的 toWireThreadId：
// uuid.safeParse 失败即返回 undefined，该键随之被 JSON.stringify 丢弃。
// 非 UUID 的 session 值一律不发，避免上游看到真 CLI 永远不会产生的 threadId。
export function isWireUuid(v) {
  return typeof v === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
}

// ── 工具函数 ───────────────────────────────────────

// CLI 的 slug 规则：对**完整工作目录**做 slugify（@sindresorhus/slugify），空则 "root"，无随机后缀；
// 同一个 slug 也是 CLI 本地会话目录名。所以 slug 与 config.workingDir 同源：slug = slugify(workingDir)。
export function slugifyProjectPath(p) {
  const s = String(p || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return s || 'root';
}

export function generateTraceparent() {
  const traceId = crypto.randomBytes(16).toString('hex');
  const parentId = crypto.randomBytes(8).toString('hex');
  return `00-${traceId}-${parentId}-01`;
}

export function nowUnix() {
  return Math.floor(Date.now() / 1000);
}

export function getDateStr() {
  return new Date().toISOString().slice(0, 10);
}

export function tryParseJSON(str) {
  try { return JSON.parse(str); } catch { return {}; }
}
