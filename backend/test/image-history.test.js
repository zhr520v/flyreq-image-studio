'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const {
  parseRetentionDays,
  computeRetentionExpiresAt,
  normalizeListLimit,
  normalizeListOffset,
  parseItemImageRefs,
  resolveStoredImagePath,
  listTaskImageFiles,
  deleteTaskImageFiles,
  listImageTasks,
  getImageTask,
  deleteImageTaskRecord,
  clearImageTasks,
  importImageTask,
} = require('../image-history');

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'flyreq-image-history-'));
}

function createDatabase() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE tasks (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL,
      mode TEXT NOT NULL,
      request_json TEXT NOT NULL,
      result_json TEXT,
      error TEXT,
      warning TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      expires_at TEXT
    );
    CREATE TABLE task_items (
      task_id TEXT NOT NULL,
      item_index INTEGER NOT NULL,
      status TEXT NOT NULL,
      image_data TEXT,
      error TEXT,
      created_at TEXT NOT NULL,
      completed_at TEXT,
      PRIMARY KEY (task_id, item_index)
    );
  `);
  return db;
}

function insertTask(db, {
  id,
  status = 'completed',
  mode = 'text-to-image',
  request = {},
  result = null,
  error = null,
  warning = null,
  createdAt = '2026-12-11T10:00:00.000Z',
  completedAt = '2026-12-11T10:01:00.000Z',
  expiresAt = null,
}) {
  db.prepare(`
    INSERT INTO tasks (id, status, mode, request_json, result_json, error, warning, created_at, completed_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id,
    status,
    mode,
    JSON.stringify({
      mode,
      prompt: '一只在雪地里的猫',
      model: 'seedream-5.0-pro',
      protocol: 'openai',
      baseUrl: 'http://127.0.0.1:8080',
      outputSize: '2K',
      aspectRatio: '1:1',
      temperature: 1,
      parallelCount: 1,
      ...request,
    }),
    result ? JSON.stringify(result) : null,
    error,
    warning,
    createdAt,
    completedAt,
    expiresAt,
  );
}

