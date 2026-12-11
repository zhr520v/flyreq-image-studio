'use strict';

/**
 * 素材库服务端存储。
 *
 * 图片/视频/音频的二进制按 assetId 落盘，文本内容保存在 SQLite 的元数据 JSON 中。
 * 本模块不依赖 HTTP 层和全局单例，数据库与素材目录均通过参数注入，便于单元测试。
 */

const { createHash } = require('crypto');
const fs = require('fs');
const path = require('path');

const ASSET_KINDS = Object.freeze(['image', 'video', 'audio', 'text']);
const ASSET_KIND_SET = new Set(ASSET_KINDS);
const ASSET_SOURCE_KINDS = Object.freeze([
  'text-to-image',
  'image-to-image',
  'agent',
  'reverse-prompt',
  'gif',
  'video-generation',
  'upload',
  'random',
  'prompt-gallery',
  'manual',
]);
const ASSET_SOURCE_KIND_SET = new Set(ASSET_SOURCE_KINDS);

// 只接受字母、数字、下划线和连字符，避免任何路径分隔符进入文件名。
const ASSET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 500;
const MAX_BLOB_BYTES = 64 * 1024 * 1024;
const MAX_THUMBNAIL_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_CHARS = 500000;
const MAX_NAME_CHARS = 512;
const MAX_NOTE_CHARS = 20000;
const MAX_PROMPT_CHARS = 200000;
const MAX_SOURCE_LABEL_CHARS = 256;
const MAX_SOURCE_REF_CHARS = 2048;
const MAX_TAG_CHARS = 64;
const MAX_TAGS = 50;
const MAX_HASH_CHARS = 128;
const MAX_TIMESTAMP_MS = 8640000000000000;
const DATA_URL_PATTERN = /^data:([a-z0-9.+-]+\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/i;

const ASSET_MIME_EXTENSIONS = Object.freeze({
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'audio/mpeg': 'mp3',
  'audio/wav': 'wav',
});
const EXTENSION_MIME_TYPES = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
});

/**
 * 创建面向调用方的 400 校验错误。
 * @param {string} message 错误说明。
 * @returns {Error} 带 statusCode 的错误对象。
 */
function createValidationError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

/**
 * 将 MIME 归一化为白名单中的标准写法。
 * @param {unknown} value 原始 MIME。
 * @returns {string|null} 归一化后的 MIME；未知时返回 null。
 */
function normalizeMimeType(value) {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (normalized === 'image/jpg') return 'image/jpeg';
  if (normalized === 'audio/mp3') return 'audio/mpeg';
  if (normalized === 'audio/x-wav' || normalized === 'audio/wave') return 'audio/wav';
  return Object.prototype.hasOwnProperty.call(ASSET_MIME_EXTENSIONS, normalized) ? normalized : null;
}

/**
 * 返回 MIME 对应的素材类型。
 * @param {string} mimeType 已归一化的 MIME。
 * @returns {string|null} image/video/audio；未知时返回 null。
 */
function getMimeAssetKind(mimeType) {
  if (mimeType.startsWith('image/')) return 'image';
  if (mimeType.startsWith('video/')) return 'video';
  if (mimeType.startsWith('audio/')) return 'audio';
  return null;
}

/**
 * 根据文件头识别真实媒体格式，防止 data URL 伪造 MIME 类型。
 * @param {Buffer} buffer 媒体二进制数据。
 * @returns {string|null} 识别出的 MIME；无法识别时返回 null。
 */
function detectMimeFromBuffer(buffer) {
  if (buffer.length >= 8
    && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47
    && buffer[4] === 0x0d && buffer[5] === 0x0a && buffer[6] === 0x1a && buffer[7] === 0x0a) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buffer.length >= 12
    && buffer.toString('ascii', 0, 4) === 'RIFF'
    && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  if (buffer.length >= 6) {
    const header = buffer.toString('ascii', 0, 6);
    if (header === 'GIF87a' || header === 'GIF89a') return 'image/gif';
  }
  if (buffer.length >= 12 && buffer.toString('ascii', 4, 8) === 'ftyp') {
    return 'video/mp4';
  }
  if (buffer.length >= 4
    && buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) {
    return 'video/webm';
  }
  if (buffer.length >= 3 && buffer.toString('ascii', 0, 3) === 'ID3') {
    return 'audio/mpeg';
  }
  if (buffer.length >= 2 && buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) {
    return 'audio/mpeg';
  }
  if (buffer.length >= 12
    && buffer.toString('ascii', 0, 4) === 'RIFF'
    && buffer.toString('ascii', 8, 12) === 'WAVE') {
    return 'audio/wav';
  }
  return null;
}

