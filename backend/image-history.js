'use strict';

/**
 * 图片生成历史与产物的服务端读写辅助。
 *
 * 该模块不依赖 HTTP 层和全局单例，数据库与图片目录均通过参数注入，
 * 便于用临时 SQLite 与临时目录做单元测试。
 */

const { randomUUID } = require('crypto');
const fs = require('fs');
const path = require('path');

const IMAGE_TASK_MODES = Object.freeze(['text-to-image', 'image-to-image']);
const IMAGE_TASK_MODE_SET = new Set(IMAGE_TASK_MODES);
const DEFAULT_RETENTION_DAYS = 30;
const DEFAULT_LIST_LIMIT = 50;
const MAX_LIST_LIMIT = 200;
const MAX_ITEM_INDEX = 100000;
const IMAGE_FILE_EXTENSIONS = Object.freeze(['.png', '.jpg', '.jpeg', '.webp']);
const ACTIVE_TASK_STATUSES = new Set(['queued', '排队中', 'processing']);
const TASK_ID_PATTERN = /^[A-Za-z0-9-]+$/;

const MAX_IMPORT_IMAGES = 16;
const MAX_IMPORT_IMAGE_BYTES = 32 * 1024 * 1024;
const MAX_IMPORT_PROMPT_CHARS = 100000;
const MAX_IMPORT_SHORT_FIELD_CHARS = 256;
const MAX_IMPORT_URL_CHARS = 2048;
const IMPORT_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const IMPORT_DATA_URL_PATTERN = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/i;
const IMPORT_OUTPUT_SIZES = new Set(['auto', '512', '1K', '2K', '4K']);

/**
 * 判断模式是否属于图片生成任务（显式排除视频任务）。
 * @param {string} mode 任务模式。
 * @returns {boolean} 图片任务时返回 true。
 */
function isImageTaskMode(mode) {
  return IMAGE_TASK_MODE_SET.has(mode);
}

/**
 * 解析任务保留天数；0 或负数表示永不自动删除。
 * @param {unknown} value 环境变量原始值。
 * @param {number} fallback 未配置或非法时的默认天数。
 * @returns {number} 向下取整的保留天数。
 */
function parseRetentionDays(value, fallback = DEFAULT_RETENTION_DAYS) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.floor(parsed);
}

/**
 * 计算任务到期时间。
 * @param {string} baseIso 任务完成或创建时间。
 * @param {number} retentionDays 保留天数。
 * @returns {string|null} 到期 ISO 时间；永不删除或时间非法时返回 null。
 */