function insertItem(db, { taskId, index = 0, status = 'completed', imageData = null, error = null, createdAt = '2026-12-11T10:00:00.000Z' }) {
  db.prepare(`
    INSERT INTO task_items (task_id, item_index, status, image_data, error, created_at, completed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(taskId, index, status, imageData ? JSON.stringify(imageData) : null, error, createdAt, createdAt);
}

function writeImage(imageDir, taskId, index, subIndex, extension = 'png', bytes = 'fake-image') {
  const filePath = path.join(imageDir, `${taskId}-${index}-${subIndex}.${extension}`);
  fs.writeFileSync(filePath, bytes);
  return filePath;
}

// 1x1 透明 PNG，用于验证导入接口的严格 base64 解码与图片落盘。
const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
const PNG_1X1_BUFFER = Buffer.from(PNG_1X1_BASE64, 'base64');

function buildImportTask(overrides = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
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

test('保留期解析与到期时间计算', () => {
  assert.equal(parseRetentionDays(undefined), 30);
  assert.equal(parseRetentionDays(''), 30);
  assert.equal(parseRetentionDays('abc'), 30);
  assert.equal(parseRetentionDays('0'), 0);
  assert.equal(parseRetentionDays('-1'), -1);
  assert.equal(parseRetentionDays('7.8'), 7);
  assert.equal(computeRetentionExpiresAt('2026-12-11T00:00:00.000Z', 30), '2027-01-10T00:00:00.000Z');
  assert.equal(computeRetentionExpiresAt('2026-12-11T00:00:00.000Z', 0), null);
  assert.equal(computeRetentionExpiresAt('2026-12-11T00:00:00.000Z', -5), null);
  assert.equal(computeRetentionExpiresAt('not-a-date', 30), null);
});

test('分页参数归一化', () => {
  assert.equal(normalizeListLimit(undefined), 50);
  assert.equal(normalizeListLimit('0'), 1);
  assert.equal(normalizeListLimit('500'), 200);
  assert.equal(normalizeListLimit('25.9'), 25);
  assert.equal(normalizeListOffset(undefined), 0);
  assert.equal(normalizeListOffset('-10'), 0);
  assert.equal(normalizeListOffset('12.9'), 12);
});

test('解析图片引用只接受本服务图片地址', () => {
  const refs = parseItemImageRefs(JSON.stringify([
    'URL:/api/flyreq/images/task-1/0/0',
    '/api/flyreq/images/task-1/1/2',
    'URL:https://example.com/a.png',
    'URL:/api/flyreq/images/../../etc/passwd',
    'data:image/png;base64,abc',
    42,
  ]));
  assert.deepEqual(refs, [
    { taskId: 'task-1', itemIndex: 0, subIndex: 0 },
    { taskId: 'task-1', itemIndex: 1, subIndex: 2 },
  ]);
  assert.deepEqual(parseItemImageRefs('not-json'), []);
  assert.deepEqual(parseItemImageRefs(null), []);
});

test('图片路径解析拒绝路径穿越并只返回目录内文件', () => {
  const imageDir = createTempDir();
  try {
    const filePath = writeImage(imageDir, 'task-1', 0, 0);
    assert.equal(resolveStoredImagePath(imageDir, 'task-1', 0, 0), path.resolve(filePath));
    assert.equal(resolveStoredImagePath(imageDir, 'task-1', 0, 1), null);
    assert.equal(resolveStoredImagePath(imageDir, '../task-1', 0, 0), null);
    assert.equal(resolveStoredImagePath(imageDir, 'task-1/../x', 0, 0), null);
    assert.equal(resolveStoredImagePath(imageDir, 'task-1', -1, 0), null);
    assert.equal(resolveStoredImagePath(imageDir, 'task-1', Number.NaN, 0), null);
    assert.equal(resolveStoredImagePath(imageDir, 'task-1', 0, 1.5), null);

    fs.mkdirSync(path.join(imageDir, 'nested'));
    fs.writeFileSync(path.join(imageDir, 'nested', 'task-1-0-0.png'), 'nested');
    assert.equal(resolveStoredImagePath(imageDir, 'task-1', 0, 0), path.resolve(filePath));
  } finally {
    fs.rmSync(imageDir, { recursive: true, force: true });
  }
});

test('任务文件列举与删除只影响目标任务', () => {
  const imageDir = createTempDir();
  try {
    writeImage(imageDir, 'task-a', 0, 0);
    writeImage(imageDir, 'task-a', 0, 1);
    writeImage(imageDir, 'task-b', 0, 0);
    fs.writeFileSync(path.join(imageDir, 'README.txt'), 'keep');

    assert.equal(listTaskImageFiles(imageDir, 'task-a').length, 2);
    const result = deleteTaskImageFiles(imageDir, 'task-a');
    assert.deepEqual(result, { total: 2, deleted: 2, notFound: 0, failed: 0 });
    assert.equal(listTaskImageFiles(imageDir, 'task-a').length, 0);
    assert.equal(listTaskImageFiles(imageDir, 'task-b').length, 1);
    assert.equal(fs.existsSync(path.join(imageDir, 'README.txt')), true);
  } finally {
    fs.rmSync(imageDir, { recursive: true, force: true });
  }
});

test('列表映射包含任务字段、条目与可用图片地址', () => {
  const imageDir = createTempDir();
  const db = createDatabase();
  try {
    writeImage(imageDir, 'task-completed', 0, 0);
    insertTask(db, {
      id: 'task-completed',
      result: { images: ['URL:/api/flyreq/images/task-completed/0/0'], sse: { responses: 1, requests: 1 } },
    });
    insertItem(db, {
      taskId: 'task-completed',
      imageData: ['URL:/api/flyreq/images/task-completed/0/0'],
    });

    insertTask(db, {
      id: 'task-failed',
      status: 'failed',
      mode: 'image-to-image',
      error: '上游失败',
      createdAt: '2026-12-11T11:00:00.000Z',
      completedAt: '2026-12-11T11:01:00.000Z',
    });
    insertItem(db, { taskId: 'task-failed', status: 'failed', error: '上游失败', createdAt: '2026-12-11T11:00:00.000Z' });

    insertTask(db, {
      id: 'task-no-file',
      createdAt: '2026-12-11T12:00:00.000Z',
      completedAt: '2026-12-11T12:01:00.000Z',
    });
    insertItem(db, {
      taskId: 'task-no-file',
      imageData: ['URL:/api/flyreq/images/task-no-file/0/0'],
      createdAt: '2026-12-11T12:00:00.000Z',
    });

    insertTask(db, {
      id: 'task-video',
      mode: 'video-generation',
      createdAt: '2026-12-11T13:00:00.000Z',
      completedAt: '2026-12-11T13:01:00.000Z',
    });

    const result = listImageTasks(db, { imageDir });
    assert.equal(result.total, 3);
    assert.equal(result.limit, 50);
    assert.equal(result.offset, 0);
    assert.equal(result.hasMore, false);
    assert.deepEqual(result.tasks.map(task => task.id), ['task-no-file', 'task-failed', 'task-completed']);

    const completed = result.tasks.find(task => task.id === 'task-completed');
    assert.equal(completed.status, 'completed');
    assert.equal(completed.mode, 'text-to-image');
    assert.equal(completed.prompt, '一只在雪地里的猫');
    assert.equal(completed.model, 'seedream-5.0-pro');
    assert.equal(completed.outputSize, '2K');
    assert.equal(completed.aspectRatio, '1:1');
    assert.deepEqual(completed.sse, { responses: 1, requests: 1 });
    assert.equal(completed.items.length, 1);
    assert.equal(completed.items[0].status, 'completed');
    assert.equal(completed.items[0].imageUrl, '/api/flyreq/tasks/task-completed/items/0/images/0');
    assert.deepEqual(completed.images, ['/api/flyreq/tasks/task-completed/items/0/images/0']);
    assert.equal(completed.imageCount, 1);

    const failed = result.tasks.find(task => task.id === 'task-failed');
    assert.equal(failed.status, 'failed');
    assert.equal(failed.error, '上游失败');
    assert.equal(failed.items[0].error, '上游失败');
    assert.deepEqual(failed.images, []);

    const noFile = result.tasks.find(task => task.id === 'task-no-file');
    assert.equal(noFile.status, 'failed');
    assert.match(noFile.error, /结果图片不存在/);
    assert.deepEqual(noFile.images, []);
  } finally {
    db.close();
    fs.rmSync(imageDir, { recursive: true, force: true });
  }
});

test('列表分页与模式过滤', () => {
  const imageDir = createTempDir();
  const db = createDatabase();
  try {
    for (let index = 0; index < 5; index++) {
      insertTask(db, {
        id: `task-${index}`,
        mode: index % 2 === 0 ? 'text-to-image' : 'image-to-image',
        createdAt: `2026-12-11T1${index}:00:00.000Z`,
      });
      insertItem(db, { taskId: `task-${index}`, status: 'failed', error: 'x', createdAt: `2026-12-11T1${index}:00:00.000Z` });
    }

    const firstPage = listImageTasks(db, { imageDir, limit: 2, offset: 0 });
    assert.equal(firstPage.total, 5);
    assert.equal(firstPage.hasMore, true);
    assert.deepEqual(firstPage.tasks.map(task => task.id), ['task-4', 'task-3']);

    const secondPage = listImageTasks(db, { imageDir, limit: 2, offset: 2 });
    assert.deepEqual(secondPage.tasks.map(task => task.id), ['task-2', 'task-1']);
    assert.equal(secondPage.hasMore, true);

    const textOnly = listImageTasks(db, { imageDir, mode: 'text-to-image' });
    assert.equal(textOnly.total, 3);
    assert.ok(textOnly.tasks.every(task => task.mode === 'text-to-image'));

    assert.throws(
      () => listImageTasks(db, { imageDir, mode: 'video-generation' }),
      /不支持的图片任务模式/,
    );
  } finally {
    db.close();
    fs.rmSync(imageDir, { recursive: true, force: true });
  }
});

test('单任务读取只返回图片任务', () => {
  const imageDir = createTempDir();
  const db = createDatabase();
  try {
    writeImage(imageDir, 'task-image', 0, 0);
    insertTask(db, { id: 'task-image' });
    insertItem(db, { taskId: 'task-image', imageData: ['URL:/api/flyreq/images/task-image/0/0'] });

    insertTask(db, { id: 'task-video', mode: 'video-generation' });

    const task = getImageTask(db, 'task-image', imageDir);
    assert.equal(task.id, 'task-image');
    assert.equal(task.images.length, 1);
    assert.equal(getImageTask(db, 'task-video', imageDir), null);
    assert.equal(getImageTask(db, '../task-image', imageDir), null);
    assert.equal(getImageTask(db, 'missing', imageDir), null);
  } finally {
    db.close();
    fs.rmSync(imageDir, { recursive: true, force: true });
  }
});

test('删除单条记录会删除数据库行与图片文件', () => {
  const imageDir = createTempDir();
  const db = createDatabase();
  try {
    writeImage(imageDir, 'task-delete', 0, 0);
    insertTask(db, { id: 'task-delete' });
    insertItem(db, { taskId: 'task-delete', imageData: ['URL:/api/flyreq/images/task-delete/0/0'] });

    writeImage(imageDir, 'task-keep', 0, 0);
    insertTask(db, { id: 'task-keep' });
    insertItem(db, { taskId: 'task-keep', imageData: ['URL:/api/flyreq/images/task-keep/0/0'] });

    assert.equal(deleteImageTaskRecord(db, 'task-delete'), true);
    deleteTaskImageFiles(imageDir, 'task-delete');

    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE id = ?').get('task-delete').count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM task_items WHERE task_id = ?').get('task-delete').count, 0);
    assert.equal(fs.existsSync(path.join(imageDir, 'task-delete-0-0.png')), false);
    assert.equal(fs.existsSync(path.join(imageDir, 'task-keep-0-0.png')), true);
    assert.equal(deleteImageTaskRecord(db, 'task-delete'), false);
  } finally {
    db.close();
    fs.rmSync(imageDir, { recursive: true, force: true });
  }
});

test('批量清空按范围删除，跳过进行中任务并保护视频任务', () => {
  const imageDir = createTempDir();
  const db = createDatabase();
  try {
    for (const id of ['text-done', 'text-processing', 'image-done', 'video-done']) {
      const mode = id.startsWith('video') ? 'video-generation' : id.startsWith('image') ? 'image-to-image' : 'text-to-image';
      const status = id.endsWith('processing') ? 'processing' : 'completed';
      insertTask(db, { id, mode, status, createdAt: `2026-12-11T10:00:0${id.length % 10}.000Z` });
      insertItem(db, { taskId: id, status: status === 'processing' ? 'processing' : 'completed' });
      writeImage(imageDir, id, 0, 0);
    }

    const textResult = clearImageTasks(db, { scope: 'text-to-image', imageDir });
    assert.equal(textResult.deleted, 1);
    assert.equal(textResult.skipped, 1);
    assert.equal(textResult.failed, 0);
    assert.equal(textResult.filesDeleted, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE id = ?').get('text-done').count, 0);
    assert.equal(fs.existsSync(path.join(imageDir, 'text-done-0-0.png')), false);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE id = ?').get('text-processing').count, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE id = ?').get('image-done').count, 1);

    const allResult = clearImageTasks(db, { scope: 'all', imageDir });
    assert.equal(allResult.deleted, 1);
    assert.equal(allResult.skipped, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE id = ?').get('image-done').count, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE id = ?').get('video-done').count, 1);
    assert.equal(fs.existsSync(path.join(imageDir, 'video-done-0-0.png')), true);

    assert.throws(() => clearImageTasks(db, { scope: 'video-generation', imageDir }), /不支持的清空范围/);
  } finally {
    db.close();
    fs.rmSync(imageDir, { recursive: true, force: true });
  }
});

test('伪造的图片引用无法读取其他任务或目录外文件', () => {
  const imageDir = createTempDir();
  const db = createDatabase();
  try {
    writeImage(imageDir, 'task-owner', 0, 0);
    writeImage(imageDir, 'task-other', 0, 0);
    insertTask(db, { id: 'task-owner' });
    insertItem(db, {
      taskId: 'task-owner',
      imageData: [
        'URL:/api/flyreq/images/task-other/0/0',
        'URL:/api/flyreq/images/task-owner/0/99',
        'URL:/api/flyreq/images/../../task-owner/0/0',
        'URL:https://example.com/image.png',
      ],
    });

    const task = getImageTask(db, 'task-owner', imageDir);
    assert.deepEqual(task.images, []);
    assert.equal(task.status, 'failed');
  } finally {
    db.close();
    fs.rmSync(imageDir, { recursive: true, force: true });
  }
});

test('导入本地历史写入图片、任务条目并可被列表读取', () => {
  const imageDir = createTempDir();
  const db = createDatabase();
  try {
    const task = buildImportTask();
    const result = importImageTask(db, { task, imageDir, retentionDays: 0 });
    assert.deepEqual(result, { ok: true, id: task.id, images: 1 });

    const filePath = path.join(imageDir, `${task.id}-0-0.png`);
    assert.equal(fs.existsSync(filePath), true);
    assert.equal(fs.readFileSync(filePath).equals(PNG_1X1_BUFFER), true);

    const list = listImageTasks(db, { imageDir });
    assert.equal(list.total, 1);
    const imported = list.tasks[0];
    assert.equal(imported.id, task.id);
    assert.equal(imported.status, 'completed');
    assert.equal(imported.mode, 'text-to-image');
    assert.equal(imported.prompt, task.prompt);
    assert.equal(imported.model, task.model);
    assert.equal(imported.outputSize, '2K');
    assert.equal(imported.aspectRatio, '1:1');
    assert.equal(imported.createdAt, task.createdAt);
    assert.equal(imported.completedAt, task.completedAt);
    assert.equal(imported.expiresAt, null);
    assert.deepEqual(imported.images, [`/api/flyreq/tasks/${task.id}/items/0/images/0`]);
    assert.equal(imported.items.length, 1);
    assert.equal(imported.items[0].status, 'completed');

    const row = db.prepare('SELECT request_json, expires_at FROM tasks WHERE id = ?').get(task.id);
    const request = JSON.parse(row.request_json);
    assert.equal(request.apiKey, undefined);
    assert.equal(request.prompt, task.prompt);
    assert.equal(request.parallelCount, 1);
    assert.equal(row.expires_at, null);
  } finally {
    db.close();
    fs.rmSync(imageDir, { recursive: true, force: true });
  }
});

test('重复导入同一任务返回 skipped 且不重复写文件或条目', () => {
  const imageDir = createTempDir();
  const db = createDatabase();
  try {
    const task = buildImportTask();
    assert.deepEqual(importImageTask(db, { task, imageDir, retentionDays: 30 }), {
      ok: true,
      id: task.id,
      images: 1,
    });
    assert.deepEqual(importImageTask(db, { task, imageDir, retentionDays: 30 }), {
      ok: true,
      id: task.id,
      skipped: true,
    });

    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tasks WHERE id = ?').get(task.id).count, 1);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM task_items WHERE task_id = ?').get(task.id).count, 1);
    assert.equal(fs.readdirSync(imageDir).filter(name => name.startsWith(`${task.id}-`)).length, 1);
  } finally {
    db.close();
    fs.rmSync(imageDir, { recursive: true, force: true });
  }
});

test('非 UUID 本地 ID 会生成新的服务端 UUID', () => {
  const imageDir = createTempDir();
  const db = createDatabase();
  try {
    const result = importImageTask(db, {
      task: buildImportTask({ id: 'local-job-1' }),
      imageDir,
      retentionDays: 0,
    });
    assert.equal(result.ok, true);
    assert.match(result.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    assert.notEqual(result.id, 'local-job-1');
    assert.equal(listImageTasks(db, { imageDir }).tasks[0].id, result.id);
  } finally {
    db.close();
    fs.rmSync(imageDir, { recursive: true, force: true });
  }
});

test('导入接口拒绝非法 body、图片格式与数量', () => {
  const imageDir = createTempDir();
  const db = createDatabase();
  try {
    const expectBadRequest = task => assert.throws(
      () => importImageTask(db, { task, imageDir }),
      error => error.statusCode === 400,
    );

    expectBadRequest(null);
    expectBadRequest(buildImportTask({ mode: 'video-generation' }));
    expectBadRequest(buildImportTask({ prompt: 42 }));
    expectBadRequest(buildImportTask({ images: [] }));
    expectBadRequest(buildImportTask({ images: Array.from({ length: 17 }, () => `data:image/png;base64,${PNG_1X1_BASE64}`) }));
    expectBadRequest(buildImportTask({ images: ['data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=='] }));
    expectBadRequest(buildImportTask({ images: [`data:image/jpeg;base64,${PNG_1X1_BASE64}`] }));
    expectBadRequest(buildImportTask({ images: ['data:image/png;base64,not-base64!!'] }));

    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM tasks').get().count, 0);
    assert.deepEqual(fs.readdirSync(imageDir), []);
  } finally {
    db.close();
    fs.rmSync(imageDir, { recursive: true, force: true });
  }
});