/**
 * 校验 ID 是否可安全用于文件名与数据库主键。
 * @param {unknown} value 客户端提交的素材 ID。
 * @returns {string} 通过校验的 ID。
 */
function normalizeAssetId(value) {
  if (typeof value !== 'string' || !ASSET_ID_PATTERN.test(value)) {
    throw createValidationError('asset.id 必须是 1-128 位字母、数字、下划线或连字符');
  }
  return value;
}

/**
 * 读取可选字符串字段。
 * @param {unknown} value 原始字段值。
 * @param {number} maxChars 最大字符数。
 * @param {string} fallback 未提供时的回退值。
 * @returns {string} 去空白后的字符串。
 */
function normalizeOptionalString(value, maxChars, fallback = '') {
  if (typeof value !== 'string') return fallback;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxChars) : fallback;
}

/**
 * 归一化时间戳：同时接受毫秒数、秒数与 ISO 字符串。
 * @param {unknown} value 原始时间。
 * @param {number} fallback 无法解析时的回退毫秒数。
 * @returns {number} 毫秒时间戳。
 */
function normalizeTimestampMs(value, fallback) {
  let parsed = Number.NaN;
  if (typeof value === 'number' && Number.isFinite(value)) {
    parsed = value;
  } else if (typeof value === 'string' && value.trim()) {
    parsed = Date.parse(value);
  }
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return Math.min(MAX_TIMESTAMP_MS, Math.floor(parsed));
}

/**
 * 归一化可选的尺寸/时长数值。
 * @param {unknown} value 原始数值。
 * @param {{integer?: boolean}} options integer 为 true 时取整。
 * @returns {number|undefined} 合法数值；非法时返回 undefined。
 */
function normalizeOptionalNumber(value, { integer = false } = {}) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  return integer ? Math.round(parsed) : parsed;
}

/**
 * 归一化标签数组。
 * @param {unknown} value 原始标签。
 * @returns {string[]} 去重后的标签。
 */
function normalizeTags(value) {
  if (!Array.isArray(value)) return [];
  const unique = new Set();
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const tag = raw.trim().slice(0, MAX_TAG_CHARS);
    if (tag) unique.add(tag);
    if (unique.size >= MAX_TAGS) break;
  }
  return Array.from(unique);
}

/**
 * 根据素材类型返回默认名称。
 * @param {string} kind 素材类型。
 * @param {number} createdAt 创建时间。
 * @returns {string} 可直接展示的默认名称。
 */
function getDefaultAssetName(kind, createdAt) {
  const stamp = new Date(createdAt).toISOString();
  const label = kind === 'text' ? '提示词' : kind === 'video' ? '视频' : kind === 'audio' ? '音频' : '素材';
  return `${label}-${stamp}`;
}

/**
 * 将客户端提交的素材元数据归一化为可持久化对象。
 * @param {object} input 客户端素材对象。
 * @param {{kind: string, fallbackMime?: string, sizeBytes?: number}} context 已校验的类型与二进制信息。
 * @returns {object} 不含二进制与本地 blobKey 的元数据。
 */