function computeRetentionExpiresAt(baseIso, retentionDays) {
  if (!(retentionDays > 0)) return null;
  const baseMs = Date.parse(baseIso);
  if (!Number.isFinite(baseMs)) return null;
  return new Date(baseMs + retentionDays * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * 归一化分页数量。
 * @param {unknown} value 原始 limit。
 * @returns {number} 1..200 之间的整数，默认 50。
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
 * 解析 task_items.image_data 中记录的本地图片引用。
 * @param {string|null} imageData JSON 数组字符串。
 * @returns {{taskId: string, itemIndex: number, subIndex: number}[]} 仅包含可识别的本地图片引用。
 */
function parseItemImageRefs(imageData) {
  if (!imageData || typeof imageData !== 'string') return [];
  let parsed;
  try {
    parsed = JSON.parse(imageData);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const refs = [];
  for (const entry of parsed) {
    if (typeof entry !== 'string') continue;
    const value = entry.startsWith('URL:') ? entry.slice(4) : entry;
    const match = /^\/api\/flyreq\/images\/([A-Za-z0-9-]+)\/(\d+)\/(\d+)$/.exec(value);
    if (!match) continue;
    refs.push({
      taskId: match[1],
      itemIndex: Number(match[2]),
      subIndex: Number(match[3]),
    });
  }
  return refs;
}

/**
 * 将数据库中的本地图片引用解析为图片目录内的真实文件路径。
 * 只接受由任务 ID、条目序号和子图序号拼出的文件名，拒绝客户端传入的任意路径。
 * @param {string} imageDir 图片根目录。
 * @param {string} taskId 任务 ID。
 * @param {number} itemIndex 条目序号。
 * @param {number} subIndex 子图序号。
 * @returns {string|null} 位于图片目录内的文件路径；不存在或越界时返回 null。
 */
function resolveStoredImagePath(imageDir, taskId, itemIndex, subIndex) {
  if (typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId)) return null;
  if (!Number.isInteger(itemIndex) || itemIndex < 0 || itemIndex > MAX_ITEM_INDEX) return null;
  if (!Number.isInteger(subIndex) || subIndex < 0 || subIndex > MAX_ITEM_INDEX) return null;

  const baseDir = path.resolve(imageDir);
  const baseName = `${taskId}-${itemIndex}-${subIndex}`;
  for (const extension of IMAGE_FILE_EXTENSIONS) {
    const candidate = path.resolve(baseDir, `${baseName}${extension}`);
    if (path.dirname(candidate) !== baseDir) continue;
    try {
      // lstat 不跟随符号链接，避免通过指向目录外的链接绕过路径校验。
      if (fs.lstatSync(candidate).isFile()) return candidate;
    } catch {
      // 文件不存在时继续尝试其他扩展名。
    }
  }
  return null;
}

/**
 * 列出某个任务在图片目录内的全部产物文件。
 * @param {string} imageDir 图片根目录。
 * @param {string} taskId 任务 ID。
 * @returns {string[]} 位于图片目录内的文件绝对路径。
 */
function listTaskImageFiles(imageDir, taskId) {
  if (typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId)) return [];
  let names;
  try {
    names = fs.readdirSync(imageDir);
  } catch {
    return [];
  }
  const baseDir = path.resolve(imageDir);
  const prefix = `${taskId}-`;
  const files = [];
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const candidate = path.resolve(baseDir, name);
    if (path.dirname(candidate) !== baseDir) continue;
    try {
      if (fs.lstatSync(candidate).isFile()) files.push(candidate);
    } catch {
      // 并发删除后的文件直接忽略。
    }
  }
  return files;
}

/**
 * 删除某个任务在图片目录内的全部产物文件。
 * @param {string} imageDir 图片根目录。
 * @param {string} taskId 任务 ID。
 * @returns {{total: number, deleted: number, notFound: number, failed: number}} 删除统计。
 */
function deleteTaskImageFiles(imageDir, taskId) {
  const files = listTaskImageFiles(imageDir, taskId);
  let deleted = 0;
  let notFound = 0;
  let failed = 0;
  for (const filePath of files) {
    try {
      fs.unlinkSync(filePath);
      deleted++;
    } catch (error) {
      if (error && error.code === 'ENOENT') notFound++;
      else failed++;
    }
  }
  return { total: files.length, deleted, notFound, failed };
}

/**
 * 生成图片访问地址。
 * @param {string} taskId 任务 ID。
 * @param {number} itemIndex 条目序号。
 * @param {number} subIndex 子图序号。
 * @returns {string} 新的按任务查询的图片接口地址。
 */
function buildItemImageUrl(taskId, itemIndex, subIndex) {
  return `/api/flyreq/tasks/${encodeURIComponent(taskId)}/items/${itemIndex}/images/${subIndex}`;
}

/**
 * 安全解析 JSON，失败时返回回退值。
 * @param {string|null} value JSON 字符串。
 * @param {unknown} fallback 解析失败时的回退值。
 * @returns {unknown} 解析结果或回退值。
 */
