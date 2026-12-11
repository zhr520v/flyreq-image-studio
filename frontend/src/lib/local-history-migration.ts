import { getStoredBlob, parseStoredBlobRef } from '@/lib/image-downloader';
import type { StoredJob } from '@/lib/job-store';

/**
 * 将浏览器本地已完成任务一次性导入服务端历史。
 *
 * 该模块只负责挑选缺失任务、把本地图片引用转换为 data URL 并逐条上传；
 * 服务端按任务 ID 去重，因此重复执行不会产生重复历史。
 */

export const LOCAL_HISTORY_IMPORT_ENDPOINT = '/api/flyreq/tasks/import-history';

const MAX_IMPORT_IMAGES = 16;
const SERVER_IMAGE_PATH_PREFIX = '/api/flyreq/';
const SUPPORTED_MIME_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const DATA_URL_PATTERN = /^data:image\/(png|jpe?g|webp);base64,([A-Za-z0-9+/]+={0,2})$/i;

export interface LocalHistoryMigrationServerTask {
  id: string;
}

export interface LocalHistoryMigrationResult {
  /** 已成功写入服务端的本地任务。 */
  uploaded: Array<{ localId: string; serverId: string; images: number }>;
  /** 服务端已存在、无需重复写入的任务。 */
  alreadyPresent: Array<{ localId: string; serverId: string }>;
  /** 因本地数据不完整或不支持而跳过的任务。 */
  skipped: Array<{ localId: string; reason: string }>;
  /** 上传请求失败的任务；本地记录保持不变。 */
  failed: Array<{ localId: string; error: string }>;
}

export interface LocalHistoryMigrationOptions {
  /** 测试注入；默认使用全局 fetch。 */
  fetchImpl?: typeof fetch;
  /** 上传成功（或服务端已存在）后回写本地任务的 serverTaskId/serverHistory。 */
  onUploaded?: (localJobId: string, serverTaskId: string) => void;
  /** 非阻断告警输出；默认 console.warn。 */
  warn?: (message: string, detail?: unknown) => void;
}

function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeSupportedMime(value: string): string | null {
  const normalized = value.trim().toLowerCase();
  if (normalized === 'image/jpg') return 'image/jpeg';
  return SUPPORTED_MIME_TYPES.has(normalized) ? normalized : null;
}

/**
 * 根据文件头识别图片真实格式，避免把空 Blob 或非图片数据上传到服务端。
 * @param bytes 图片二进制数据。
 * @returns 受支持的 MIME 类型；无法识别时返回 null。
 */
function detectImageMime(bytes: Uint8Array): string | null {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (bytes.length >= 12
    && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF'
    && String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let index = 0; index < bytes.length; index++) {
    binary += String.fromCharCode(bytes[index]);
  }
  return btoa(binary);
}

/**
 * 读取 Blob 的二进制内容；旧浏览器的 Blob 没有 arrayBuffer() 时回退到 FileReader。
 * @param blob 本地图片数据。
 * @returns 图片字节。
 */
async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === 'function') {
    return new Uint8Array(await blob.arrayBuffer());
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
    reader.onerror = () => reject(reader.error || new Error('读取本地图片失败'));
    reader.readAsArrayBuffer(blob);
  });
}

/**
 * 将 Blob 转换为服务端接受的 PNG/JPEG/WebP data URL。
 * @param blob 本地图片数据。
 * @returns base64 data URL。
 */
async function blobToDataUrl(blob: Blob): Promise<string> {
  const bytes = await readBlobBytes(blob);
  const mime = detectImageMime(bytes) || normalizeSupportedMime(blob.type);
  if (!mime) throw new Error('本地图片格式不受支持');
  return `data:${mime};base64,${bytesToBase64(bytes)}`;
}

/**
 * 归一化已经在内存中的 data URL；只接受服务端支持的图片格式。
 * @param ref 本地任务中的图片引用。
 * @returns 标准化后的 data URL；不是合法图片 data URL 时返回 null。
 */
