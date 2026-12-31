// 本地模型策略：
// 1) 开启时 GPT / OpenAI Codex 系列失败；
// 2) 不做全局白名单，非 GPT 模型允许手动切换；
// 3) 上游目录内的非 GPT 模型允许手动切换；未知辅助模型才回落到 Codex 当前主模型。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setup } from './helpers.mjs';

const AUTH = { Authorization: 'Bearer user_test' };

function makePrimaryConfig(model) {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-primary-'));
  const path = join(dir, 'config.toml');
  writeFileSync(path, `model_provider = "custom"\nmodel = "${model}"\n\n[model_providers.custom]\nname = "custom"\nmodel = "ignored-provider-model"\n`, 'utf8');
  return { dir, path };
}

const protocolRequests = [
  ['/v1/chat/completions', AUTH, { model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }] }],
  ['/v1/responses', AUTH, { model: 'gpt-6-luna', input: 'hi' }],
  ['/v1/messages', { 'x-api-key': 'user_test' }, { model: 'gpt-6-luna', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }],
];

test('默认关闭时三个协议原样转发 GPT，不读取主模型来改写', async () => {
  const cfg = makePrimaryConfig('deepseek/example');
  const s = await setup({ env: { CC_PRIMARY_MODEL_GUARD: undefined, CC_PRIMARY_MODEL_CONFIG: cfg.path } });
  try {
    for (const [path, headers, body] of protocolRequests) {
      const r = await s.proxy.post(path, body, headers);
      assert.equal(r.status, 200, path);
      assert.equal(s.mock.lastGenerate().body.params.model, body.model, path);
      await r.text();
    }
  } finally { await s.close(); rmSync(cfg.dir, { recursive: true, force: true }); }
});

test('启用时禁止使用配置中的 GPT 主模型作为重写目标', async () => {
  const cfg = makePrimaryConfig('openai/gpt-5.5');
  const s = await setup({ env: { CC_PRIMARY_MODEL_GUARD: 'true', CC_PRIMARY_MODEL_CONFIG: cfg.path } });
  try {
    for (const [path, headers, body] of protocolRequests) {
      const r = await s.proxy.post(path, { ...body, model: 'deepseek/example' }, headers);
      assert.equal(r.status, 400, path);
      assert.match(await r.text(), /openai\/gpt-5\.5/, path);
    }
    assert.equal(s.mock.generateCount(), 0);
  } finally { await s.close(); rmSync(cfg.dir, { recursive: true, force: true }); }
});

test('GPT / OpenAI Codex 在三个协议入口都返回 400 model_disabled', async () => {
  const s = await setup({ env: { CC_PRIMARY_MODEL_GUARD: 'true' } });
  try {
    const requests = [
      ['/v1/chat/completions', AUTH, { model: 'gpt-6-luna', messages: [{ role: 'user', content: 'hi' }] }],
      ['/v1/chat/completions', AUTH, { model: 'openai/gpt-6.1-terra', messages: [{ role: 'user', content: 'hi' }] }],
      ['/v1/messages', { 'x-api-key': 'user_test' }, { model: 'codex-auto-review', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }],
      ['/v1/responses', AUTH, { model: 'GPT-6 Luna', input: 'hi' }],
    ];
    for (const [path, headers, body] of requests) {
      const r = await s.proxy.post(path, body, headers);
      const text = await r.text();
      assert.equal(r.status, 400, `${path} 必须本地拒绝`);
      assert.match(text, /GPT\/OpenAI Codex models are not allowed/i, `${path} 应说明禁用的是 GPT/OpenAI Codex`);
      assert.ok(text.includes(body.model), `${path} 应回显被拒模型 ${body.model}`);
    }
    assert.equal(s.mock.generateCount(), 0, '被禁模型不得产生任何 /alpha/generate 请求');
  } finally { await s.close(); }
});

test('目录模型不受其他会话 GPT 主模型影响', async () => {
  const cfg = makePrimaryConfig('gpt-6.3-astra');
  const s = await setup({ env: { CC_PRIMARY_MODEL_GUARD: 'true', CC_PRIMARY_MODEL_CONFIG: cfg.path } });
  try {
    for (const [path, headers, body] of protocolRequests) {
      const r = await s.proxy.post(path, { ...body, model: 'ccs-commandcode/moonshotai/Kimi-K2.6' }, headers);
      assert.equal(r.status, 200);
      await r.text();
      assert.equal(s.mock.lastGenerate().body.params.model, 'moonshotai/Kimi-K2.6');
    }
  } finally { await s.close(); rmSync(cfg.dir, { recursive: true, force: true }); }
});