function parseJson(value, fallback = null) {
  if (!value || typeof value !== 'string') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/**
 * 将单条 task_items 记录映射为历史接口条目。
 * @param {object} itemRow 数据库行。
 * @param {string} taskId 所属任务 ID。
 * @param {string} imageDir 图片根目录。
 * @returns {object} 条目状态、错误与可访问图片地址。
 */
function mapTaskItem(itemRow, taskId, imageDir) {
  const seen = new Set();
  const imageUrls = [];
  for (const ref of parseItemImageRefs(itemRow.image_data)) {
    if (ref.taskId !== taskId || ref.itemIndex !== itemRow.item_index) continue;
    if (seen.has(ref.subIndex)) continue;
    if (!resolveStoredImagePath(imageDir, taskId, itemRow.item_index, ref.subIndex)) continue;
    seen.add(ref.subIndex);
    imageUrls.push(buildItemImageUrl(taskId, itemRow.item_index, ref.subIndex));
  }
  return {
    index: itemRow.item_index,
    status: itemRow.status,
    error: itemRow.error || null,
    imageUrl: imageUrls[0] || null,
    imageUrls,
  };
}

/**
 * 将任务与条目数据库行映射为历史接口对象。
 * @param {object} taskRow tasks 表行。
 * @param {object[]} itemRows 该任务的 task_items 行。
 * @param {{imageDir: string}} options 图片目录。
 * @returns {object|null} 图片任务历史对象；非图片任务返回 null。
 */
function mapImageTask(taskRow, itemRows, { imageDir }) {
  if (!taskRow || !isImageTaskMode(taskRow.mode)) return null;
  const request = parseJson(taskRow.request_json, {}) || {};
  const result = parseJson(taskRow.result_json, null) || null;
  const items = (Array.isArray(itemRows) ? itemRows : [])
    .slice()
    .sort((left, right) => left.item_index - right.item_index)
    .map(row => mapTaskItem(row, taskRow.id, imageDir));
  const images = items.flatMap(item => item.imageUrls);

  let status = taskRow.status;
  let error = taskRow.error || null;
  let warning = taskRow.warning || null;

  if (status === 'completed' && images.length === 0) {
    // 数据库仍标记完成但产物已缺失时降级为失败，避免前端渲染一张空卡片。
    status = 'failed';
    error = error || '结果图片不存在或已超过保留期';
  }

  if (status === 'completed' && items.some(item => item.status === 'failed')) {
    const failedErrors = items
      .filter(item => item.status === 'failed')
      .map(item => item.error)
      .filter(Boolean);
    warning = warning || `${items.filter(item => item.status === 'failed').length} 张图片生成失败${failedErrors.length > 0 ? `: ${failedErrors.join('; ')}` : ''}`;
  }

  const sse = result && result.sse
    && Number.isInteger(result.sse.responses)
    && Number.isInteger(result.sse.requests)
    && result.sse.responses >= 1
    && result.sse.requests >= result.sse.responses
    ? { responses: result.sse.responses, requests: result.sse.requests }
    : null;

  return {
    id: taskRow.id,
    status,
    mode: taskRow.mode,
    prompt: typeof request.prompt === 'string' ? request.prompt : '',
    model: typeof request.model === 'string' ? request.model : '',
    protocol: typeof request.protocol === 'string' ? request.protocol : null,
    baseUrl: typeof request.baseUrl === 'string' ? request.baseUrl : null,
    outputSize: request.outputSize || null,
    aspectRatio: request.aspectRatio || null,
    customSize: request.customSize || null,
    temperature: typeof request.temperature === 'number' ? request.temperature : null,
    promptVariants: Array.isArray(request.promptVariants) ? request.promptVariants : [],
    parallelCount: Number.isInteger(request.parallelCount) ? request.parallelCount : items.length,
    createdAt: taskRow.created_at,
    completedAt: taskRow.completed_at || null,
    expiresAt: taskRow.expires_at || null,
    error,
    warning,
    sse,
    items,
    images,
    imageCount: images.length,
  };
}

/**
 * 批量读取任务条目并按任务分组。
 * @param {object} db better-sqlite3 数据库连接。
 * @param {string[]} taskIds 任务 ID 列表。
 * @returns {Map<string, object[]>} taskId 到条目行的映射。
 */
function loadTaskItems(db, taskIds) {
  const grouped = new Map();
  if (!Array.isArray(taskIds) || taskIds.length === 0) return grouped;
  const placeholders = taskIds.map(() => '?').join(',');
  const rows = db.prepare(`
    SELECT task_id, item_index, status, image_data, error, created_at, completed_at
    FROM task_items
    WHERE task_id IN (${placeholders})
    ORDER BY task_id, item_index
  `).all(...taskIds);
  for (const row of rows) {
    if (!grouped.has(row.task_id)) grouped.set(row.task_id, []);
    grouped.get(row.task_id).push(row);
  }
  return grouped;
}

/**
 * 分页查询图片任务历史，默认按创建时间倒序。
 * @param {object} db better-sqlite3 数据库连接。
 * @param {{mode?: string, limit?: unknown, offset?: unknown, imageDir: string}} options 查询参数。
 * @returns {{tasks: object[], total: number, limit: number, offset: number, hasMore: boolean}} 历史分页结果。
 */
function listImageTasks(db, { mode, limit, offset, imageDir }) {
  const normalizedLimit = normalizeListLimit(limit);
  const normalizedOffset = normalizeListOffset(offset);
  const params = [];
  let whereSql;
  if (mode && mode !== 'all') {
    if (!isImageTaskMode(mode)) throw new RangeError(`不支持的图片任务模式: ${mode}`);
    whereSql = 'mode = ?';
    params.push(mode);
  } else {
    whereSql = `mode IN (${IMAGE_TASK_MODES.map(() => '?').join(',')})`;
    params.push(...IMAGE_TASK_MODES);
  }

  const totalRow = db.prepare(`SELECT COUNT(*) AS total FROM tasks WHERE ${whereSql}`).get(...params);
  const rows = db.prepare(`
    SELECT id, status, mode, request_json, result_json, error, warning, created_at, completed_at, expires_at
    FROM tasks
    WHERE ${whereSql}
    ORDER BY created_at DESC, id DESC
    LIMIT ? OFFSET ?
  `).all(...params, normalizedLimit, normalizedOffset);
  const itemsByTask = loadTaskItems(db, rows.map(row => row.id));
  const tasks = rows
    .map(row => mapImageTask(row, itemsByTask.get(row.id) || [], { imageDir }))
    .filter(Boolean);
  const total = Number(totalRow?.total) || 0;
  return {
    tasks,
    total,
    limit: normalizedLimit,
    offset: normalizedOffset,
    hasMore: normalizedOffset + rows.length < total,
  };
}

/**
 * 读取单个图片任务历史对象。
 * @param {object} db better-sqlite3 数据库连接。
 * @param {string} taskId 任务 ID。
 * @param {string} imageDir 图片根目录。
 * @returns {object|null} 图片任务历史对象；不存在或非图片任务返回 null。
 */
function getImageTask(db, taskId, imageDir) {
  if (typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId)) return null;
  const row = db.prepare(`
    SELECT id, status, mode, request_json, result_json, error, warning, created_at, completed_at, expires_at
    FROM tasks
    WHERE id = ? AND mode IN (?, ?)
  `).get(taskId, ...IMAGE_TASK_MODES);
  if (!row) return null;
  return mapImageTask(row, loadTaskItems(db, [taskId]).get(taskId) || [], { imageDir });
}

