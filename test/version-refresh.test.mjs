// CC CLI 版本自动刷新：启动拉取 + 定时刷新，失败/非法响应保留当前值。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { setup, closeServer } from './helpers.mjs';

const AUTH = { Authorization: 'Bearer user_test' };

async function startRegistry(initialVersion) {
  const state = { version: initialVersion, hits: 0 };
  const server = http.createServer((req, res) => {
    state.hits++;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ name: 'command-code', version: state.version }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/command-code/latest`,
    state,
    close: () => closeServer(server),
  };
}

async function upstreamVersion(s) {
  const r = await s.proxy.post('/v1/chat/completions', {
    model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }],
  }, AUTH);
  await r.text();
  const g = s.mock.lastGenerate();
  assert.ok(g, '应至少产生一条 /alpha/generate');
  return g.headers['x-command-code-version'];
}

async function waitForVersion(s, expected, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await upstreamVersion(s);
    if (last === expected) return;
    await sleep(50);
  }
  assert.fail(`expected x-command-code-version ${expected}, got ${last}`);
}

test('启动时从版本源拉取最新版并用于 x-command-code-version', async () => {
  const registry = await startRegistry('9.8.7');
  const s = await setup({
    env: { CC_VERSION_URL: registry.url, CC_VERSION_REFRESH_MS: '3600000' },
  });
  try {
    await waitForVersion(s, '9.8.7');
    assert.ok(registry.state.hits >= 1, '启动时应请求一次版本源');
  } finally {
    await s.close();
    await registry.close();
  }
});

test('定时刷新：版本源更新后，后续请求自动使用新版本', async () => {
  const registry = await startRegistry('1.2.3');
  const s = await setup({
    env: { CC_VERSION_URL: registry.url, CC_VERSION_REFRESH_MS: '150' },
  });
  try {
    await waitForVersion(s, '1.2.3');
    const hitsBefore = registry.state.hits;
    registry.state.version = '1.2.4';
    await waitForVersion(s, '1.2.4');
    assert.ok(registry.state.hits > hitsBefore, '刷新间隔到达后应再次请求版本源');
  } finally {
    await s.close();
    await registry.close();
  }
});

test('非法版本响应不覆盖当前版本', async () => {
  const registry = await startRegistry('1.2.3');
  const s = await setup({
    env: { CC_VERSION_URL: registry.url, CC_VERSION_REFRESH_MS: '100' },
  });
  try {
    await waitForVersion(s, '1.2.3');
    const hitsBefore = registry.state.hits;
    registry.state.version = 'not-a-version';
    const deadline = Date.now() + 4000;
    while (registry.state.hits <= hitsBefore && Date.now() < deadline) {
      await sleep(25);
    }
    assert.ok(registry.state.hits > hitsBefore, '应尝试拉取非法版本');
    await sleep(50);
    assert.equal(await upstreamVersion(s), '1.2.3');
  } finally {
    await s.close();
    await registry.close();
  }
});

test('CC_VERSION 固定版本时关闭自动拉取', async () => {
  const registry = await startRegistry('9.9.9');
  const s = await setup({
    env: {
      CC_VERSION: '1.2.3',
      CC_VERSION_URL: registry.url,
      CC_VERSION_REFRESH_MS: '100',
    },
  });
  try {
    assert.equal(await upstreamVersion(s), '1.2.3');
    await sleep(300);
    assert.equal(registry.state.hits, 0, '固定版本时不应访问版本源');
  } finally {
    await s.close();
    await registry.close();
  }
});