function normalizeDataUrl(ref: string): string | null {
  const match = DATA_URL_PATTERN.exec(ref.trim());
  if (!match) return null;
  const subtype = match[1].toLowerCase();
  const mime = subtype === 'jpg' ? 'image/jpeg' : `image/${subtype}`;
  return `data:${mime};base64,${match[2]}`;
}

async function fetchImageAsDataUrl(url: string, fetchImpl: typeof fetch): Promise<string> {
  const response = await fetchImpl(url, { cache: 'no-store' });
  if (!response.ok) throw new Error(`图片读取失败: HTTP ${response.status}`);
  return blobToDataUrl(await response.blob());
}

/**
 * 解析单张本地图片引用为上传用的 data URL。
 * 支持 data URL、IndexedDB Blob、当前会话 blob URL，以及本站历史图片地址。
 * @param job 所属本地任务。
 * @param ref 本地图片引用。
 * @param index 图片在任务中的序号，用于回退读取 IndexedDB 中的同名 Blob。
 * @param fetchImpl fetch 实现。
 * @returns base64 data URL。
 */
async function resolveImageRef(
  job: StoredJob,
  ref: string,
  index: number,
  fetchImpl: typeof fetch,
): Promise<string> {
  if (ref.startsWith('data:')) {
    const normalized = normalizeDataUrl(ref);
    if (!normalized) throw new Error('本地图片 data URL 格式无效');
    return normalized;
  }

  if (ref.startsWith('IDB:')) {
    const parsed = parseStoredBlobRef(ref);
    if (!parsed) throw new Error('本地图片索引无效');
    const blob = await getStoredBlob(parsed.jobId, parsed.imageIndex);
    if (!blob) throw new Error('IndexedDB 中找不到对应图片');
    return blobToDataUrl(blob);
  }

  if (ref.startsWith('blob:')) {
    // 旧版本可能把 blob: URL 直接持久化；刷新后 URL 失效，但 Blob 仍按任务序号存在 IndexedDB。
    const stored = await getStoredBlob(job.id, index);
    if (stored) return blobToDataUrl(stored);
    return fetchImageAsDataUrl(ref, fetchImpl);
  }

  if (ref.startsWith('URL:')) {
    const url = ref.slice(4);
    // 只允许读取本站图片接口，避免把任意远程地址当成历史产物上传。
    if (!url.startsWith(SERVER_IMAGE_PATH_PREFIX)) {
      throw new Error(`不支持的本地图片地址（任务 ${job.id}）`);
    }
    return fetchImageAsDataUrl(url, fetchImpl);
  }

  throw new Error('不支持的本地图片引用');
}

/**
 * 收集任务全部可上传图片；任意一张无法解析时整体跳过，避免上传残缺历史。
 * @param job 本地任务。
 * @param fetchImpl fetch 实现。
 * @returns 图片 data URL 列表。
 */
async function collectImportImages(job: StoredJob, fetchImpl: typeof fetch): Promise<string[]> {
  const refs = job.images && job.images.length > 0
    ? job.images
    : job.imageData
      ? [job.imageData]
      : [];
  if (refs.length === 0) throw new Error('没有可导入的本地图片');
  if (refs.length > MAX_IMPORT_IMAGES) throw new Error(`图片数量超过 ${MAX_IMPORT_IMAGES} 张上限`);

  const images: string[] = [];
  for (let index = 0; index < refs.length; index++) {
    const ref = refs[index];
    if (typeof ref !== 'string' || !ref) throw new Error('本地图片引用无效');
    images.push(await resolveImageRef(job, ref, index, fetchImpl));
  }
  return images;
}

async function readServerErrorMessage(response: Response): Promise<string> {
  try {
    const data = await response.json() as { error?: unknown };
    if (typeof data?.error === 'string' && data.error) return data.error;
  } catch {
    // 响应不是 JSON 时使用状态码。
  }
  return `HTTP ${response.status}`;
}

