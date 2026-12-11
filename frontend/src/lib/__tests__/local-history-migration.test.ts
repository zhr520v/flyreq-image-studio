import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StoredJob } from '@/lib/job-store';
import { getStoredBlob } from '@/lib/image-downloader';
import { LOCAL_HISTORY_IMPORT_ENDPOINT, migrateLocalHistoryToServer } from '@/lib/local-history-migration';

const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
const PNG_DATA_URL = `data:image/png;base64,${PNG_1X1_BASE64}`;
const PNG_BYTES = Uint8Array.from(atob(PNG_1X1_BASE64), char => char.charCodeAt(0));

// jsdom 的 Blob 不实现 arrayBuffer()，用等价的最小对象模拟 IndexedDB 读取结果。
function makeStoredImageBlob(): Blob {
  return {
    type: 'image/png',
    arrayBuffer: async () => PNG_BYTES.slice().buffer,
  } as unknown as Blob;
}

vi.mock('@/lib/image-downloader', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/image-downloader')>();
  return {
    ...actual,
    getStoredBlob: vi.fn(async () => makeStoredImageBlob()),
  };
});

const mockedGetStoredBlob = vi.mocked(getStoredBlob);

beforeEach(() => {
  mockedGetStoredBlob.mockReset();
  mockedGetStoredBlob.mockImplementation(async () => makeStoredImageBlob());
});