test('上游目录内的非 GPT 模型可手动选择，不被主模型守卫改写', async () => {
  const cfg = makePrimaryConfig('deepseek/deepseek-v4.1-flash');
  const s = await setup({ env: {
    CC_PRIMARY_MODEL_GUARD: 'true',
    CC_PRIMARY_MODEL_CONFIG: cfg.path,
  }});
  try {
    const chat = await s.proxy.post('/v1/chat/completions', {
      model: 'moonshotai/Kimi-K2.6',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }, AUTH);
    assert.equal(chat.status, 200);
    assert.equal(s.mock.lastGenerate().body.params.model, 'moonshotai/Kimi-K2.6');

    const responses = await s.proxy.post('/v1/responses', {
      model: 'moonshotai/Kimi-K2.6',
      input: 'hi',
    }, AUTH);
    assert.equal(responses.status, 200);
    assert.equal(s.mock.lastGenerate().body.params.model, 'moonshotai/Kimi-K2.6');

    const anthropic = await s.proxy.post('/v1/messages', {
      model: 'moonshotai/Kimi-K2.6',
      max_tokens: 10,
      messages: [{ role: 'user', content: 'hi' }],
    }, { 'x-api-key': 'user_test' });
    assert.equal(anthropic.status, 200);
    assert.equal(s.mock.lastGenerate().body.params.model, 'moonshotai/Kimi-K2.6');
    assert.doesNotMatch(s.proxy.logs(), /Rewrote auxiliary model to current primary model/);
  } finally {
    await s.close();
    rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('目录外的非 GPT 辅助模型回落到主模型，并剥离 CC Switch 路由前缀', async () => {
  const cfg = makePrimaryConfig('ccs-commandcode/deepseek/deepseek-v4.1-flash');
  const s = await setup({ env: {
    CC_PRIMARY_MODEL_GUARD: 'true',
    CC_PRIMARY_MODEL_CONFIG: cfg.path,
  }});
  try {
    const r = await s.proxy.post('/v1/responses', {
      model: 'some-auxiliary-model',
      input: 'hi',
    }, AUTH);
    assert.equal(r.status, 200);
    assert.equal(s.mock.lastGenerate().body.params.model, 'deepseek/deepseek-v4.1-flash');
    assert.match(s.proxy.logs(), /Rewrote auxiliary model to current primary model/);
  } finally {
    await s.close();
    rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('动态目录中的 Muse / Kimi 在 CC Switch 前缀主模型下原样放行', async () => {
  const cfg = makePrimaryConfig('ccs-commandcode/deepseek/deepseek-v4.1-flash');
  const catalog = [
    'deepseek/deepseek-v4.1-flash',
    'meta/muse-ember-1.1',
    'moonshotai/Kimi-K3.2-Flash',
  ];
  const s = await setup({
    env: {
      CC_PRIMARY_MODEL_GUARD: 'true',
      CC_PRIMARY_MODEL_CONFIG: cfg.path,
      CC_USE_PROVIDER_MODELS: 'true',
    },
    onRequest: (req, res) => {
      if (req.url && req.url.startsWith('/provider/v1/models')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          catalogVersion: 'test-policy-v1',
          data: catalog.map(id => ({ id })),
        }));
        return true;
      }
    },
  });
  try {
    for (const model of ['meta/muse-ember-1.1', 'moonshotai/Kimi-K3.2-Flash']) {
      const r = await s.proxy.post('/v1/responses', { model, input: 'hi' }, AUTH);
      assert.equal(r.status, 200, model);
      assert.equal(s.mock.lastGenerate().body.params.model, model, model);
    }
    const routed = await s.proxy.post('/v1/chat/completions', {
      model: 'ccs-commandcode/meta/muse-ember-1.1',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }, AUTH);
    assert.equal(routed.status, 200);
    assert.equal(s.mock.lastGenerate().body.params.model, 'meta/muse-ember-1.1');
    assert.doesNotMatch(s.proxy.logs(), /Rewrote auxiliary model to current primary model/);
  } finally {
    await s.close();
    rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('手动切换主模型后，新模型立即放行且不会被改写', async () => {
  const cfg = makePrimaryConfig('deepseek/deepseek-v4.1-flash');
  const s = await setup({ env: {
    CC_PRIMARY_MODEL_GUARD: 'true',
    CC_PRIMARY_MODEL_CONFIG: cfg.path,
  }});
  try {
    writeFileSync(cfg.path, `model = "moonshotai/Kimi-K3.1-Pro"\n`, 'utf8');
    const r = await s.proxy.post('/v1/chat/completions', {
      model: 'moonshotai/Kimi-K3.1-Pro',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }, AUTH);
    assert.equal(r.status, 200);
    assert.equal(s.mock.lastGenerate().body.params.model, 'moonshotai/Kimi-K3.1-Pro');
  } finally {
    await s.close();
    rmSync(cfg.dir, { recursive: true, force: true });
  }
});

test('未启用主模型守卫时，普通非 GPT 模型（含测试模型 m）正常转发', async () => {
  const s = await setup();
  try {
    for (const model of ['m', 'moonshotai/Kimi-K3.1-Pro', 'xiaomi/mimo-v2.6-flash']) {
      const r = await s.proxy.post('/v1/chat/completions', {
        model,
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }, AUTH);
      assert.equal(r.status, 200, `${model} 不应被硬白名单拦截`);
      assert.equal(s.mock.lastGenerate().body.params.model, model);
    }
  } finally { await s.close(); }
});

for (const setting of [undefined, 'false', '1', 'true']) test(`/v1/models 守卫设置为 ${setting} 时的 GPT 可见性`, async () => {
  const enabled = setting === 'true';
  const s = await setup({ env: { CC_USE_PROVIDER_MODELS: 'true', CC_PRIMARY_MODEL_GUARD: setting }, onRequest: (req, res) => {
    if (req.url && req.url.startsWith('/provider/v1/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ catalogVersion: 'test-v1', data: [
        { id: 'gpt-6-luna' },
        { id: 'openai/gpt-5.5' },
        { id: 'codex-auto-review' },
        { id: 'deepseek/deepseek-v4.1-flash' },
        { id: 'moonshotai/Kimi-K3.1-Pro' },
      ] }));
      return true;
    }
  }});
  try {
    const r = await s.proxy.get('/v1/models', { headers: AUTH });
    assert.equal(r.status, 200);
    const ids = (await r.json()).data.map(m => m.id);
    assert.equal(ids.includes('gpt-6-luna'), !enabled);
    assert.equal(ids.includes('openai/gpt-5.5'), !enabled);
    assert.equal(ids.includes('codex-auto-review'), !enabled);
    assert.ok(ids.includes('deepseek/deepseek-v4.1-flash'));
    assert.ok(ids.includes('moonshotai/Kimi-K3.1-Pro'));
  } finally { await s.close(); }
});