function normalizeAssetMetadata(input, { kind, fallbackMime = '', sizeBytes = 0 }) {
  const createdAt = normalizeTimestampMs(input.createdAt, Date.now());
  const updatedAt = Math.max(createdAt, normalizeTimestampMs(input.updatedAt, createdAt));
  const metadata = {
    id: normalizeAssetId(input.id),
    kind,
    hash: normalizeOptionalString(input.hash, MAX_HASH_CHARS),
    name: normalizeOptionalString(input.name, MAX_NAME_CHARS) || getDefaultAssetName(kind, createdAt),
    sizeBytes,
    tags: normalizeTags(input.tags),
    note: normalizeOptionalString(input.note, MAX_NOTE_CHARS),
    sourceKind: ASSET_SOURCE_KIND_SET.has(input.sourceKind) ? input.sourceKind : 'manual',
    sourceLabel: normalizeOptionalString(input.sourceLabel, MAX_SOURCE_LABEL_CHARS) || '手动导入',
    createdAt,
    updatedAt,
  };

  const sourceRef = normalizeOptionalString(input.sourceRef, MAX_SOURCE_REF_CHARS);
  if (sourceRef) metadata.sourceRef = sourceRef;
  const prompt = normalizeOptionalString(input.prompt, MAX_PROMPT_CHARS);
  if (prompt) metadata.prompt = prompt;
  const lastUsedAt = normalizeOptionalNumber(input.lastUsedAt, { integer: true });
  if (lastUsedAt !== undefined) metadata.lastUsedAt = lastUsedAt;

  if (kind === 'text') {
    metadata.mimeType = 'text/plain';
  } else {
    metadata.mimeType = fallbackMime;
    const width = normalizeOptionalNumber(input.width, { integer: true });
    const height = normalizeOptionalNumber(input.height, { integer: true });
    const durationSeconds = normalizeOptionalNumber(input.durationSeconds);
    if (width !== undefined) metadata.width = width;
    if (height !== undefined) metadata.height = height;
    if (durationSeconds !== undefined) metadata.durationSeconds = durationSeconds;
  }
  return metadata;
}

/**
 * 严格解码 base64 data URL，并校验大小与声明的媒体格式。
 * @param {unknown} value 客户端提交的 data URL。
 * @param {{label: string, allowedKinds?: Set<string>, maxBytes: number}} options 校验参数。
 * @returns {{buffer: Buffer, mimeType: string, extension: string}} 解码结果。
 */
function decodeDataUrl(value, { label, allowedKinds, maxBytes }) {
  if (typeof value !== 'string') {
    throw createValidationError(`${label} 必须是 data URL 字符串`);
  }
  const match = DATA_URL_PATTERN.exec(value.trim());
  if (!match) {
    throw createValidationError(`${label} 必须是 base64 编码的 data URL`);
  }
  const mimeType = normalizeMimeType(match[1]);
  if (!mimeType) {
    throw createValidationError(`${label} 的 MIME 类型不受支持`);
  }
  if (allowedKinds && !allowedKinds.has(getMimeAssetKind(mimeType))) {
    throw createValidationError(`${label} 的 MIME 类型不受支持`);
  }
  const encoded = match[2];
  if (encoded.length === 0 || encoded.length % 4 !== 0) {
    throw createValidationError(`${label} 的 base64 数据无效`);
  }
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  const byteLength = (encoded.length / 4) * 3 - padding;
  if (byteLength <= 0 || byteLength > maxBytes) {
    throw createValidationError(`${label} 大小无效或超过上限`);
  }
  const buffer = Buffer.from(encoded, 'base64');
  if (buffer.length !== byteLength) {
    throw createValidationError(`${label} 的 base64 数据无效`);
  }
  const detected = detectMimeFromBuffer(buffer);
  if (detected !== mimeType) {
    throw createValidationError(`${label} 内容与声明的格式不一致`);
  }
  return { buffer, mimeType, extension: ASSET_MIME_EXTENSIONS[mimeType] };
}

/**
 * 计算文本素材哈希，与前端 hashText 的格式保持一致。
 * @param {string} content 文本内容。
 * @returns {string} text-<sha256> 哈希。
 */
function hashTextContent(content) {
  return `text-${createHash('sha256').update(content, 'utf8').digest('hex')}`;
}

/**
 * 将数据库行映射为接口返回的素材对象。
 * @param {object} row assets 表行。
 * @returns {object} 素材对象；文本包含 content，二进制素材包含 blobUrl/thumbnailUrl。
 */
