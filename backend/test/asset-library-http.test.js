'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
const PNG_1X1 = Buffer.from(PNG_1X1_BASE64, 'base64');
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1_BASE64}`;
const ASSET_ID = 'asset-http-1';
const TEXT_ID = 'text-asset-http-1';

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'flyreq-asset-http-'));
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function waitForServer(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`后端启动超时: ${output}`));
    }, timeoutMs);
    const onData = chunk => {
      output += chunk.toString();
      if (output.includes('FlyReq Image server ready')) {
        cleanup();
        resolve();
      }
    };
    const onExit = code => {
      cleanup();
      reject(new Error(`后端提前退出(${code}): ${output}`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      child.stderr.off('data', onData);
      child.off('exit', onExit);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', onExit);
  });
}

function imageAsset(overrides = {}) {
  return {
    id: ASSET_ID,
    kind: 'image',
    hash: 'hash-http-1',
    name: 'HTTP 图片',
    mimeType: 'image/png',
    sizeBytes: PNG_1X1.length,
    width: 1,
    height: 1,
    tags: ['测试'],
    note: '',
    sourceKind: 'manual',
    sourceLabel: '手动导入',
    sourceRef: 'cat.png',
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

function textAsset(overrides = {}) {
  return {
    id: TEXT_ID,
    kind: 'text',
    content: '一只在雪地里的猫',
    sourceKind: 'manual',
    sourceLabel: '手动导入',
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

async function postJson(baseUrl, pathname, body) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { response, body: await response.json().catch(() => null) };
}

test('HTTP 素材库：导入、列表、读取、更新与删除', { timeout: 60000 }, async t => {
  const tempDir = createTempDir();
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const assetDir = path.join(tempDir, 'flyreq-assets');
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'test-support', 'server-with-node-sqlite.cjs')], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      HOSTNAME: '127.0.0.1',
      FLYREQ_TASK_DB: path.join(tempDir, 'flyreq-tasks.sqlite'),
      FLYREQ_IMAGE_DIR: path.join(tempDir, 'flyreq-images'),
      FLYREQ_VIDEO_DIR: path.join(tempDir, 'flyreq-videos'),
      FLYREQ_ASSET_DIR: assetDir,
      FLYREQ_LOG_DIR: path.join(tempDir, 'logs'),
      FLYREQ_TASK_RETENTION_DAYS: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill();
      await new Promise(resolve => {
        const timer = setTimeout(resolve, 3000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  await waitForServer(child, 30000);

  const imported = await postJson(baseUrl, '/api/flyreq/assets/import', {
    asset: imageAsset(),
    blob: PNG_DATA_URL,
    thumbnail: PNG_DATA_URL,
  });
  assert.equal(imported.response.status, 200);
  assert.deepEqual(imported.body, { ok: true, id: ASSET_ID, kind: 'image' });

  const importedText = await postJson(baseUrl, '/api/flyreq/assets/import', {
    asset: textAsset(),
  });
  assert.equal(importedText.response.status, 200);
  assert.equal(importedText.body.kind, 'text');

  const duplicate = await postJson(baseUrl, '/api/flyreq/assets/import', {
    asset: imageAsset({ name: '重复' }),
    blob: PNG_DATA_URL,
  });
  assert.equal(duplicate.response.status, 200);
  assert.equal(duplicate.body.skipped, true);

  const listResponse = await fetch(`${baseUrl}/api/flyreq/assets?limit=100&offset=0`);
  assert.equal(listResponse.status, 200);
  const list = await listResponse.json();
  assert.equal(list.total, 2);
  assert.equal(list.hasMore, false);
  const image = list.assets.find(asset => asset.id === ASSET_ID);
  assert.ok(image);
  assert.equal(image.name, 'HTTP 图片');
  assert.equal(image.blobUrl, `/api/flyreq/assets/${ASSET_ID}/blob`);
  assert.equal(image.thumbnailUrl, `/api/flyreq/assets/${ASSET_ID}/thumbnail`);
  assert.equal(image.blobKey, undefined);
  const text = list.assets.find(asset => asset.id === TEXT_ID);
  assert.ok(text);
  assert.equal(text.content, '一只在雪地里的猫');
  assert.equal(text.blobUrl, undefined);

  const blobResponse = await fetch(`${baseUrl}${image.blobUrl}`);
  assert.equal(blobResponse.status, 200);
  assert.equal(blobResponse.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await blobResponse.arrayBuffer()).equals(PNG_1X1), true);

  const thumbResponse = await fetch(`${baseUrl}${image.thumbnailUrl}`);
  assert.equal(thumbResponse.status, 200);
  assert.equal(thumbResponse.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await thumbResponse.arrayBuffer()).equals(PNG_1X1), true);

  const updatedResponse = await fetch(`${baseUrl}/api/flyreq/assets/${ASSET_ID}`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: '改名', tags: ['新标签'], note: '新备注' }),
  });
  assert.equal(updatedResponse.status, 200);
  const updated = await updatedResponse.json();
  assert.equal(updated.ok, true);
  assert.equal(updated.asset.name, '改名');
  assert.deepEqual(updated.asset.tags, ['新标签']);

  const invalidKind = await postJson(baseUrl, '/api/flyreq/assets/import', {
    asset: imageAsset({ id: 'bad-kind', kind: 'document' }),
    blob: PNG_DATA_URL,
  });
  assert.equal(invalidKind.response.status, 400);

  const invalidBlob = await postJson(baseUrl, '/api/flyreq/assets/import', {
    asset: imageAsset({ id: 'bad-blob' }),
    blob: 'data:image/png;base64,not-valid-base64!!',
  });
  assert.equal(invalidBlob.response.status, 400);

  const traversal = await fetch(`${baseUrl}/api/flyreq/assets/..%2Fevil/blob`);
  assert.ok([400, 404].includes(traversal.status), `路径穿越应被拒绝，实际 ${traversal.status}`);

  const missing = await fetch(`${baseUrl}/api/flyreq/assets/unknown-asset/blob`);
  assert.equal(missing.status, 404);

  const deletedResponse = await fetch(`${baseUrl}/api/flyreq/assets/${ASSET_ID}`, { method: 'DELETE' });
  assert.equal(deletedResponse.status, 200);
  const deleted = await deletedResponse.json();
  assert.deepEqual(deleted, { ok: true, id: ASSET_ID });
  assert.deepEqual(fs.readdirSync(assetDir), []);

  const afterDelete = await fetch(`${baseUrl}${image.blobUrl}`);
  assert.equal(afterDelete.status, 404);
  const deleteAgain = await fetch(`${baseUrl}/api/flyreq/assets/${ASSET_ID}`, { method: 'DELETE' });
  assert.equal(deleteAgain.status, 404);
});
