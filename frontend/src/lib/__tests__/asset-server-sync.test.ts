import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AssetBlobRecord,
  AssetItem,
  ImageAsset,
  TextAsset,
} from '@/lib/asset-store';
import {
  ASSET_SYNC_EVENT,
  type ServerAssetRecord,
} from '@/lib/asset-server-client';
import {
  syncAssetsWithServer,
  type AssetSyncAdapter,
} from '@/lib/asset-server-sync';

const PNG_1X1_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=';
const PNG_BYTES = Uint8Array.from(atob(PNG_1X1_BASE64), char => char.charCodeAt(0));

// jsdom 的 Blob/Response 组合在不同版本下能力不一致，用等价的最小对象模拟图片读取。
function makeImageBlob(bytes = PNG_BYTES, type = 'image/png'): Blob {
  return {
    size: bytes.length,
    type,
    arrayBuffer: async () => bytes.slice().buffer,
  } as unknown as Blob;
}

function makeResponseBlob(bytes = PNG_BYTES): Response {
  // 直接用字节构造 Response，避免 jsdom Blob 对 TypedArray 的处理差异。
  return new Response(bytes, { status: 200, headers: { 'Content-Type': 'image/png' } });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function localImage(overrides: Partial<ImageAsset> = {}): ImageAsset {
  return {
    id: 'asset-local-1',
    kind: 'image',
    blobKey: 'local-hash',
    hash: 'local-hash',
    name: '本地图片',
    mimeType: 'image/png',
    sizeBytes: PNG_BYTES.length,
    width: 1,
    height: 1,
    tags: ['本地'],
    note: '',
    sourceKind: 'manual',
    sourceLabel: '手动导入',
    createdAt: 100,
    updatedAt: 100,
    lastUsedAt: 100,
    ...overrides,
  };
}

function localText(overrides: Partial<TextAsset> = {}): TextAsset {
  return {
    id: 'text-local-1',
    kind: 'text',
    hash: 'text-local-hash',
    content: '本地提示词',
    sizeBytes: new TextEncoder().encode('本地提示词').byteLength,
    sourceKind: 'manual',
    sourceLabel: '手动导入',
    createdAt: 100,
    updatedAt: 100,
    lastUsedAt: 100,
    ...overrides,
  };
}

function serverImage(overrides: Partial<ServerAssetRecord> = {}): ServerAssetRecord {
  return {
    id: 'asset-server-1',
    kind: 'image',
    hash: 'server-hash',
    name: '服务端图片',
    mimeType: 'image/png',
    sizeBytes: PNG_BYTES.length,
    width: 1,
    height: 1,
    tags: ['服务端'],
    note: '备注',
    sourceKind: 'manual',
    sourceLabel: '手动导入',
    createdAt: 1000,
    updatedAt: 1000,
    blobUrl: '/api/flyreq/assets/asset-server-1/blob',
    thumbnailUrl: '/api/flyreq/assets/asset-server-1/thumbnail',
    ...overrides,
  };
}

function serverText(overrides: Partial<ServerAssetRecord> = {}): ServerAssetRecord {
  return {
    id: 'text-server-1',
    kind: 'text',
    hash: 'text-server-hash',
    name: '',
    sizeBytes: 9,
    tags: [],
    note: '',
    sourceKind: 'manual',
    sourceLabel: '手动导入',
    content: '服务端提示词',
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

interface RecordingAdapter extends AssetSyncAdapter {
  saved: Array<{ asset: AssetItem; blobRecord: AssetBlobRecord | null }>;
  metadata: AssetItem[];
}

function createAdapter(localAssets: AssetItem[] = [], blob: Blob | null = makeImageBlob()): RecordingAdapter {
  const saved: Array<{ asset: AssetItem; blobRecord: AssetBlobRecord | null }> = [];
  const metadata: AssetItem[] = [];
  return {
    saved,
    metadata,
    listLocalAssets: vi.fn(async () => localAssets),
    getLocalBlob: vi.fn(async () => blob),
    getLocalThumbnail: vi.fn(async () => null),
    saveLocalAsset: vi.fn(async (asset: AssetItem, blobRecord: AssetBlobRecord | null) => {
      saved.push({ asset, blobRecord });
    }),
    saveLocalMetadata: vi.fn(async (asset: AssetItem) => {
      metadata.push(asset);
    }),
  };
}

function createFetchMock(serverAssets: ServerAssetRecord[], onPost?: (body: unknown) => Response) {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith('/api/flyreq/assets?')) {
      return jsonResponse({ assets: serverAssets, total: serverAssets.length, hasMore: false });
    }
    if (url.endsWith('/blob') || url.endsWith('/thumbnail')) {
      return makeResponseBlob();
    }
    if (init?.method === 'POST' && url === '/api/flyreq/assets/import') {
      if (onPost) return onPost(JSON.parse(String(init.body)));
      const payload = JSON.parse(String(init.body)) as { asset: { id: string } };
      return jsonResponse({ ok: true, id: payload.asset.id, skipped: false });
    }
    if (init?.method === 'PUT') {
      return jsonResponse({ ok: true, asset: null });
    }
    if (init?.method === 'DELETE') {
      return jsonResponse({ ok: true });
    }
    throw new Error(`未预期的请求: ${url} ${init?.method || 'GET'}`);
  });
}

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('asset-server-sync', () => {
  it('服务端有、本地无：下载图片 blob 与文本词条并派发刷新事件', async () => {
    const adapter = createAdapter([]);
    const fetchMock = createFetchMock([serverImage(), serverText()]);
    const dispatchUpdated = vi.fn();

    const result = await syncAssetsWithServer({
      fetchImpl: fetchMock as unknown as typeof fetch,
      adapter,
      warn: vi.fn(),
      dispatchUpdated,
    });

    expect(result.downloaded).toBe(2);
    expect(result.failed).toBe(0);
    expect(dispatchUpdated).toHaveBeenCalledTimes(1);
    expect(adapter.saved).toHaveLength(2);

    const imageSave = adapter.saved.find(item => item.asset.kind === 'image');
    expect(imageSave?.asset).toMatchObject({
      id: 'asset-server-1',
      name: '服务端图片',
      blobKey: 'asset-blob-asset-server-1',
    });
    expect(imageSave?.blobRecord).toMatchObject({
      key: 'asset-blob-asset-server-1',
      mimeType: 'image/png',
      sizeBytes: PNG_BYTES.length,
    });
    expect(imageSave?.blobRecord?.blob.size).toBe(PNG_BYTES.length);

    const textSave = adapter.saved.find(item => item.asset.kind === 'text');
    expect(textSave?.asset).toMatchObject({
      id: 'text-server-1',
      content: '服务端提示词',
    });
    expect(textSave?.blobRecord).toBeNull();
  });

  it('本地有、服务端无：图片转 data URL 上传，文本直接上传 content', async () => {
    const adapter = createAdapter([localImage(), localText()]);
    const posted: Array<Record<string, unknown>> = [];
    const fetchMock = createFetchMock([], body => {
      const payload = body as { asset: { id: string } };
      posted.push(payload as Record<string, unknown>);
      return jsonResponse({ ok: true, id: payload.asset.id, skipped: false });
    });

    const result = await syncAssetsWithServer({
      fetchImpl: fetchMock as unknown as typeof fetch,
      adapter,
      warn: vi.fn(),
      dispatchUpdated: vi.fn(),
    });

    expect(result.uploaded).toBe(2);
    expect(result.failed).toBe(0);
    expect(posted).toHaveLength(2);

    const imagePayload = posted.find(payload => (payload.asset as { kind: string }).kind === 'image') as {
      asset: { id: string };
      blob: string;
    };
    expect(imagePayload.asset.id).toBe('asset-local-1');
    expect(imagePayload.blob.startsWith('data:image/png;base64,')).toBe(true);
    expect(imagePayload.blob).toBe(`data:image/png;base64,${PNG_1X1_BASE64}`);

    const textPayload = posted.find(payload => (payload.asset as { kind: string }).kind === 'text') as {
      asset: { content: string };
      blob?: string;
    };
    expect(textPayload.asset.content).toBe('本地提示词');
    expect(textPayload.blob).toBeUndefined();
    expect(adapter.saved).toHaveLength(0);
  });

  it('两边都有：服务端较新覆盖本地，本地较新 PUT 到服务端', async () => {
    const adapter = createAdapter([
      localImage({ updatedAt: 100 }),
      localText({ updatedAt: 300 }),
    ]);
    const serverAssets = [
      serverImage({ id: 'asset-local-1', updatedAt: 200, name: '服务端新名字' }),
      serverText({ id: 'text-local-1', updatedAt: 200 }),
    ];
    const fetchMock = createFetchMock(serverAssets);

    const result = await syncAssetsWithServer({
      fetchImpl: fetchMock as unknown as typeof fetch,
      adapter,
      warn: vi.fn(),
      dispatchUpdated: vi.fn(),
    });

    expect(result.updatedLocal).toBe(1);
    expect(result.updatedServer).toBe(1);
    expect(adapter.metadata).toHaveLength(1);
    expect(adapter.metadata[0]).toMatchObject({
      id: 'asset-local-1',
      name: '服务端新名字',
      updatedAt: 200,
    });
    // 覆盖元数据时必须保留本地 blobKey，避免图片失去本地二进制。
    expect((adapter.metadata[0] as ImageAsset).blobKey).toBe('local-hash');

    const putCall = fetchMock.mock.calls.find(([, init]) => init?.method === 'PUT');
    expect(putCall).toBeTruthy();
    expect(String(putCall?.[0])).toBe('/api/flyreq/assets/text-local-1');
  });

  it('读取服务端失败时返回失败结果，不触碰本地素材', async () => {
    const adapter = createAdapter([localImage()]);
    const fetchMock = vi.fn(async () => {
      throw new Error('network down');
    });

    const result = await syncAssetsWithServer({
      fetchImpl: fetchMock as unknown as typeof fetch,
      adapter,
      warn: vi.fn(),
      dispatchUpdated: vi.fn(),
    });

    expect(result.ok).toBe(false);
    expect(result.error).toContain('network down');
    expect(adapter.saved).toHaveLength(0);
    expect(adapter.metadata).toHaveLength(0);
  });

  it('单条上传失败只累计 failed，不影响本地数据与其他素材', async () => {
    const adapter = createAdapter([localImage(), localText()]);
    const fetchMock = createFetchMock([], body => {
      const payload = body as { asset: { kind: string } };
      if (payload.asset.kind === 'image') {
        return jsonResponse({ error: '上传失败' }, 500);
      }
      return jsonResponse({ ok: true, skipped: false });
    });

    const result = await syncAssetsWithServer({
      fetchImpl: fetchMock as unknown as typeof fetch,
      adapter,
      warn: vi.fn(),
      dispatchUpdated: vi.fn(),
    });

    expect(result.failed).toBe(1);
    expect(result.uploaded).toBe(1);
    expect(adapter.saved).toHaveLength(0);
  });

  it('视频素材不参与同步，只计入 skipped', async () => {
    const adapter = createAdapter([
      {
        id: 'video-local-1',
        kind: 'video',
        blobKey: 'video-hash',
        hash: 'video-hash',
        name: '本地视频',
        mimeType: 'video/mp4',
        sizeBytes: 10,
        tags: [],
        note: '',
        sourceKind: 'manual',
        sourceLabel: '手动导入',
        createdAt: 100,
        updatedAt: 100,
      },
    ]);
    const fetchMock = createFetchMock([]);

    const result = await syncAssetsWithServer({
      fetchImpl: fetchMock as unknown as typeof fetch,
      adapter,
      warn: vi.fn(),
      dispatchUpdated: vi.fn(),
    });

    expect(result.skipped).toBe(1);
    expect(result.uploaded).toBe(0);
    expect(fetchMock.mock.calls.some(([input]) => String(input) === '/api/flyreq/assets/import')).toBe(false);
  });

  it('派发的事件名与素材页监听保持一致', () => {
    expect(ASSET_SYNC_EVENT).toBe('flyreq-assets-updated');
  });
});
