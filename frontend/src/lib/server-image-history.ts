import type { AspectRatio, Mode, OutputSize, StoredJob } from '@/lib/job-store';

/** 服务端图片任务的状态集合（与后端 tasks.status 对齐）。 */
export type ServerImageTaskStatus = 'queued' | '排队中' | 'processing' | 'completed' | 'failed' | 'expired';

export interface ServerImageHistoryItem {
  index: number;
  status: string;
  error?: string | null;
  imageUrl?: string | null;
  imageUrls?: string[];
}

export interface ServerImageHistoryTask {
  id: string;
  status: ServerImageTaskStatus;
  mode: 'text-to-image' | 'image-to-image';
  prompt: string;
  model?: string;
  protocol?: string | null;
  baseUrl?: string | null;
  outputSize?: string | null;
  aspectRatio?: string | null;
  customSize?: string | null;
  temperature?: number | null;
  promptVariants?: string[];
  parallelCount?: number;
  createdAt?: string;
  completedAt?: string | null;
  expiresAt?: string | null;
  error?: string | null;
  warning?: string | null;
  sse?: { responses: number; requests: number } | null;
  items?: ServerImageHistoryItem[];
  images?: string[];
  imageCount?: number;
}

interface ServerImageHistoryResponse {
  tasks?: ServerImageHistoryTask[];
  hasMore?: boolean;
}

export type ServerHistoryClearScope = 'all' | 'text-to-image' | 'image-to-image';

const SERVER_HISTORY_PAGE_SIZE = 200;
const SERVER_HISTORY_MAX_PAGES = 25;
const SERVER_OUTPUT_SIZES: OutputSize[] = ['auto', '512', '1K', '2K', '4K'];
const SERVER_ASPECT_RATIOS: AspectRatio[] = [
  'auto', '1:1', '1:2', '1:4', '1:8', '2:1', '2:3', '3:2', '3:4', '4:1', '4:3', '4:5', '5:4',
  '8:1', '9:16', '9:19.5', '9:20', '16:9', '19.5:9', '20:9', '21:9',
];

/**
 * 只接受服务端返回的本站图片接口地址，避免把任意 URL 当成图片引用。
 * @param url 服务端图片地址。
 * @returns 可安全写入 StoredJob 的 URL: 引用；非法时返回 null。
 */
function normalizeServerImageRef(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  if (!url.startsWith('/api/flyreq/tasks/')) return null;
  return `URL:${url}`;
}

/**
 * 收集服务端任务的全部图片引用，优先使用任务级 images，回退到条目级 imageUrls。
 * @param task 服务端图片任务。
 * @returns 去重后的 URL: 图片引用列表。
 */
export function collectServerTaskImageRefs(task: ServerImageHistoryTask): string[] {
  const candidates: unknown[] = [];
  if (Array.isArray(task.images)) candidates.push(...task.images);
  if (Array.isArray(task.items)) {
    for (const item of task.items) {
      const imageUrls = Array.isArray(item?.imageUrls) ? item.imageUrls : [item?.imageUrl];
      candidates.push(...imageUrls);
    }
  }
  const refs: string[] = [];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    const ref = normalizeServerImageRef(candidate);
    if (!ref || seen.has(ref)) continue;
    seen.add(ref);
    refs.push(ref);
  }
  return refs;
}

/**
 * 将服务端图片任务映射为工作台现有的 StoredJob 结构。
 * @param task 服务端图片任务。
 * @returns 可复用历史卡片渲染的任务；数据非法时返回 null。
 */
export function mapServerImageTaskToStoredJob(task: ServerImageHistoryTask): StoredJob | null {
  if (!task || typeof task.id !== 'string' || !task.id) return null;
  if (task.mode !== 'text-to-image' && task.mode !== 'image-to-image') return null;

  const images = collectServerTaskImageRefs(task);
  const status: StoredJob['status'] = task.status === 'completed'
    ? 'completed'
    : task.status === 'processing'
      ? 'processing'
      : task.status === 'queued' || task.status === '排队中'
        ? '排队中'
        : 'failed';

  const failedItemErrors = (task.items || [])
    .filter(item => item.status === 'failed' && item.error)
    .map(item => item.error as string);
  const error = task.error || (status === 'failed' ? failedItemErrors.join('; ') || null : null);
  const outputSize = SERVER_OUTPUT_SIZES.includes(task.outputSize as OutputSize)
    ? task.outputSize as OutputSize
    : 'auto';
  const aspectRatio = SERVER_ASPECT_RATIOS.includes(task.aspectRatio as AspectRatio)
    ? task.aspectRatio as AspectRatio
    : 'auto';
  const createdAt = task.createdAt || new Date().toISOString();

  return {
    id: task.id,
    status,
    mode: task.mode as Mode,
    prompt: task.prompt || '',
    output_size: outputSize,
    custom_size: task.customSize || undefined,
    temperature: typeof task.temperature === 'number' ? task.temperature : 1,
    aspect_ratio: aspectRatio,
    model: task.model || '',
    remoteModelId: task.model || undefined,
    created_at: createdAt,
    completed_at: task.completedAt || undefined,
    error: error || undefined,
    warning: task.warning || undefined,
    terminal: status === 'failed',
    images: images.length > 0 ? images : undefined,
    imageData: images[0],
    parallelCount: Number.isInteger(task.parallelCount) && (task.parallelCount as number) > 0
      ? task.parallelCount
      : Math.max(1, task.items?.length || 1),
    promptVariants: Array.isArray(task.promptVariants) && task.promptVariants.length > 0
      ? task.promptVariants
      : undefined,
    sseResponses: task.sse?.responses,
    sseRequests: task.sse?.requests,
    serverTaskId: task.id,
    serverTaskAcked: status === 'completed',
    serverHistory: true,
  };
}