/**
 * 把本地已完成任务逐条导入服务端历史。
 *
 * - 只处理 completed 且带本地图片的 text-to-image / image-to-image 任务。
 * - 服务端已有任务（按任务 ID 或本地 serverTaskId 匹配）直接跳过。
 * - 上传顺序执行，单条失败只记录告警，不阻塞后续任务，也不删除本地数据。
 *
 * @param jobs 当前本地任务（应已加载 IndexedDB 图片引用）。
 * @param serverTasks 服务端已有历史任务。
 * @param options 可选实现注入与成功回调。
 * @returns 上传、跳过与失败统计。
 */
export async function migrateLocalHistoryToServer(
  jobs: StoredJob[],
  serverTasks: LocalHistoryMigrationServerTask[],
  options: LocalHistoryMigrationOptions = {},
): Promise<LocalHistoryMigrationResult> {
  const fetchImpl = options.fetchImpl ?? ((input: RequestInfo | URL, init?: RequestInit) => fetch(input, init));
  const warn = options.warn ?? ((message: string, detail?: unknown) => console.warn(message, detail));
  const knownServerTaskIds = new Set<string>();
  for (const task of serverTasks) {
    if (task && typeof task.id === 'string' && task.id) knownServerTaskIds.add(task.id);
  }

  const result: LocalHistoryMigrationResult = {
    uploaded: [],
    alreadyPresent: [],
    skipped: [],
    failed: [],
  };

  for (const job of jobs) {
    if (job.serverHistory) continue;
    if (job.status !== 'completed') continue;
    if (job.mode !== 'text-to-image' && job.mode !== 'image-to-image') continue;

    const targetId = (job.serverTaskId || job.id || '').trim();
    if (!targetId) {
      result.skipped.push({ localId: job.id, reason: '缺少任务 ID' });
      continue;
    }
    if (knownServerTaskIds.has(targetId) || knownServerTaskIds.has(job.id)) continue;

    let images: string[];
    try {
      images = await collectImportImages(job, fetchImpl);
    } catch (error) {
      const reason = getErrorMessage(error);
      result.skipped.push({ localId: job.id, reason });
      warn('[local-history-migration] 跳过无法读取图片的本地任务', { jobId: job.id, error: reason });
      continue;
    }

    const payload = {
      task: {
        id: targetId,
        mode: job.mode,
        prompt: job.prompt || '',
        model: job.remoteModelId || job.model || '',
        outputSize: job.output_size,
        aspectRatio: job.aspect_ratio,
        customSize: job.custom_size,
        temperature: job.temperature,
        createdAt: job.created_at,
        completedAt: job.completed_at || job.created_at,
        images,
      },
    };

    try {
      const response = await fetchImpl(LOCAL_HISTORY_IMPORT_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        cache: 'no-store',
        body: JSON.stringify(payload),
      });
      if (!response.ok) throw new Error(await readServerErrorMessage(response));
      const data = await response.json().catch(() => null) as {
        id?: unknown;
        images?: unknown;
        skipped?: unknown;
      } | null;
      const serverId = typeof data?.id === 'string' && data.id ? data.id : targetId;
      knownServerTaskIds.add(targetId);
      knownServerTaskIds.add(serverId);
      try {
        options.onUploaded?.(job.id, serverId);
      } catch (callbackError) {
        warn('[local-history-migration] 回写本地任务状态失败', {
          jobId: job.id,
          error: getErrorMessage(callbackError),
        });
      }
      if (data?.skipped === true) {
        result.alreadyPresent.push({ localId: job.id, serverId });
      } else {
        result.uploaded.push({
          localId: job.id,
          serverId,
          images: typeof data?.images === 'number' ? data.images : images.length,
        });
      }
    } catch (error) {
      const message = getErrorMessage(error);
      result.failed.push({ localId: job.id, error: message });
      warn('[local-history-migration] 本地任务上传失败', { jobId: job.id, error: message });
    }
  }

  return result;
}
