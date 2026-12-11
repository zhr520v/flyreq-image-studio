'use client';

import { useEffect } from 'react';
import { syncModelRegistryFromServer } from '@/lib/flyreq-models';

/**
 * 在应用挂载后同步服务端模型配置。
 * 服务端已有配置时覆盖本地缓存并广播更新；同步失败时保留本地配置，不阻塞页面。
 * @returns 无可见内容的客户端组件。
 */
export function ModelRegistrySync() {
  useEffect(() => {
    void syncModelRegistryFromServer();
  }, []);
  return null;
}