function makeJob(overrides: Partial<StoredJob> = {}): StoredJob {
  return {
    id: 'local-1',
    status: 'completed',
    mode: 'text-to-image',
    prompt: '一只在雪地里的猫',
    output_size: '2K',
    temperature: 1,
    aspect_ratio: '1:1',
    model: 'seedream-5.0-pro',
    remoteModelId: 'seedream-5.0-pro',
    created_at: '2026-12-11T09:55:00.000Z',
    completed_at: '2026-12-11T09:57:00.000Z',
    images: [PNG_DATA_URL],
    imageData: PNG_DATA_URL,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('local-history-migration', () => {
  it('只上传服务端缺失的已完成任务，并回写 serverTaskId', async () => {
    const onUploaded = vi.fn();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body));
      return jsonResponse({ ok: true, id: payload.task.id, images: payload.task.images.length });
    });

    const result = await migrateLocalHistoryToServer([
      makeJob({ id: 'local-missing' }),
      makeJob({ id: 'local-existing-server-id', serverTaskId: 'server-existing' }),
      makeJob({ id: 'local-failed', status: 'failed', error: '上游失败' }),
      makeJob({ id: 'local-processing', status: 'processing' }),
    ], [{ id: 'server-existing' }], {
      fetchImpl: fetchMock as unknown as typeof fetch,
      onUploaded,
      warn: vi.fn(),
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toBe(LOCAL_HISTORY_IMPORT_ENDPOINT);
    const payload = JSON.parse(String(fetchMock.mock.calls[0][1]?.body));
    expect(payload.task).toMatchObject({
      id: 'local-missing',
      mode: 'text-to-image',
      prompt: '一只在雪地里的猫',
      model: 'seedream-5.0-pro',
      outputSize: '2K',
      aspectRatio: '1:1',
      images: [PNG_DATA_URL],
    });
    expect(result.uploaded).toEqual([{ localId: 'local-missing', serverId: 'local-missing', images: 1 }]);
    expect(result.failed).toEqual([]);
    expect(onUploaded).toHaveBeenCalledWith('local-missing', 'local-missing');
  });

  it('服务端已有任务时不重复上传', async () => {
    const fetchMock = vi.fn();
    const result = await migrateLocalHistoryToServer(
      [makeJob({ id: 'local-1', serverTaskId: 'server-existing' })],
      [{ id: 'server-existing' }],
      { fetchImpl: fetchMock as unknown as typeof fetch, warn: vi.fn() },
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.uploaded).toEqual([]);
    expect(result.failed).toEqual([]);
  });

  it('成功后再次执行不会重复上传', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, id: 'local-1', images: 1 }));
    const onUploaded = vi.fn();

    await migrateLocalHistoryToServer([makeJob()], [], {
      fetchImpl: fetchMock as unknown as typeof fetch,
      onUploaded,
      warn: vi.fn(),
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const updatedJob = { ...makeJob(), serverTaskId: 'local-1', serverHistory: true };
    const second = await migrateLocalHistoryToServer([updatedJob], [{ id: 'local-1' }], {
      fetchImpl: fetchMock as unknown as typeof fetch,
      onUploaded,
      warn: vi.fn(),
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second.uploaded).toEqual([]);
    expect(onUploaded).toHaveBeenCalledTimes(1);
  });

  it('服务端返回 skipped 时记录为已存在且仍回写本地状态', async () => {
    const onUploaded = vi.fn();
    const fetchMock = vi.fn(async () => jsonResponse({ ok: true, id: 'local-1', skipped: true }));
    const result = await migrateLocalHistoryToServer([makeJob()], [], {
      fetchImpl: fetchMock as unknown as typeof fetch,
      onUploaded,
      warn: vi.fn(),
    });

    expect(result.alreadyPresent).toEqual([{ localId: 'local-1', serverId: 'local-1' }]);
    expect(result.uploaded).toEqual([]);
    expect(onUploaded).toHaveBeenCalledWith('local-1', 'local-1');
  });

  it('单条上传失败不影响后续任务', async () => {
    const warn = vi.fn();
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body));
      if (payload.task.id === 'local-fail') {
        return jsonResponse({ error: '导入失败' }, 500);
      }
      return jsonResponse({ ok: true, id: payload.task.id, images: payload.task.images.length });
    });

    const result = await migrateLocalHistoryToServer([
      makeJob({ id: 'local-fail' }),
      makeJob({ id: 'local-ok' }),
    ], [], { fetchImpl: fetchMock as unknown as typeof fetch, warn });

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.failed).toEqual([{ localId: 'local-fail', error: '导入失败' }]);
    expect(result.uploaded).toEqual([{ localId: 'local-ok', serverId: 'local-ok', images: 1 }]);
    expect(warn).toHaveBeenCalled();
  });

  it('没有图片或图片无法解析时跳过且不上传空图', async () => {
    const fetchMock = vi.fn();
    const result = await migrateLocalHistoryToServer([
      makeJob({ id: 'local-empty', images: undefined, imageData: undefined }),
      makeJob({ id: 'local-unsupported', images: ['MULTI_URL:https://example.com/a.png'], imageData: undefined }),
    ], [], { fetchImpl: fetchMock as unknown as typeof fetch, warn: vi.fn() });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.skipped.map(item => item.localId)).toEqual(['local-empty', 'local-unsupported']);
    expect(result.uploaded).toEqual([]);
  });

  it('把 IndexedDB 与 blob URL 图片转换为 data URL 后上传', async () => {
    // 第一张通过 IDB: 引用读取；第二张 blob URL 在刷新后已失效，回退到 fetch 读取。
    mockedGetStoredBlob
      .mockResolvedValueOnce(makeStoredImageBlob())
      .mockResolvedValueOnce(null);
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const payload = JSON.parse(String(init.body));
        return jsonResponse({ ok: true, id: payload.task.id, images: payload.task.images.length });
      }
      expect(String(input)).toBe('blob:http://localhost/fake');
      return new Response(new Uint8Array(PNG_BYTES), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    });

    const result = await migrateLocalHistoryToServer([
      makeJob({ id: 'local-idb', images: ['IDB:local-idb-0'], imageData: undefined }),
      makeJob({ id: 'local-blob', images: ['blob:http://localhost/fake'], imageData: undefined }),
    ], [], { fetchImpl: fetchMock as unknown as typeof fetch, warn: vi.fn() });

    expect(result.uploaded.map(item => item.localId)).toEqual(['local-idb', 'local-blob']);
    const postedImages = fetchMock.mock.calls
      .filter(([, init]) => init?.method === 'POST')
      .map(([, init]) => JSON.parse(String(init?.body)).task.images[0]);
    expect(postedImages).toEqual([PNG_DATA_URL, PNG_DATA_URL]);
  });
});
