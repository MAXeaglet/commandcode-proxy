// 本地模型策略：
// 1) GPT / OpenAI Codex 系列无条件失败；
// 2) 不做全局白名单，非 GPT 模型允许手动切换；
// 3) 辅助请求的 model 与 Codex 当前主模型不一致时，强制改回主模型。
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

test('GPT / OpenAI Codex 在三个协议入口都返回 400 model_disabled', async () => {
  const s = await setup();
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

test('非 GPT 辅助请求不能绕过主模型：Kimi 会被改写成 DeepSeek', async () => {
  const cfg = makePrimaryConfig('deepseek/deepseek-v4.1-flash');
  const s = await setup({ env: {
    CC_PRIMARY_MODEL_GUARD: 'true',
    CC_PRIMARY_MODEL_CONFIG: cfg.path,
  }});
  try {
    const chat = await s.proxy.post('/v1/chat/completions', {
      model: 'moonshotai/Kimi-K3.1-Pro',
      stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }, AUTH);
    assert.equal(chat.status, 200);
    assert.equal(s.mock.lastGenerate().body.params.model, 'deepseek/deepseek-v4.1-flash');

    const responses = await s.proxy.post('/v1/responses', {
      model: 'moonshotai/Kimi-K3.1-Pro',
      input: 'hi',
    }, AUTH);
    assert.equal(responses.status, 200);
    assert.equal(s.mock.lastGenerate().body.params.model, 'deepseek/deepseek-v4.1-flash');

    const anthropic = await s.proxy.post('/v1/messages', {
      model: 'moonshotai/Kimi-K3.1-Pro',
      max_tokens: 10,
      messages: [{ role: 'user', content: 'hi' }],
    }, { 'x-api-key': 'user_test' });
    assert.equal(anthropic.status, 200);
    assert.equal(s.mock.lastGenerate().body.params.model, 'deepseek/deepseek-v4.1-flash');
    assert.match(s.proxy.logs(), /Rewrote auxiliary model to current primary model/);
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

test('/v1/models 只隐藏 GPT/OpenAI Codex，保留其他可切换模型', async () => {
  const s = await setup({ env: { CC_USE_PROVIDER_MODELS: 'true' }, onRequest: (req, res) => {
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
    assert.ok(!ids.includes('gpt-6-luna'));
    assert.ok(!ids.includes('openai/gpt-5.5'));
    assert.ok(!ids.includes('codex-auto-review'));
    assert.ok(ids.includes('deepseek/deepseek-v4.1-flash'));
    assert.ok(ids.includes('moonshotai/Kimi-K3.1-Pro'));
  } finally { await s.close(); }
});