/**
 * 删除单个任务的数据库记录（仅 tasks 与 task_items）。
 * @param {object} db better-sqlite3 数据库连接。
 * @param {string} taskId 任务 ID。
 * @returns {boolean} 确实删除了 tasks 行时返回 true。
 */
function deleteImageTaskRecord(db, taskId) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM task_items WHERE task_id = ?').run(taskId);
    const changes = db.prepare('DELETE FROM tasks WHERE id = ?').run(taskId).changes;
    db.exec('COMMIT');
    return changes > 0;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* 事务可能已由 SQLite 自动回滚。 */ }
    throw error;
  }
}

/**
 * 批量清空图片任务历史；视频任务与进行中的任务不会被删除。
 * @param {object} db better-sqlite3 数据库连接。
 * @param {{scope: string, imageDir: string}} options scope 为 all 或具体图片模式。
 * @returns {{deleted: number, skipped: number, failed: number, filesDeleted: number}} 清理统计。
 */
function clearImageTasks(db, { scope, imageDir }) {
  if (scope !== 'all' && !isImageTaskMode(scope)) {
    throw new RangeError(`不支持的清空范围: ${scope}`);
  }
  const modeSql = scope === 'all'
    ? `mode IN (${IMAGE_TASK_MODES.map(() => '?').join(',')})`
    : 'mode = ?';
  const params = scope === 'all' ? [...IMAGE_TASK_MODES] : [scope];
  const rows = db.prepare(`SELECT id, status FROM tasks WHERE ${modeSql}`).all(...params);

  let deleted = 0;
  let skipped = 0;
  let failed = 0;
  let filesDeleted = 0;
  for (const row of rows) {
    if (ACTIVE_TASK_STATUSES.has(row.status)) {
      skipped++;
      continue;
    }
    try {
      const fileResult = deleteTaskImageFiles(imageDir, row.id);
      filesDeleted += fileResult.deleted;
      if (deleteImageTaskRecord(db, row.id)) deleted++;
    } catch {
      failed++;
    }
  }
  return { deleted, skipped, failed, filesDeleted };
}

