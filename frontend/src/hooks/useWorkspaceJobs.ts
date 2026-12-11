import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { hasConfiguredImageModel } from '@/lib/settings-storage';
import {
  deleteImage,
  loadJobs,
  openDB,
  saveImage,
  saveJobs,
  IMG_STORE,
  compareStoredJobsByDisplayOrder,
  restoreStoredJobBatchCreatedAt,
  type Mode,
  type StoredJob,
} from '@/lib/job-store';
import { getDefaultModelId, type ModelId } from '@/lib/gemini-config';
import { getCompatibleRetryData, type RetryData } from '@/lib/model-capabilities';
import { classifyFailureFromMessage } from '@/lib/task-failure';
import { deleteStoredBlobs, revokeBlobUrls } from '@/lib/image-downloader';
import { retryDownloadCachedImages, type FailJobOptions } from '@/lib/workspace-task-service';
import {
  clearServerImageTasks,
  deleteServerImageTask,
  fetchServerImageHistory,
  mergeServerImageHistory,
  type ServerHistoryClearScope,
} from '@/lib/server-image-history';
import { migrateLocalHistoryToServer } from '@/lib/local-history-migration';

function isWaitingJob(job: StoredJob): boolean {
  return job.status === 'processing' || job.status === 'queued' || job.status === '排队中';
}

export interface WorkspaceJobsOptions {
  /** 服务端历史删除失败时通知用户（本地记录仍会删除，但刷新后可能重新出现）。 */
  onServerDeleteError?: (message: string) => void;
}

/**
 * 记录图片工作区的非阻断持久化失败。
 * @param error IndexedDB 或缓存清理任务抛出的错误。
 * @returns undefined，便于直接用作 Promise catch 回调。
 */
function reportWorkspaceStorageError(error: unknown): undefined {
  console.error('图片工作区浏览器存储操作失败', error);
  return undefined;
}

/**
 * 加载本地任务，并修复无法继续追踪的旧等待任务与缺失模型、批次时间字段。
 * @returns 可直接用于工作区状态初始化的任务列表。
 */
function loadInitialJobs(): StoredJob[] {
  return restoreStoredJobBatchCreatedAt(loadJobs()).map(job => ({
    ...job,
    ...(isWaitingJob(job) && !job.serverTaskId ? { status: 'failed' as const, error: '页面刷新，任务已中断', terminal: true } : {}),
    ...(!job.model ? { model: getDefaultModelId() as ModelId } : {}),
  }));
}