function mapAssetRow(row) {
  if (!row) return null;
  let metadata = {};
  try {
    const parsed = JSON.parse(row.metadata_json || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed;
  } catch {
    metadata = {};
  }
  const asset = {
    ...metadata,
    id: row.id,
    kind: row.kind,
    hash: row.hash || metadata.hash || '',
    sizeBytes: Number(row.size_bytes) || 0,
    createdAt: Number(row.created_at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    tags: Array.isArray(metadata.tags) ? metadata.tags : [],
    note: typeof metadata.note === 'string' ? metadata.note : '',
    sourceKind: typeof metadata.sourceKind === 'string' ? metadata.sourceKind : 'manual',
    sourceLabel: typeof metadata.sourceLabel === 'string' ? metadata.sourceLabel : '手动导入',
  };
  // 本地 blobKey 只属于浏览器，不向其他客户端暴露。
  delete asset.blobKey;
  if (row.kind === 'text') {
    asset.content = typeof metadata.content === 'string' ? metadata.content : '';
    delete asset.mimeType;
    return asset;
  }
  asset.mimeType = row.mime_type || metadata.mimeType || '';
  delete asset.content;
  if (row.blob_path) asset.blobUrl = buildAssetFileUrl(row.id, 'blob');
  if (row.thumb_path) asset.thumbnailUrl = buildAssetFileUrl(row.id, 'thumbnail');
  return asset;
}

/**
 * 生成素材二进制访问地址。
 * @param {string} id 素材 ID。
 * @param {'blob'|'thumbnail'} fileKind 文件类型。
 * @returns {string} 同源访问地址。
 */
function buildAssetFileUrl(id, fileKind) {
  return `/api/flyreq/assets/${encodeURIComponent(id)}/${fileKind}`;
}

/**
 * 归一化分页参数。
 * @param {unknown} value 原始 limit。
 * @returns {number} 1..500 之间的整数。
 */
function normalizeListLimit(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_LIST_LIMIT;
  return Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(parsed)));
}

/**
 * 归一化分页偏移。
 * @param {unknown} value 原始 offset。
 * @returns {number} 大于等于 0 的整数。
 */
function normalizeListOffset(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return 0;
  return Math.max(0, Math.floor(parsed));
}

/**
 * 创建 assets 表与索引，并确保素材目录存在。
 * @param {object} db better-sqlite3 或 node:sqlite 数据库连接。
 * @param {string} assetDir 素材文件目录。
 * @returns {boolean} 初始化成功时返回 true；失败时记录错误并返回 false。
 */
function initAssetLibrary(db, assetDir) {
  try {
    const resolvedDir = path.resolve(assetDir);
    if (!fs.existsSync(resolvedDir)) fs.mkdirSync(resolvedDir, { recursive: true });
    db.exec(`
      CREATE TABLE IF NOT EXISTS assets (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        hash TEXT,
        metadata_json TEXT NOT NULL,
        blob_path TEXT,
        thumb_path TEXT,
        mime_type TEXT,
        thumb_mime_type TEXT,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_assets_updated_at ON assets(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_assets_kind ON assets(kind);
      CREATE INDEX IF NOT EXISTS idx_assets_hash ON assets(hash);
    `);
    console.log(`[asset-library] 素材存储目录: ${resolvedDir}`);
    return true;
  } catch (error) {
    console.error(`[asset-library] 初始化素材库失败: ${assetDir}`, error);
    return false;
  }
}

/**
 * 分页列出素材元数据。
 * @param {object} db 数据库连接。
 * @param {{limit?: unknown, offset?: unknown}} options 分页参数。
 * @returns {{assets: object[], total: number, limit: number, offset: number, hasMore: boolean}} 分页结果。
 */
function listAssets(db, { limit, offset } = {}) {
  const normalizedLimit = normalizeListLimit(limit);
  const normalizedOffset = normalizeListOffset(offset);
  const totalRow = db.prepare('SELECT COUNT(*) AS total FROM assets').get();
  const rows = db.prepare(`
    SELECT id, kind, hash, metadata_json, blob_path, thumb_path, mime_type, size_bytes, created_at, updated_at
    FROM assets
    ORDER BY updated_at DESC, id ASC
    LIMIT ? OFFSET ?
  `).all(normalizedLimit, normalizedOffset);
  const total = Number(totalRow?.total) || 0;
  return {
    assets: rows.map(mapAssetRow),
    total,
    limit: normalizedLimit,
    offset: normalizedOffset,
    hasMore: normalizedOffset + rows.length < total,
  };
}

/**
 * 读取单条素材元数据。
 * @param {object} db 数据库连接。
 * @param {string} id 素材 ID。
 * @returns {object|null} 素材对象；不存在时返回 null。
 */