/**
 * 创建导入接口使用的 400 校验错误，交由 HTTP 层统一转换。
 * @param {string} message 面向调用方的错误说明。
 * @returns {Error} 带 statusCode 的错误对象。
 */
function createImportValidationError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

/**
 * 将本地任务 ID 归一化为服务端可安全落盘的任务 ID。
 * 只接受标准 UUID；其余情况生成新的 UUID，避免任何路径分隔符进入文件名。
 * @param {unknown} value 客户端提交的任务 ID。
 * @returns {string} 小写 UUID。
 */
function normalizeImportTaskId(value) {
  if (typeof value === 'string' && IMPORT_UUID_PATTERN.test(value.trim())) {
    return value.trim().toLowerCase();
  }
  return randomUUID();
}

/**
 * 读取可选的短文本字段，非字符串与空值统一视为未提供。
 * @param {unknown} value 原始字段值。
 * @param {number} maxChars 最大保留字符数。
 * @returns {string|null} 去空白后的字段值。
 */
function normalizeImportOptionalString(value, maxChars) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxChars) : null;
}

/**
 * 归一化导入任务的输出分辨率档位。
 * @param {unknown} value 原始档位。
 * @returns {string|null} 受支持的档位；未知值返回 null。
 */
function normalizeImportOutputSize(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return null;
  const normalized = raw.toLowerCase() === 'auto' ? 'auto' : raw.toUpperCase();
  return IMPORT_OUTPUT_SIZES.has(normalized) ? normalized : null;
}

/**
 * 归一化导入任务的时间字段；无法解析时回退到备用时间。
 * @param {unknown} value 原始 ISO 时间。
 * @param {string} fallback 备用 ISO 时间。
 * @returns {string} 标准化后的 ISO 时间。
 */
function normalizeImportIso(value, fallback) {
  if (typeof value !== 'string' || !value.trim()) return fallback;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return fallback;
  return new Date(parsed).toISOString();
}

/**
 * 根据文件头识别图片真实格式，防止 data URL 伪造 MIME 类型。
 * @param {Buffer} buffer 图片二进制数据。
 * @returns {string|null} 识别出的 MIME 类型；不支持时返回 null。
 */
function detectImageMimeFromBuffer(buffer) {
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
  return null;
}

/**
 * 将受支持的图片 MIME 转换为现有落盘规则使用的扩展名。
 * @param {string} mimeType 图片 MIME 类型。
 * @returns {string} 文件扩展名（不含点）。
 */
