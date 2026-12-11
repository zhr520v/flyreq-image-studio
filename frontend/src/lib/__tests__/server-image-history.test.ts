import { describe, expect, it } from 'vitest';
import {
  collectServerTaskImageRefs,
  mapServerImageTaskToStoredJob,
  mergeServerImageHistory,
  type ServerImageHistoryTask,
} from '@/lib/server-image-history';
import type { StoredJob } from '@/lib/job-store';

function buildTask(overrides: Partial<ServerImageHistoryTask> = {}): ServerImageHistoryTask {
  return {
    id: 'server-task-1',
    status: 'completed',
    mode: 'text-to-image',
    prompt: '一只在雪地里的猫',
    model: 'seedream-5.0-pro',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:8080',
    outputSize: '2K',
    aspectRatio: '1:1',
    temperature: 1,
    parallelCount: 1,
    createdAt: '2026-12-11T10:00:00.000Z',
    completedAt: '2026-12-11T10:01:00.000Z',
    items: [{
      index: 0,
      status: 'completed',
      imageUrl: '/api/flyreq/tasks/server-task-1/items/0/images/0',
      imageUrls: ['/api/flyreq/tasks/server-task-1/items/0/images/0'],
    }],
    images: ['/api/flyreq/tasks/server-task-1/items/0/images/0'],
    ...overrides,
  };
}

describe('server-image-history', () => {
  it('把服务端完成任务映射为现有 StoredJob 结构并使用服务端图片 URL', () => {
    const job = mapServerImageTaskToStoredJob(buildTask());
    expect(job).not.toBeNull();
    expect(job).toMatchObject({
      id: 'server-task-1',
      status: 'completed',
      mode: 'text-to-image',
      prompt: '一只在雪地里的猫',
      model: 'seedream-5.0-pro',
      remoteModelId: 'seedream-5.0-pro',
      output_size: '2K',
      aspect_ratio: '1:1',
      serverTaskId: 'server-task-1',
      serverHistory: true,
      images: ['URL:/api/flyreq/tasks/server-task-1/items/0/images/0'],
    });
  });

  it('只接受本站任务图片地址并去重', () => {
    const refs = collectServerTaskImageRefs(buildTask({
      images: [
        '/api/flyreq/tasks/server-task-1/items/0/images/0',
        'https://evil.example.com/a.png',
        'javascript:alert(1)',
        '/api/flyreq/tasks/server-task-1/items/1/images/0',
      ],
      items: [
        { index: 0, status: 'completed', imageUrls: ['/api/flyreq/tasks/server-task-1/items/0/images/0'] },
        { index: 1, status: 'completed', imageUrl: '/api/flyreq/tasks/server-task-1/items/1/images/0' },
      ],
    }));
    expect(refs).toEqual([
      'URL:/api/flyreq/tasks/server-task-1/items/0/images/0',
      'URL:/api/flyreq/tasks/server-task-1/items/1/images/0',
    ]);
  });

  it('失败任务保留错误并标记终态', () => {
    const job = mapServerImageTaskToStoredJob(buildTask({
      status: 'failed',
      items: [{ index: 0, status: 'failed', error: '上游失败' }],
      images: [],
      error: '所有图片生成失败: 上游失败',
    }));
    expect(job).toMatchObject({
      status: 'failed',
      error: '所有图片生成失败: 上游失败',
      terminal: true,
    });
    expect(job?.images).toBeUndefined();
  });

  it('进行中任务可继续被 WebSocket 轮询接管', () => {
    const job = mapServerImageTaskToStoredJob(buildTask({
      status: 'processing',
      items: [{ index: 0, status: 'processing' }],
      images: [],
    }));
    expect(job).toMatchObject({
      status: 'processing',
      serverTaskId: 'server-task-1',
      serverTaskAcked: false,
      serverHistory: true,
    });
  });

  it('忽略非图片任务与非法状态数据', () => {
    expect(mapServerImageTaskToStoredJob(buildTask({ mode: 'video-generation' as never }))).toBeNull();
    expect(mapServerImageTaskToStoredJob({ ...buildTask(), id: '' })).toBeNull();
  });

  it('按本地任务 id 或 serverTaskId 去重合并', () => {
    const local: StoredJob = {
      id: 'local-1',
      status: 'completed',
      mode: 'text-to-image',
      prompt: 'local prompt',
      output_size: '1K',
      temperature: 1,
      aspect_ratio: '1:1',
      model: 'local-model',
      created_at: '2026-12-11T09:00:00.000Z',
      serverTaskId: 'server-task-1',
    };
    const result = mergeServerImageHistory([local], [
      buildTask(),
      buildTask({ id: 'server-task-2' }),
    ]);
    expect(result.jobs.map(job => job.id)).toEqual(['local-1', 'server-task-2']);
    expect(result.addedIds).toEqual(['server-task-2']);
    expect(result.jobs[0]).toBe(local);
  });

  it('没有服务端任务时保持原数组引用', () => {
    const local: StoredJob[] = [];
    const result = mergeServerImageHistory(local, []);
    expect(result.jobs).toBe(local);
    expect(result.addedIds).toEqual([]);
  });
});