export function useWorkspaceJobs(options: WorkspaceJobsOptions = {}) {
  const { onServerDeleteError } = options;
  const [hasApiKey, setHasApiKey] = useState(() => hasConfiguredImageModel());
  const [jobs, setJobs] = useState<StoredJob[]>(loadInitialJobs);
  const jobsRef = useRef(jobs);
  useEffect(() => { jobsRef.current = jobs; }, [jobs]);
  useEffect(() => {
    // 服务端模型配置同步到本地缓存后，重新计算工作台的 API Key 就绪状态。
    const refreshApiKeyState = () => setHasApiKey(hasConfiguredImageModel());
    window.addEventListener('flyreq-model-registry-updated', refreshApiKeyState);
    return () => window.removeEventListener('flyreq-model-registry-updated', refreshApiKeyState);
  }, []);
  const [loadedImages, setLoadedImages] = useState<Set<string>>(new Set());
  // 无本地任务时无需等待 IndexedDB 图片加载，直接视为就绪。
  const [localImagesReady, setLocalImagesReady] = useState(() => loadInitialJobs().length === 0);
  const [serverHistoryLoaded, setServerHistoryLoaded] = useState(false);
  const [serverHistoryTaskIds, setServerHistoryTaskIds] = useState<string[]>([]);
  const migrationStartedRef = useRef(false);
  const [retryData, setRetryData] = useState<RetryData | null>(null);
  const [clearAllDialogOpen, setClearAllDialogOpen] = useState<Mode | null>(null);
  const [cancelJobId, setCancelJobId] = useState<string | null>(null);

  useEffect(() => {
    const stored = loadInitialJobs();
    saveJobs(stored);

    if (stored.length === 0) {
      return;
    }
    openDB()
      .then(db => {
        if (!db) {
          setLocalImagesReady(true);
          return;
        }
        const request = db.transaction(IMG_STORE, 'readonly').objectStore(IMG_STORE).getAll();
        request.onsuccess = () => {
          const imageMap = new Map<string, StoredJob>();
          for (const image of request.result as StoredJob[]) {
            imageMap.set(image.id, image);
          }

          setJobs(prev => prev.map(job => {
            const image = imageMap.get(job.id);
            if (!image) return job;

            const persistedImages = image.images || (image.imageData ? [image.imageData] : []);
            if (persistedImages.length === 0) return job;

            return {
              ...job,
              images: persistedImages,
              imageData: persistedImages[0],
              refImages: image.refImages,
              error: image.error,
            };
          }));
          setLoadedImages(prev => new Set([...prev, ...imageMap.keys()]));
          setLocalImagesReady(true);
        };
        request.onerror = () => {
          reportWorkspaceStorageError(request.error);
          setLocalImagesReady(true);
        };
      })
      .catch(error => {
        reportWorkspaceStorageError(error);
        setLocalImagesReady(true);
      });
  }, []);

  useEffect(() => {
    // 服务端历史是本地缓存的补充：加载失败时静默回退本地记录，不阻断工作台。
    let cancelled = false;
    fetchServerImageHistory()
      .then(serverTasks => {
        if (cancelled) return;
        setJobs(prev => mergeServerImageHistory(prev, serverTasks).jobs);
        setServerHistoryTaskIds(serverTasks.map(task => task.id).filter(Boolean));
        setServerHistoryLoaded(true);
        const imageTaskIds = serverTasks
          .filter(task => (task.images?.length || 0) > 0 || (task.items || []).some(item => (item.imageUrls?.length || 0) > 0 || item.imageUrl))
          .map(task => task.id);
        if (imageTaskIds.length > 0) {
          setLoadedImages(prev => new Set([...prev, ...imageTaskIds]));
        }
      })
      .catch(error => {
        if (cancelled) return;
        console.warn('[server-history] 服务端图片历史加载失败，已回退本地缓存', error);
        // 拉取失败时仍允许本地迁移：导入接口按任务 ID 去重，重复上传会被安全跳过。
        setServerHistoryTaskIds([]);
        setServerHistoryLoaded(true);
      });
    return () => { cancelled = true; };
  }, []);

  const persistJobs = useCallback((updater: (prev: StoredJob[]) => StoredJob[]) => {
    setJobs(prev => {
      const next = updater(prev);
      saveJobs(next);
      return next;
    });
  }, []);

  useEffect(() => {
    // 等本地 IndexedDB 图片与服务端历史都就绪后，只执行一次本地历史迁移。
    // 无痕浏览器本地没有任务，会自然跳过；上传失败的本地记录保持原样。
    if (migrationStartedRef.current || !localImagesReady || !serverHistoryLoaded) return;
    migrationStartedRef.current = true;
    void migrateLocalHistoryToServer(
      jobsRef.current,
      serverHistoryTaskIds.map(id => ({ id })),
      {
        onUploaded: (localJobId, serverTaskId) => {
          persistJobs(prev => prev.map(job => (
            job.id === localJobId
              ? { ...job, serverTaskId, serverHistory: true }
              : job
          )));
        },
      },
    ).catch(error => {
      console.warn('[server-history] 本地历史一次性导入失败', error);
    });
  }, [localImagesReady, serverHistoryLoaded, serverHistoryTaskIds, persistJobs]);

  const addJob = useCallback((job: StoredJob) => {
    persistJobs(prev => [job, ...prev]);
  }, [persistJobs]);

  const replaceJob = useCallback((jobId: string, updater: (job: StoredJob) => StoredJob) => {
    persistJobs(prev => prev.map(job => (job.id === jobId ? updater(job) : job)));
  }, [persistJobs]);

  const hasJob = useCallback((jobId: string) => {
    return jobsRef.current.some(job => job.id === jobId);
  }, []);

  // 返回最新的 job 快照（来自 jobsRef），供异步回调避免捕获过期闭包。
  const getJob = useCallback((jobId: string) => {
    return jobsRef.current.find(job => job.id === jobId);
  }, []);

  const completeJob = useCallback(async (jobId: string, job: StoredJob) => {
    persistJobs(prev => prev.map(current => (current.id === jobId ? job : current)));
    setLoadedImages(prev => {
      const next = new Set(prev);
      next.add(job.id);
      return next;
    });
    await saveImage(job).catch(reportWorkspaceStorageError);
  }, [persistJobs]);

  const failJob = useCallback(async (jobId: string, error: string, options?: FailJobOptions) => {
    let failedJob: StoredJob | null = null;
    persistJobs(prev => prev.map(job => {
      if (job.id !== jobId) return job;
      const classification = classifyFailureFromMessage(error);
      const terminal = options?.terminal ?? classification.terminal;
      failedJob = {
        ...job,
        status: 'failed',
        error,
        networkError: classification.reason === 'network',
        terminal,
        completed_at: options?.completedAt || new Date().toISOString(),
        sseResponses: options?.sseResponses ?? job.sseResponses,
        sseRequests: options?.sseRequests ?? job.sseRequests,
      };
      return failedJob;
    }));

    if (failedJob) {
      await saveImage(failedJob).catch(reportWorkspaceStorageError);
    }
  }, [persistJobs]);

  const removeJob = useCallback(async (jobId: string, options: { skipServerDelete?: boolean } = {}) => {
    const removedJob = jobsRef.current.find(job => job.id === jobId);
    const serverTaskId = removedJob?.serverTaskId || (removedJob?.serverHistory ? removedJob.id : undefined);
    let serverDeleted = true;
    let serverError: string | undefined;
    if (serverTaskId && !options.skipServerDelete) {
      try {
        await deleteServerImageTask(serverTaskId);
      } catch (error) {
        serverDeleted = false;
        serverError = error instanceof Error ? error.message : String(error);
        onServerDeleteError?.(`服务端删除失败：${serverError}；该记录刷新后可能重新出现。`);
      }
    }
    if (removedJob?.blobUrls) {
      revokeBlobUrls(removedJob.blobUrls);
    }
    persistJobs(prev => prev.filter(job => job.id !== jobId));
    setLoadedImages(prev => {
      const next = new Set(prev);
      next.delete(jobId);
      return next;
    });
    await Promise.all([
      deleteImage(jobId).catch(reportWorkspaceStorageError),
      deleteStoredBlobs(jobId, removedJob?.images?.length).catch(reportWorkspaceStorageError),
    ]);
    return { serverDeleted, serverError };
  }, [onServerDeleteError, persistJobs]);

  const clearJobsByMode = useCallback(async (modeFilter: Mode) => {
    let serverFailed = false;
    // 本地缓存可以清空，服务端历史必须先删；失败时提示用户刷新后可能重新出现。
    if (modeFilter === 'text-to-image' || modeFilter === 'image-to-image') {
      try {
        const result = await clearServerImageTasks(modeFilter as ServerHistoryClearScope);
        if (result.failed > 0 || result.skipped > 0) {
          serverFailed = true;
          onServerDeleteError?.(`服务端有 ${result.failed + result.skipped} 个任务未能删除（可能仍在生成），刷新后可能重新出现。`);
        }
      } catch (error) {
        serverFailed = true;
        const message = error instanceof Error ? error.message : String(error);
        onServerDeleteError?.(`服务端历史清空失败：${message}；刷新后已删除的记录可能重新出现。`);
      }
    }

    const toRemove = jobsRef.current.filter(job => job.mode === modeFilter);
    if (toRemove.length === 0) {
      setClearAllDialogOpen(null);
      return { serverFailed };
    }

    for (const job of toRemove) {
      if (job.blobUrls) {
        revokeBlobUrls(job.blobUrls);
      }
    }
    persistJobs(prev => prev.filter(job => job.mode !== modeFilter));
    setLoadedImages(prev => {
      const next = new Set(prev);
      for (const job of toRemove) {
        next.delete(job.id);
      }
      return next;
    });

    await Promise.all(toRemove.flatMap(job => [
      deleteImage(job.id).catch(reportWorkspaceStorageError),
      deleteStoredBlobs(job.id, job.images?.length).catch(reportWorkspaceStorageError),
    ]));
    setClearAllDialogOpen(null);
    return { serverFailed };
  }, [onServerDeleteError, persistJobs]);

  const textJobs = useMemo(
    () => jobs.filter(job => job.mode === 'text-to-image').sort(compareStoredJobsByDisplayOrder),
    [jobs]
  );
  const imageJobs = useMemo(
    () => jobs.filter(job => job.mode === 'image-to-image').sort(compareStoredJobsByDisplayOrder),
    [jobs]
  );

  const retryJob = useCallback((job: StoredJob) => {
    setRetryData(getCompatibleRetryData(job));
  }, []);

  /**
   * "重新下载"按钮回调：尝试把 URL: 引用的图片缓存到本地 IndexedDB。
   * 成功 → 清空 warning 并 ack 服务端任务；失败 → 保持现状，UI 仍显示 warning。
   * 不抛错；调用方（按钮）通过本地 retrying 状态显示 spinner，无需感知错误细节。
   */
  const retryDownload = useCallback(async (job: StoredJob) => {
    try {
      await retryDownloadCachedImages(job, {
        addJob,
        replaceJob,
        completeJob,
        failJob,
      });
    } catch {
      // retryDownload failure is non-critical
    }
  }, [addJob, replaceJob, completeJob, failJob]);

  return {
    hasApiKey,
    jobs,
    textJobs,
    imageJobs,
    loadedImages,
    retryData,
    clearAllDialogOpen,
    cancelJobId,
    setHasApiKey,
    setRetryData,
    setClearAllDialogOpen,
    setCancelJobId,
    retryJob,
    retryDownload,
    hasJob,
    getJob,
    addJob,
    replaceJob,
    completeJob,
    failJob,
    removeJob,
    clearJobsByMode,
  };
}