/**
 * 将服务端历史按任务 ID 去重合并到本地任务列表；本地已有的任务保持原样。
 * @param localJobs 当前本地任务列表。
 * @param serverTasks 服务端返回的图片任务列表。
 * @returns 合并后的任务列表与新增的服务端任务 ID。
 */
export function mergeServerImageHistory(
  localJobs: StoredJob[],
  serverTasks: ServerImageHistoryTask[],
): { jobs: StoredJob[]; addedIds: string[] } {
  const knownTaskIds = new Set<string>();
  for (const job of localJobs) {
    knownTaskIds.add(job.id);
    if (job.serverTaskId) knownTaskIds.add(job.serverTaskId);
  }

  const additions: StoredJob[] = [];
  const addedIds: string[] = [];
  for (const task of serverTasks) {
    if (!task || knownTaskIds.has(task.id)) continue;
    const job = mapServerImageTaskToStoredJob(task);
    if (!job) continue;
    knownTaskIds.add(task.id);
    additions.push(job);
    addedIds.push(job.id);
  }

  return {
    jobs: additions.length > 0 ? [...localJobs, ...additions] : localJobs,
    addedIds,
  };
}

/**
 * 从服务端分页拉取图片任务历史。
 * @returns 最多 25 页、每页 200 条的服务端任务列表。
 */
export async function fetchServerImageHistory(): Promise<ServerImageHistoryTask[]> {
  const tasks: ServerImageHistoryTask[] = [];
  let offset = 0;
  for (let page = 0; page < SERVER_HISTORY_MAX_PAGES; page++) {
    const params = new URLSearchParams({
      limit: String(SERVER_HISTORY_PAGE_SIZE),
      offset: String(offset),
      mode: 'all',
    });
    const response = await fetch(`/api/flyreq/tasks?${params.toString()}`, { cache: 'no-store' });
    if (!response.ok) {
      throw new Error(`服务端历史加载失败: HTTP ${response.status}`);
    }
    const data = await response.json() as ServerImageHistoryResponse;
    const pageTasks = Array.isArray(data?.tasks) ? data.tasks : [];
    tasks.push(...pageTasks);
    if (!data?.hasMore || pageTasks.length === 0) break;
    offset += pageTasks.length;
  }
  return tasks;
}

/**
 * 读取接口错误信息。
 * @param response 失败的响应。
 * @returns 可直接展示给用户的错误文本。
 */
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
 * 删除服务端单条图片任务及其产物。
 * @param taskId 服务端任务 ID。
 * @returns 已删除或服务端已不存在时返回 { ok: true }。
 */
export async function deleteServerImageTask(taskId: string): Promise<{ ok: true; alreadyGone?: boolean }> {
  const response = await fetch(`/api/flyreq/tasks/${encodeURIComponent(taskId)}`, {
    method: 'DELETE',
    cache: 'no-store',
  });
  if (response.ok || response.status === 404) {
    return { ok: true, alreadyGone: response.status === 404 };
  }
  throw new Error(await readServerErrorMessage(response));
}

/**
 * 按范围清空服务端图片任务历史；后端不会删除视频任务与进行中的任务。
 * @param scope 清空范围。
 * @returns 服务端删除统计。
 */
export async function clearServerImageTasks(scope: ServerHistoryClearScope): Promise<{
  deleted: number;
  skipped: number;
  failed: number;
}> {
  const response = await fetch('/api/flyreq/tasks/clear', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    cache: 'no-store',
    body: JSON.stringify({ scope }),
  });
  if (!response.ok) {
    throw new Error(await readServerErrorMessage(response));
  }
  const data = await response.json() as { deleted?: number; skipped?: number; failed?: number };
  return {
    deleted: Number(data?.deleted) || 0,
    skipped: Number(data?.skipped) || 0,
    failed: Number(data?.failed) || 0,
  };
}
