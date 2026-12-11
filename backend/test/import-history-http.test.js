'use strict';

const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
const TASK_ID = '22222222-2222-4222-8222-222222222222';

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'flyreq-import-history-'));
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

function buildImportTask(overrides = {}) {
  return {
    id: TASK_ID,
    mode: 'text-to-image',
    prompt: '一只在雪地里的猫',
    model: 'seedream-5.0-pro',
    protocol: 'openai',
    baseUrl: 'https://flyreq.com',
    outputSize: '2K',
    aspectRatio: '1:1',
    temperature: 1,
    createdAt: '2026-12-11T09:55:00.000Z',
    completedAt: '2026-12-11T09:57:00.000Z',
    images: [`data:image/png;base64,${PNG_1X1_BASE64}`],
    ...overrides,
  };
}

async function postImport(baseUrl, task) {
  const response = await fetch(`${baseUrl}/api/flyreq/tasks/import-history`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ task }),
  });
  const body = await response.json().catch(() => null);
  return { response, body };
}

test('HTTP 导入接口写入历史并返回可访问图片', { timeout: 60000 }, async t => {
  const tempDir = createTempDir();
  const port = await getFreePort();
  const baseUrl = `http://127.0.0.1:${port}`;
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

  const first = await postImport(baseUrl, buildImportTask());
  assert.equal(first.response.status, 200);
  assert.deepEqual(first.body, { ok: true, id: TASK_ID, images: 1 });

  const listResponse = await fetch(`${baseUrl}/api/flyreq/tasks?mode=all&limit=50&offset=0`);
  assert.equal(listResponse.status, 200);
  const list = await listResponse.json();
  assert.equal(list.total, 1);
  const imported = list.tasks[0];
  assert.equal(imported.id, TASK_ID);
  assert.equal(imported.status, 'completed');
  assert.equal(imported.prompt, '一只在雪地里的猫');
  assert.equal(imported.model, 'seedream-5.0-pro');
  assert.equal(imported.outputSize, '2K');
  assert.equal(imported.imageCount, 1);
  assert.equal(imported.expiresAt, null);

  const imageResponse = await fetch(`${baseUrl}${imported.images[0]}`);
  assert.equal(imageResponse.status, 200);
  assert.equal(imageResponse.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await imageResponse.arrayBuffer()).equals(Buffer.from(PNG_1X1_BASE64, 'base64')), true);

  const duplicate = await postImport(baseUrl, buildImportTask());
  assert.equal(duplicate.response.status, 200);
  assert.equal(duplicate.body.skipped, true);
  assert.equal(duplicate.body.id, TASK_ID);

  const imageDir = path.join(tempDir, 'flyreq-images');
  assert.deepEqual(fs.readdirSync(imageDir), [`${TASK_ID}-0-0.png`]);

  const invalidMode = await postImport(baseUrl, buildImportTask({ mode: 'video-generation' }));
  assert.equal(invalidMode.response.status, 400);
  assert.equal(typeof invalidMode.body.error, 'string');

  const invalidImages = await postImport(baseUrl, buildImportTask({ images: [] }));
  assert.equal(invalidImages.response.status, 400);
});
