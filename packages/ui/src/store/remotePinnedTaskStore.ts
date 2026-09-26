import { create } from "zustand";
import type { ZCodeTaskMeta } from "@zcode/shared";
import type { IZCodeTaskService } from "@zcode/services";
import { logger } from "@/logger.js";
import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { getRemoteWorkspaceSession } from "@/store/remoteWorkspaceSessionStore.js";

interface RemotePinnedTaskState {
  itemsByWorkspaceKey: Record<string, ZCodeTaskMeta[]>;
  loadingByWorkspaceKey: Record<string, boolean>;
  errorByWorkspaceKey: Record<string, string>;
  refreshWorkspace: (params: {
    workspacePath: string;
    workspaceIdentity?: string;
    zcodeTaskService: Pick<IZCodeTaskService, "listPinnedTasks">;
  }) => Promise<void>;
  upsertTask: (task: ZCodeTaskMeta) => void;
  removeTask: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
  clearWorkspace: (workspacePath: string, workspaceIdentity?: string) => void;
}

function getWorkspaceKey(workspacePath: string, workspaceIdentity?: string): string {
  return buildTaskWorkspaceKey(workspacePath, workspaceIdentity);
}

// 每个 workspace 的刷新请求序号：重连/换代后的并发刷新中，旧请求的响应可能晚于
// 新请求返回；若照旧无条件 set，会用陈旧 pinned 列表覆盖新状态。
// 只有持有最新序号的请求允许写回 store（参照 taskQueryCacheStore 的
// expectedInvalidationVersion 防护，见 setQueryResults 的丢弃逻辑）。
const refreshSerialByWorkspaceKey = new Map<string, number>();

function beginWorkspaceRefresh(workspaceKey: string): number {
  const requestSerial = (refreshSerialByWorkspaceKey.get(workspaceKey) ?? 0) + 1;
  refreshSerialByWorkspaceKey.set(workspaceKey, requestSerial);
  return requestSerial;
}

function isLatestWorkspaceRefresh(workspaceKey: string, requestSerial: number): boolean {
  return refreshSerialByWorkspaceKey.get(workspaceKey) === requestSerial;
}

function sortPinnedTasks(tasks: ZCodeTaskMeta[]): ZCodeTaskMeta[] {
  return [...tasks].sort((left, right) => {
    if (right.updatedAt !== left.updatedAt) {
      return right.updatedAt - left.updatedAt;
    }
    if (right.createdAt !== left.createdAt) {
      return right.createdAt - left.createdAt;
    }
    return right.taskId.localeCompare(left.taskId);
  });
}

export const useRemotePinnedTaskStore = create<RemotePinnedTaskState>()((set) => ({
  itemsByWorkspaceKey: {},
  loadingByWorkspaceKey: {},
  errorByWorkspaceKey: {},
  async refreshWorkspace({ workspacePath, workspaceIdentity, zcodeTaskService }) {
    const workspaceKey = getWorkspaceKey(workspacePath, workspaceIdentity);
    const requestSerial = beginWorkspaceRefresh(workspaceKey);
    set((state) => ({
      loadingByWorkspaceKey: {
        ...state.loadingByWorkspaceKey,
        [workspaceKey]: true,
      },
      errorByWorkspaceKey: {
        ...state.errorByWorkspaceKey,
        [workspaceKey]: "",
      },
    }));

    try {
      const items = await zcodeTaskService.listPinnedTasks({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
      });
      // 请求期间发生换代（序号已前进）时，本响应已过期，整体丢弃；
      // loading 也不回写，避免把新请求的 loading 态提前清掉。
      if (!isLatestWorkspaceRefresh(workspaceKey, requestSerial)) {
        return;
      }
      set((state) => ({
        itemsByWorkspaceKey: {
          ...state.itemsByWorkspaceKey,
          [workspaceKey]: sortPinnedTasks(items),
        },
        loadingByWorkspaceKey: {
          ...state.loadingByWorkspaceKey,
          [workspaceKey]: false,
        },
      }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 过期请求的错误同样不能覆盖新请求的状态。
      if (!isLatestWorkspaceRefresh(workspaceKey, requestSerial)) {
        return;
      }
      // 远端 pinned 是重连成功后的补充链路，读取失败不能反过来打断 workspace 恢复。
      // 这里只记录状态和日志，让用户仍可进入 workspace，后续重连/刷新再补齐 pinned 列表。
      logger.warn("[remotePinnedTaskStore] 读取远端 pinned task 失败", {
        workspacePath,
        workspaceIdentity,
        error: message,
      });
      set((state) => ({
        loadingByWorkspaceKey: {
          ...state.loadingByWorkspaceKey,
          [workspaceKey]: false,
        },
        errorByWorkspaceKey: {
          ...state.errorByWorkspaceKey,
          [workspaceKey]: message,
        },
      }));
    }
  },
  upsertTask(task) {
    const workspaceKey = getWorkspaceKey(task.workspacePath, task.workspaceIdentity);
    set((state) => {
      const currentItems = state.itemsByWorkspaceKey[workspaceKey] ?? [];
      const nextItems = currentItems.some((item) => item.taskId === task.taskId)
        ? currentItems.map((item) => (item.taskId === task.taskId ? task : item))
        : [...currentItems, task];
      return {
        itemsByWorkspaceKey: {
          ...state.itemsByWorkspaceKey,
          [workspaceKey]: sortPinnedTasks(nextItems),
        },
      };
    });
  },
  removeTask(workspacePath, taskId, workspaceIdentity) {
    const workspaceKey = getWorkspaceKey(workspacePath, workspaceIdentity);
    set((state) => ({
      itemsByWorkspaceKey: {
        ...state.itemsByWorkspaceKey,
        [workspaceKey]: (state.itemsByWorkspaceKey[workspaceKey] ?? []).filter(
          (task) => task.taskId !== taskId,
        ),
      },
    }));
  },
  clearWorkspace(workspacePath, workspaceIdentity) {
    const workspaceKey = getWorkspaceKey(workspacePath, workspaceIdentity);
    // 清桶（断开/换代）后，在途请求的响应一律作废：删除序号让 isLatest 永远不成立，
    // 防止旧响应把已清理的 workspace 数据复活。
    refreshSerialByWorkspaceKey.delete(workspaceKey);
    set((state) => {
      const { [workspaceKey]: _removedItems, ...itemsByWorkspaceKey } = state.itemsByWorkspaceKey;
      const { [workspaceKey]: _removedLoading, ...loadingByWorkspaceKey } =
        state.loadingByWorkspaceKey;
      const { [workspaceKey]: _removedError, ...errorByWorkspaceKey } = state.errorByWorkspaceKey;
      return {
        itemsByWorkspaceKey,
        loadingByWorkspaceKey,
        errorByWorkspaceKey,
      };
    });
  },
}));

export async function refreshRemotePinnedTasksForSession({
  sessionId,
  workspacePath,
  workspaceIdentity,
}: {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}): Promise<void> {
  const session = getRemoteWorkspaceSession(sessionId);
  if (!session) {
    logger.warn("[remotePinnedTaskStore] 远端 session 尚未注册，跳过 pinned 读取", {
      sessionId,
      workspacePath,
      workspaceIdentity,
    });
    return;
  }

  await useRemotePinnedTaskStore.getState().refreshWorkspace({
    workspacePath,
    workspaceIdentity,
    zcodeTaskService: session.services.zcodeTaskService,
  });
}
