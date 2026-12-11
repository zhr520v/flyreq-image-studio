'use client';

import { useEffect } from 'react';
import { syncAssetsWithServer } from '@/lib/asset-server-sync';

/**
 * 在应用挂载后与服务器双向同步素材库。
 *
 * 服务端有、本地没有的素材会被下载到 IndexedDB；本地有、服务端没有的素材
 * 会一次性上传。同步失败只告警，不影响本地素材使用。
 *
 * @returns 无可见内容的客户端组件。
 */
export function AssetServerSync() {
  useEffect(() => {
    void syncAssetsWithServer().catch(error => {
      console.warn('[asset-sync] 素材库同步异常，继续使用本地素材', error);
    });
  }, []);
  return null;
}
