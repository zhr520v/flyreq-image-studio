'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { DatabaseSync } = require('node:sqlite');

const {
  initAssetLibrary,
  listAssets,
  getAsset,
  importAsset,
  updateAsset,
  deleteAsset,
  getAssetFile,
  resolveStoredAssetPath,
} = require('../asset-library');

const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
const PNG_1X1 = Buffer.from(PNG_1X1_BASE64, 'base64');
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1_BASE64}`;

function createTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'flyreq-asset-library-'));
}

function createLibrary() {
  const dir = createTempDir();
  const db = new DatabaseSync(':memory:');
  assert.equal(initAssetLibrary(db, dir), true);
  return { db, dir };
}

function makeImageAsset(overrides = {}) {
  return {
    id: 'asset-image-1',
    kind: 'image',
    hash: 'abc123',
    name: '导入的图片',
    mimeType: 'image/png',
    sizeBytes: PNG_1X1.length,
    width: 1,
    height: 1,
    tags: ['猫', '测试'],
    note: '备注',
    sourceKind: 'manual',
    sourceLabel: '手动导入',
    sourceRef: 'cat.png',
    prompt: '一只猫',
    createdAt: 1000,
    updatedAt: 2000,
    lastUsedAt: 2000,
    ...overrides,
  };
}

test('素材库：图片与缩略图落盘、列表与读取', () => {
  const { db, dir } = createLibrary();
  try {
    const result = importAsset(db, {
      asset: makeImageAsset(),
      blob: PNG_DATA_URL,
      thumbnail: PNG_DATA_URL,
      assetDir: dir,
    });
    assert.deepEqual(result, { ok: true, id: 'asset-image-1', kind: 'image' });

    assert.deepEqual(fs.readdirSync(dir).sort(), ['asset-image-1.png', 'asset-image-1.thumb.png']);

    const list = listAssets(db);
    assert.equal(list.total, 1);
    assert.equal(list.hasMore, false);
    const [asset] = list.assets;
    assert.equal(asset.id, 'asset-image-1');
    assert.equal(asset.kind, 'image');
    assert.equal(asset.name, '导入的图片');
    assert.deepEqual(asset.tags, ['猫', '测试']);
    assert.equal(asset.blobUrl, '/api/flyreq/assets/asset-image-1/blob');
    assert.equal(asset.thumbnailUrl, '/api/flyreq/assets/asset-image-1/thumbnail');
    assert.equal(asset.blobKey, undefined);

    const blobFile = getAssetFile(db, { id: 'asset-image-1', assetDir: dir });
    assert.ok(blobFile);
    assert.equal(blobFile.mimeType, 'image/png');
    assert.equal(fs.readFileSync(blobFile.filePath).equals(PNG_1X1), true);

    const thumbFile = getAssetFile(db, { id: 'asset-image-1', assetDir: dir, thumbnail: true });
    assert.ok(thumbFile);
    assert.equal(thumbFile.mimeType, 'image/png');

    const duplicate = importAsset(db, {
      asset: makeImageAsset({ name: '重复' }),
      blob: PNG_DATA_URL,
      assetDir: dir,
    });
    assert.equal(duplicate.skipped, true);
    assert.equal(getAsset(db, 'asset-image-1').name, '导入的图片');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('素材库：文本词条无二进制文件，列表返回 content', () => {
  const { db, dir } = createLibrary();
  try {
    const result = importAsset(db, {
      asset: {
        id: 'text-asset-1',
        kind: 'text',
        content: '  一只在雪地里的猫  ',
        sourceKind: 'manual',
        sourceLabel: '手动导入',
        createdAt: 1000,
        updatedAt: 1000,
      },
      assetDir: dir,
    });
    assert.deepEqual(result, { ok: true, id: 'text-asset-1', kind: 'text' });
    assert.deepEqual(fs.readdirSync(dir), []);

    const asset = getAsset(db, 'text-asset-1');
    assert.equal(asset.kind, 'text');
    assert.equal(asset.content, '一只在雪地里的猫');
    assert.equal(asset.sizeBytes, Buffer.byteLength('一只在雪地里的猫', 'utf8'));
    assert.match(asset.hash, /^text-[0-9a-f]{64}$/);
    assert.equal(asset.blobUrl, undefined);
    assert.equal(getAssetFile(db, { id: 'text-asset-1', assetDir: dir }), null);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('素材库：PUT 更新可编辑字段并递增 updatedAt', () => {
  const { db, dir } = createLibrary();
  try {
    importAsset(db, { asset: makeImageAsset(), blob: PNG_DATA_URL, assetDir: dir });
    const before = getAsset(db, 'asset-image-1');
    const updated = updateAsset(db, 'asset-image-1', {
      name: '新名字',
      tags: ['新标签'],
      note: '新备注',
      lastUsedAt: 5000,
      updatedAt: 2000,
    });
    assert.ok(updated);
    assert.equal(updated.name, '新名字');
    assert.deepEqual(updated.tags, ['新标签']);
    assert.equal(updated.note, '新备注');
    assert.equal(updated.lastUsedAt, 5000);
    assert.ok(updated.updatedAt > before.updatedAt);
    assert.equal(getAsset(db, 'asset-image-1').name, '新名字');

    assert.throws(() => updateAsset(db, 'asset-image-1', {}), /没有可更新的字段/);
    assert.equal(updateAsset(db, 'missing-asset', { name: 'x' }), null);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('素材库：DELETE 同时删除元数据与文件', () => {
  const { db, dir } = createLibrary();
  try {
    importAsset(db, { asset: makeImageAsset(), blob: PNG_DATA_URL, thumbnail: PNG_DATA_URL, assetDir: dir });
    assert.equal(deleteAsset(db, { id: 'asset-image-1', assetDir: dir }), true);
    assert.equal(getAsset(db, 'asset-image-1'), null);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(deleteAsset(db, { id: 'asset-image-1', assetDir: dir }), false);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('素材库：非法 ID、类型、data URL 与格式伪装返回 400', () => {
  const { db, dir } = createLibrary();
  try {
    assert.throws(
      () => importAsset(db, { asset: makeImageAsset({ id: '../evil' }), blob: PNG_DATA_URL, assetDir: dir }),
      error => error.statusCode === 400,
    );
    assert.throws(
      () => importAsset(db, { asset: makeImageAsset({ kind: 'document' }), blob: PNG_DATA_URL, assetDir: dir }),
      error => error.statusCode === 400,
    );
    assert.throws(
      () => importAsset(db, { asset: makeImageAsset(), blob: 'not-a-data-url', assetDir: dir }),
      error => error.statusCode === 400,
    );
    assert.throws(
      () => importAsset(db, {
        asset: makeImageAsset(),
        blob: `data:image/jpeg;base64,${PNG_1X1_BASE64}`,
        assetDir: dir,
      }),
      /内容与声明的格式不一致/,
    );
    assert.throws(
      () => importAsset(db, { asset: makeImageAsset({ id: 'empty-text', kind: 'text', content: '   ' }), assetDir: dir }),
      /content 不能为空/,
    );
    assert.throws(
      () => importAsset(db, {
        asset: makeImageAsset({ kind: 'video' }),
        blob: PNG_DATA_URL,
        assetDir: dir,
      }),
      error => error.statusCode === 400,
    );
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('素材库：路径解析拒绝穿越、绝对路径与数据库被篡改的记录', () => {
  const { db, dir } = createLibrary();
  try {
    assert.equal(resolveStoredAssetPath(dir, '../evil.png'), null);
    assert.equal(resolveStoredAssetPath(dir, 'sub/evil.png'), null);
    assert.equal(resolveStoredAssetPath(dir, 'C:\\evil.png'), null);
    assert.equal(resolveStoredAssetPath(dir, ''), null);

    importAsset(db, { asset: makeImageAsset(), blob: PNG_DATA_URL, assetDir: dir });
    db.prepare('UPDATE assets SET blob_path = ? WHERE id = ?').run('../evil.png', 'asset-image-1');
    assert.equal(getAssetFile(db, { id: 'asset-image-1', assetDir: dir }), null);
    assert.equal(getAssetFile(db, { id: '../evil', assetDir: dir }), null);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