function getAsset(db, id) {
  if (typeof id !== 'string' || !ASSET_ID_PATTERN.test(id)) return null;
  const row = db.prepare(`
    SELECT id, kind, hash, metadata_json, blob_path, thumb_path, mime_type, size_bytes, created_at, updated_at
    FROM assets WHERE id = ?
  `).get(id);
  return row ? mapAssetRow(row) : null;
}

/**
 * 导入单条素材。
 *
 * - 已存在同 ID 素材时返回 skipped，不重复写文件。
 * - 图片/视频/音频必须携带与文件头一致的 data URL；文本直接写入 content。
 *
 * @param {object} db 数据库连接。
 * @param {{asset: unknown, blob?: unknown, thumbnail?: unknown, assetDir: string}} options 导入参数。
 * @returns {{ok: true, id: string, kind: string, skipped?: true}} 导入结果。
 */
function importAsset(db, { asset: input, blob, thumbnail, assetDir }) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw createValidationError('asset 必须是对象');
  }
  const id = normalizeAssetId(input.id);
  if (!ASSET_KIND_SET.has(input.kind)) {
    throw createValidationError('asset.kind 必须是 image、video、audio 或 text');
  }
  if (db.prepare('SELECT id FROM assets WHERE id = ?').get(id)) {
    return { ok: true, id, kind: input.kind, skipped: true };
  }
  if (typeof assetDir !== 'string' || !assetDir) throw new Error('assetDir 无效');
  const resolvedDir = path.resolve(assetDir);
  fs.mkdirSync(resolvedDir, { recursive: true });

  if (input.kind === 'text') {
    const content = typeof input.content === 'string' ? input.content.trim() : '';
    if (!content) throw createValidationError('文本素材 content 不能为空');
    if (content.length > MAX_TEXT_CHARS) throw createValidationError('文本素材内容超过长度上限');
    const sizeBytes = Buffer.byteLength(content, 'utf8');
    const metadata = normalizeAssetMetadata(input, { kind: 'text', sizeBytes });
    metadata.content = content;
    metadata.hash = metadata.hash || hashTextContent(content);
    metadata.sizeBytes = sizeBytes;
    db.prepare(`
      INSERT INTO assets (id, kind, hash, metadata_json, blob_path, thumb_path, mime_type, thumb_mime_type, size_bytes, created_at, updated_at)
      VALUES (?, 'text', ?, ?, NULL, NULL, 'text/plain', NULL, ?, ?, ?)
    `).run(
      id,
      metadata.hash,
      JSON.stringify(metadata),
      sizeBytes,
      metadata.createdAt,
      metadata.updatedAt,
    );
    return { ok: true, id, kind: 'text' };
  }

  const kind = input.kind;
  const decoded = decodeDataUrl(blob, {
    label: 'asset.blob',
    allowedKinds: new Set([kind]),
    maxBytes: MAX_BLOB_BYTES,
  });
  // 二进制内容的真实格式优先于客户端声明，避免浏览器空 MIME 导致误判。
  const mimeType = decoded.mimeType;
  const metadata = normalizeAssetMetadata(input, { kind, fallbackMime: mimeType, sizeBytes: decoded.buffer.length });
  metadata.hash = metadata.hash || createHash('sha256').update(decoded.buffer).digest('hex');
  metadata.sizeBytes = decoded.buffer.length;

  let thumbnailDecoded = null;
  if (thumbnail !== undefined && thumbnail !== null && thumbnail !== '') {
    if (kind !== 'image') throw createValidationError('缩略图仅支持图片素材');
    thumbnailDecoded = decodeDataUrl(thumbnail, {
      label: 'asset.thumbnail',
      allowedKinds: new Set(['image']),
      maxBytes: MAX_THUMBNAIL_BYTES,
    });
  }

  const blobFileName = `${id}.${decoded.extension}`;
  const thumbFileName = thumbnailDecoded ? `${id}.thumb.${thumbnailDecoded.extension}` : null;
  const blobFilePath = path.resolve(resolvedDir, blobFileName);
  const thumbFilePath = thumbFileName ? path.resolve(resolvedDir, thumbFileName) : null;
  if (path.dirname(blobFilePath) !== resolvedDir || (thumbFilePath && path.dirname(thumbFilePath) !== resolvedDir)) {
    throw new Error('素材文件路径校验失败');
  }

  try {
    fs.writeFileSync(blobFilePath, decoded.buffer);
    if (thumbnailDecoded && thumbFilePath) fs.writeFileSync(thumbFilePath, thumbnailDecoded.buffer);
    db.prepare(`
      INSERT INTO assets (id, kind, hash, metadata_json, blob_path, thumb_path, mime_type, thumb_mime_type, size_bytes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      kind,
      metadata.hash,
      JSON.stringify(metadata),
      blobFileName,
      thumbFileName,
      mimeType,
      thumbnailDecoded ? thumbnailDecoded.mimeType : null,
      metadata.sizeBytes,
      metadata.createdAt,
      metadata.updatedAt,
    );
  } catch (error) {
    // 写库失败时清理可能残留的文件；并发导入同一 ID 由上面的存在性检查兜底。
    try { fs.unlinkSync(blobFilePath); } catch { /* 文件可能未创建。 */ }
    if (thumbFilePath) {
      try { fs.unlinkSync(thumbFilePath); } catch { /* 文件可能未创建。 */ }
    }
    if (db.prepare('SELECT id FROM assets WHERE id = ?').get(id)) {
      return { ok: true, id, kind, skipped: true };
    }
    throw error;
  }
  return { ok: true, id, kind };
}

/**
 * 更新素材的可编辑元数据，不修改二进制文件。
 * @param {object} db 数据库连接。
 * @param {string} id 素材 ID。
 * @param {object} patch 可编辑字段。
 * @returns {object|null} 更新后的素材；不存在时返回 null。
 */
function updateAsset(db, id, patch) {
  if (typeof id !== 'string' || !ASSET_ID_PATTERN.test(id)) return null;
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw createValidationError('请求体必须是对象');
  }
  const row = db.prepare(`
    SELECT id, kind, hash, metadata_json, blob_path, thumb_path, mime_type, size_bytes, created_at, updated_at
    FROM assets WHERE id = ?
  `).get(id);
  if (!row) return null;

  let metadata = {};
  try {
    const parsed = JSON.parse(row.metadata_json || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) metadata = parsed;
  } catch {
    metadata = {};
  }

  let touched = false;
  if (Object.prototype.hasOwnProperty.call(patch, 'name')) {
    const name = normalizeOptionalString(patch.name, MAX_NAME_CHARS);
    if (!name) throw createValidationError('name 不能为空');
    metadata.name = name;
    touched = true;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'tags')) {
    if (!Array.isArray(patch.tags)) throw createValidationError('tags 必须是数组');
    metadata.tags = normalizeTags(patch.tags);
    touched = true;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'note')) {
    metadata.note = normalizeOptionalString(patch.note, MAX_NOTE_CHARS);
    touched = true;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'sourceKind')) {
    if (!ASSET_SOURCE_KIND_SET.has(patch.sourceKind)) throw createValidationError('sourceKind 不受支持');
    metadata.sourceKind = patch.sourceKind;
    touched = true;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'sourceLabel')) {
    metadata.sourceLabel = normalizeOptionalString(patch.sourceLabel, MAX_SOURCE_LABEL_CHARS) || '手动导入';
    touched = true;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'sourceRef')) {
    const sourceRef = normalizeOptionalString(patch.sourceRef, MAX_SOURCE_REF_CHARS);
    if (sourceRef) metadata.sourceRef = sourceRef;
    else delete metadata.sourceRef;
    touched = true;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'prompt')) {
    const prompt = normalizeOptionalString(patch.prompt, MAX_PROMPT_CHARS);
    if (prompt) metadata.prompt = prompt;
    else delete metadata.prompt;
    touched = true;
  }
  if (Object.prototype.hasOwnProperty.call(patch, 'lastUsedAt')) {
    const lastUsedAt = normalizeOptionalNumber(patch.lastUsedAt, { integer: true });
    if (lastUsedAt === undefined) throw createValidationError('lastUsedAt 必须是有效时间戳');
    metadata.lastUsedAt = lastUsedAt;
    touched = true;
  }
  if (!touched) throw createValidationError('没有可更新的字段');

  const currentUpdatedAt = Number(row.updated_at) || 0;
  const requestedUpdatedAt = normalizeTimestampMs(patch.updatedAt, 0);
  // 保证服务端 updatedAt 严格递增，避免两端在同步时反复互相覆盖。
  const updatedAt = Math.max(Date.now(), currentUpdatedAt + 1, requestedUpdatedAt);
  metadata.updatedAt = updatedAt;
  metadata.id = row.id;
  metadata.kind = row.kind;
  metadata.createdAt = Number(row.created_at) || 0;
  metadata.hash = row.hash || metadata.hash || '';

  db.prepare('UPDATE assets SET metadata_json = ?, updated_at = ? WHERE id = ?')
    .run(JSON.stringify(metadata), updatedAt, id);
  return mapAssetRow({
    ...row,
    metadata_json: JSON.stringify(metadata),
    updated_at: updatedAt,
  });
}

/**
 * 删除素材元数据与磁盘文件。
 * @param {object} db 数据库连接。
 * @param {{id: string, assetDir: string}} options 删除参数。
 * @returns {boolean} 确实删除时返回 true；不存在时返回 false。
 */
function deleteAsset(db, { id, assetDir }) {
  if (typeof id !== 'string' || !ASSET_ID_PATTERN.test(id)) return false;
  const row = db.prepare('SELECT blob_path, thumb_path FROM assets WHERE id = ?').get(id);
  if (!row) return false;
  db.prepare('DELETE FROM assets WHERE id = ?').run(id);
  for (const storedName of [row.blob_path, row.thumb_path]) {
    const filePath = resolveStoredAssetPath(assetDir, storedName);
    if (!filePath) continue;
    try { fs.unlinkSync(filePath); } catch { /* 已删除或权限问题时忽略。 */ }
  }
  return true;
}

/**
 * 将数据库记录的文件名解析为素材目录内的真实路径。
 * 只接受单层文件名，解析后必须仍在素材目录内，并拒绝符号链接。
 * @param {string} assetDir 素材目录。
 * @param {unknown} storedName 数据库记录的文件名。
 * @returns {string|null} 安全的文件路径；不存在或不安全时返回 null。
 */
function resolveStoredAssetPath(assetDir, storedName) {
  if (typeof storedName !== 'string' || !storedName) return null;
  if (storedName !== path.basename(storedName)) return null;
  if (storedName.includes('/') || storedName.includes('\\') || storedName.includes('..')) return null;
  const baseDir = path.resolve(assetDir);
  const candidate = path.resolve(baseDir, storedName);
  if (path.dirname(candidate) !== baseDir) return null;
  try {
    const stat = fs.lstatSync(candidate);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return candidate;
  } catch {
    return null;
  }
}

/**
 * 读取素材二进制文件信息，用于流式响应。
 * @param {object} db 数据库连接。
 * @param {{id: string, assetDir: string, thumbnail?: boolean}} options 查询参数。
 * @returns {{filePath: string, mimeType: string, sizeBytes: number}|null} 文件信息；不存在时返回 null。
 */
function getAssetFile(db, { id, assetDir, thumbnail = false }) {
  if (typeof id !== 'string' || !ASSET_ID_PATTERN.test(id)) return null;
  const row = db.prepare(`
    SELECT kind, blob_path, thumb_path, mime_type, thumb_mime_type
    FROM assets WHERE id = ?
  `).get(id);
  if (!row || row.kind === 'text') return null;
  const storedName = thumbnail ? row.thumb_path : row.blob_path;
  const filePath = resolveStoredAssetPath(assetDir, storedName);
  if (!filePath) return null;
  const mimeType = (thumbnail ? row.thumb_mime_type : row.mime_type)
    || EXTENSION_MIME_TYPES[path.extname(filePath).slice(1).toLowerCase()]
    || 'application/octet-stream';
  try {
    const stat = fs.statSync(filePath);
    return { filePath, mimeType, sizeBytes: stat.size };
  } catch {
    return null;
  }
}

module.exports = {
  ASSET_KINDS,
  ASSET_SOURCE_KINDS,
  ASSET_ID_PATTERN,
  MAX_BLOB_BYTES,
  MAX_THUMBNAIL_BYTES,
  MAX_TEXT_CHARS,
  normalizeMimeType,
  normalizeAssetId,
  detectMimeFromBuffer,
  initAssetLibrary,
  listAssets,
  getAsset,
  importAsset,
  updateAsset,
  deleteAsset,
  getAssetFile,
  resolveStoredAssetPath,
};
