// 模型目录的列表和版本必须始终来自同一次有效响应。
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setup } from './helpers.mjs';

async function withCatalog(replies, check) {
  const dir = mkdtempSync(join(tmpdir(), 'ccp-catalog-'));
  const validators = [];
  let s;
  try {
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ modelRefreshIntervalMs: 0 }));
    s = await setup({
      cwd: dir,
      env: { CC_USE_PROVIDER_MODELS: 'true' },
      onRequest(req, res) {
        if (req.url !== '/provider/v1/models?view=client') return;
        const reply = replies[validators.length] ?? 500;
        validators.push(req.headers['if-none-match']);
        if (typeof reply === 'number') {
          res.writeHead(reply);
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(reply));
        }
      },
    });
    await check(async () => {
      const r = await s.proxy.get('/v1/models', { headers: { Authorization: 'Bearer user_test' } });
      assert.equal(r.status, 200);
      return (await r.json()).data.map(m => m.id);
    }, validators);
  } finally {
    if (s) await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const v1 = { catalogVersion: 'v1', data: [{ id: 'test/one' }] };
const v2 = { catalogVersion: 'v2', data: [{ id: 'test/two' }] };

test('目录刷新收到空列表后，304 仍复用上一次有效目录', async () => {
  await withCatalog([v1, { data: [] }, 304, v2, 304], async (get, tags) => {
    for (const id of ['one', 'one', 'one', 'two', 'two']) {
      assert.deepEqual(await get(), ['test/' + id]);
    }
    assert.deepEqual(tags, [undefined, '"v1"', '"v1"', '"v1"', '"v2"']);
  });
});

test('异常目录或上游错误不能覆盖模型、污染版本或阻止下一次刷新', async () => {
  const bad = [
    { catalogVersion: 'v2', data: [] },
    { catalogVersion: 'v2', data: [null] },
    { catalogVersion: 'v2', data: [{ id: ' ' }] },
    { data: v2.data },
    { catalogVersion: 'bad"tag', data: v2.data },
    503,
  ];
  await withCatalog([v1, ...bad, v2], async (get, tags) => {
    assert.deepEqual(await get(), ['test/one']);
    for (const _ of bad) assert.deepEqual(await get(), ['test/one']);
    assert.deepEqual(await get(), ['test/two']);
    assert.deepEqual(tags, [undefined, ...Array(bad.length + 1).fill('"v1"')]);
  });
});

test('冷启动无有效目录时回退内置列表，不发送无效版本', async () => {
  await withCatalog([{ catalogVersion: 'v0', data: [] }, 304, v1], async (get, tags) => {
    assert.ok((await get()).length > 0);
    assert.deepEqual(await get(), ['test/one']);
    assert.deepEqual(tags, [undefined, undefined, undefined]);
  });
});