function getImportImageExtension(mimeType) {
  if (mimeType === 'image/jpeg') return 'jpg';
  if (mimeType === 'image/webp') return 'webp';
  return 'png';
}

/**
 * 严格解码导入图片的 base64 data URL，并校验大小与真实格式。
 * @param {unknown} value 客户端提交的 data URL。
 * @param {number} index 图片序号，用于生成错误说明。
 * @returns {{buffer: Buffer, mimeType: string, extension: string}} 解码后的图片。
 */
function decodeImportImageDataUrl(value, index) {
  if (typeof value !== 'string') {
    throw createImportValidationError(`images[${index}] 必须是 data URL 字符串`);
  }
  const match = IMPORT_DATA_URL_PATTERN.exec(value.trim());
  if (!match) {
    throw createImportValidationError(`images[${index}] 必须是以 base64 编码的 PNG/JPEG/WebP data URL`);
  }
  const mimeType = match[1].toLowerCase();
  const encoded = match[2];
  if (encoded.length === 0 || encoded.length % 4 !== 0) {
    throw createImportValidationError(`images[${index}] 的 base64 数据无效`);
  }
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0;
  const byteLength = (encoded.length / 4) * 3 - padding;
  if (byteLength <= 0 || byteLength > MAX_IMPORT_IMAGE_BYTES) {
    throw createImportValidationError(`images[${index}] 大小无效或超过单张图片上限`);
  }
  const buffer = Buffer.from(encoded, 'base64');
  if (buffer.length !== byteLength) {
    throw createImportValidationError(`images[${index}] 的 base64 数据无效`);
  }
  if (detectImageMimeFromBuffer(buffer) !== mimeType) {
    throw createImportValidationError(`images[${index}] 内容与声明的图片格式不一致`);
  }
  return { buffer, mimeType, extension: getImportImageExtension(mimeType) };
}

/**
 * 导入一条浏览器本地已完成任务及其图片产物。
 *
 * - 任务 ID 必须是 UUID 才复用，否则生成新 UUID（响应返回实际 ID）。
 * - 已存在的任务直接返回 skipped，不重复写文件或数据库。
 * - 图片文件名与 task_items.image_data 完全复用现有成功任务规则。
 *
 * @param {object} db better-sqlite3 或 node:sqlite 数据库连接。
 * @param {{task: unknown, imageDir: string, retentionDays?: number}} options 导入参数。
 * @returns {{ok: true, id: string, images?: number, skipped?: true}} 导入结果。
 */
function importImageTask(db, { task, imageDir, retentionDays = DEFAULT_RETENTION_DAYS }) {
  if (!task || typeof task !== 'object' || Array.isArray(task)) {
    throw createImportValidationError('task 必须是对象');
  }
  if (!isImageTaskMode(task.mode)) {
    throw createImportValidationError('mode 必须是 text-to-image 或 image-to-image');
  }
  if (typeof task.prompt !== 'string' || task.prompt.length > MAX_IMPORT_PROMPT_CHARS) {
    throw createImportValidationError('prompt 必须是字符串且长度不能超过限制');
  }
  if (!Array.isArray(task.images) || task.images.length < 1 || task.images.length > MAX_IMPORT_IMAGES) {
    throw createImportValidationError(`images 必须是 1-${MAX_IMPORT_IMAGES} 项的数组`);
  }
  if (typeof imageDir !== 'string' || !imageDir) {
    throw new Error('imageDir 无效');
  }

  const taskId = normalizeImportTaskId(task.id);
  if (db.prepare('SELECT id FROM tasks WHERE id = ?').get(taskId)) {
    return { ok: true, id: taskId, skipped: true };
  }

  const decodedImages = task.images.map((value, index) => decodeImportImageDataUrl(value, index));
  const now = new Date().toISOString();
  const createdAt = normalizeImportIso(task.createdAt, now);
  const completedAt = normalizeImportIso(task.completedAt, createdAt);
  const expiresAt = computeRetentionExpiresAt(completedAt, retentionDays);
  const imageRefs = decodedImages.map((_, index) => `URL:/api/flyreq/images/${taskId}/${index}/0`);
  const requestJson = {
    mode: task.mode,
    source: 'local-import',
    protocol: normalizeImportOptionalString(task.protocol, MAX_IMPORT_SHORT_FIELD_CHARS),
    baseUrl: normalizeImportOptionalString(task.baseUrl, MAX_IMPORT_URL_CHARS),
    prompt: task.prompt,
    outputSize: normalizeImportOutputSize(task.outputSize),
    customSize: normalizeImportOptionalString(task.customSize, MAX_IMPORT_SHORT_FIELD_CHARS),
    customSizeAlignMultiple: true,
    aspectRatio: normalizeImportOptionalString(task.aspectRatio, MAX_IMPORT_SHORT_FIELD_CHARS),
    temperature: typeof task.temperature === 'number' && Number.isFinite(task.temperature)
      && task.temperature >= 0 && task.temperature <= 2
      ? task.temperature
      : null,
    model: normalizeImportOptionalString(task.model, MAX_IMPORT_SHORT_FIELD_CHARS) || '',
    streamImages: false,
    parallelCount: decodedImages.length,
    promptVariants: [],
    images: [],
  };
  const resultJson = { images: imageRefs };

  const resolvedImageDir = path.resolve(imageDir);
  fs.mkdirSync(resolvedImageDir, { recursive: true });
  const createdFiles = [];
  try {
    for (let index = 0; index < decodedImages.length; index++) {
      const fileName = `${taskId}-${index}-0.${decodedImages[index].extension}`;
      const filePath = path.resolve(resolvedImageDir, fileName);
      if (path.dirname(filePath) !== resolvedImageDir) {
        throw new Error('图片文件路径校验失败');
      }
      // 先登记再写入，确保写入中途失败时也能清理残留文件。
      createdFiles.push(filePath);
      fs.writeFileSync(filePath, decodedImages[index].buffer);
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare(`
        INSERT INTO tasks (id, status, mode, request_json, result_json, error, warning, created_at, completed_at, expires_at)
        VALUES (?, 'completed', ?, ?, ?, NULL, NULL, ?, ?, ?)
      `).run(taskId, task.mode, JSON.stringify(requestJson), JSON.stringify(resultJson), createdAt, completedAt, expiresAt);
      const insertItem = db.prepare(`
        INSERT INTO task_items (task_id, item_index, status, image_data, error, created_at, completed_at)
        VALUES (?, ?, 'completed', ?, NULL, ?, ?)
      `);
      for (let index = 0; index < imageRefs.length; index++) {
        insertItem.run(taskId, index, JSON.stringify([imageRefs[index]]), createdAt, completedAt);
      }
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* 事务可能已由 SQLite 自动回滚。 */ }
      throw error;
    }

    return { ok: true, id: taskId, images: decodedImages.length };
  } catch (error) {
    // 并发导入同一任务时，另一请求可能已提交成功；此时保留文件并返回 skipped。
    if (db.prepare('SELECT id FROM tasks WHERE id = ?').get(taskId)) {
      return { ok: true, id: taskId, skipped: true };
    }
    for (const filePath of createdFiles) {
      try { fs.unlinkSync(filePath); } catch { /* 清理失败不覆盖原始错误。 */ }
    }
    throw error;
  }
}

module.exports = {
  IMAGE_TASK_MODES,
  DEFAULT_RETENTION_DAYS,
  DEFAULT_LIST_LIMIT,
  MAX_LIST_LIMIT,
  isImageTaskMode,
  parseRetentionDays,
  computeRetentionExpiresAt,
  normalizeListLimit,
  normalizeListOffset,
  parseItemImageRefs,
  resolveStoredImagePath,
  listTaskImageFiles,
  deleteTaskImageFiles,
  mapImageTask,
  listImageTasks,
  getImageTask,
  deleteImageTaskRecord,
  clearImageTasks,
  importImageTask,
};
