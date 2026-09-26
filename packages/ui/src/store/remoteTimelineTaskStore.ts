import { create } from "zustand";
import type { ZCodeTaskMeta } from "@zcode/shared";
import type { ZCodeTaskListSortBy, IZCodeTaskService } from "@zcode/services";
import { logger } from "@/logger.js";
import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";
import { getRemoteWorkspaceSession } from "@/store/remoteWorkspaceSessionStore.js";

interface RemoteTimelineTaskState {
  itemsByWorkspaceKey: Record<string, ZCodeTaskMeta[]>;
  totalByWorkspaceKey: Record<string, number>;
  hasMoreByWorkspaceKey: Record<string, boolean>;
  loadingByWorkspaceKey: Record<string, boolean>;
  errorByWorkspaceKey: Record<string, string>;
  refreshWorkspace: (params: {
    workspacePath: string;
    workspaceIdentity?: string;
    zcodeTaskService: Pick<IZCodeTaskService, "listTaskList">;
    sortBy: ZCodeTaskListSortBy;
    limit?: number;
  }) => Promise<void>;
  upsertTask: (task: ZCodeTaskMeta, sortBy?: ZCodeTaskListSortBy) => void;
  removeTask: (workspacePath: string, taskId: string, workspaceIdentity?: string) => void;
  clearWorkspace: (workspacePath: string, workspaceIdentity?: string) => void;
}

function getWorkspaceKey(workspacePath: string, workspaceIdentity?: string): string {
  return buildTaskWorkspaceKey(workspacePath, workspaceIdentity);
}

// 每个 workspace 的刷新请求序号：sortBy 切换、workspace 清理或换代后的并发刷新中，
// 旧请求的响应可能晚于新请求返回；若照旧无条件 set，会用陈旧列表覆盖新状态。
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

function sortTimelineTasks(
  tasks: ZCodeTaskMeta[],
  sortBy: ZCodeTaskListSortBy = "updated",
): ZCodeTaskMeta[] {
  return [...tasks].sort((left, right) => {
    if (sortBy === "created") {
      if (right.createdAt !== left.createdAt) {
        return right.createdAt - left.createdAt;
      }
      if (right.updatedAt !== left.updatedAt) {
        return right.updatedAt - left.updatedAt;
      }
      return right.taskId.localeCompare(left.taskId);
    }
    if (right.updatedAt !== left.updatedAt) {
      return right.updatedAt - left.updatedAt;
    }
    if (right.createdAt !== left.createdAt) {
      return right.createdAt - left.createdAt;
    }
    return right.taskId.localeCompare(left.taskId);
  });
}

export const useRemoteTimelineTaskStore = create<RemoteTimelineTaskState>()((set) => ({
  itemsByWorkspaceKey: {},
  totalByWorkspaceKey: {},
  hasMoreByWorkspaceKey: {},
  loadingByWorkspaceKey: {},
  errorByWorkspaceKey: {},
  async refreshWorkspace({ workspacePath, workspaceIdentity, zcodeTaskService, sortBy, limit }) {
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
      const result = await zcodeTaskService.listTaskList({
        kind: "timeline",
        workspaceScopes: [
          {
            workspacePath,
            ...(workspaceIdentity ? { workspaceIdentity } : {}),
          },
        ],
        sortBy,
        limit,
      });
      // 请求期间发生 sortBy 切换/换代（序号已前进）时，本响应已过期，整体丢弃；
      // loading 也不回写，避免把新请求的 loading 态提前清掉。
      if (!isLatestWorkspaceRefresh(workspaceKey, requestSerial)) {
        return;
      }
      set((state) => ({
        itemsByWorkspaceKey: {
          ...state.itemsByWorkspaceKey,
          [workspaceKey]: sortTimelineTasks(result.items, sortBy),
        },
        totalByWorkspaceKey: {
          ...state.totalByWorkspaceKey,
          [workspaceKey]: result.total,
        },
        hasMoreByWorkspaceKey: {
          ...state.hasMoreByWorkspaceKey,
          [workspaceKey]: result.hasMore,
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
      // 远端 timeline 是远端 ready 后的补充链路，读取失败不能阻断 workspace 恢复。
      // 这里只记录状态和日志，后续切换 timeline 或重连时再补齐。
      logger.warn("[remoteTimelineTaskStore] 读取远端 timeline task 失败", {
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
  upsertTask(task, sortBy = "updated") {
    const workspaceKey = getWorkspaceKey(task.workspacePath, task.workspaceIdentity);
    set((state) => {
      const currentItems = state.itemsByWorkspaceKey[workspaceKey] ?? [];
      const nextItems = currentItems.some((item) => item.taskId === task.taskId)
        ? currentItems.map((item) => (item.taskId === task.taskId ? task : item))
        : [...currentItems, task];
      return {
        itemsByWorkspaceKey: {
          ...state.itemsByWorkspaceKey,
          [workspaceKey]: sortTimelineTasks(nextItems, sortBy),
        },
        totalByWorkspaceKey: {
          ...state.totalByWorkspaceKey,
          [workspaceKey]: Math.max(state.totalByWorkspaceKey[workspaceKey] ?? 0, nextItems.length),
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
      totalByWorkspaceKey: {
        ...state.totalByWorkspaceKey,
        [workspaceKey]: Math.max(
          0,
          (state.totalByWorkspaceKey[workspaceKey] ??
            state.itemsByWorkspaceKey[workspaceKey]?.length ??
            0) - 1,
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
      const { [workspaceKey]: _removedTotal, ...totalByWorkspaceKey } = state.totalByWorkspaceKey;
      const { [workspaceKey]: _removedHasMore, ...hasMoreByWorkspaceKey } =
        state.hasMoreByWorkspaceKey;
      const { [workspaceKey]: _removedLoading, ...loadingByWorkspaceKey } =
        state.loadingByWorkspaceKey;
      const { [workspaceKey]: _removedError, ...errorByWorkspaceKey } = state.errorByWorkspaceKey;
      return {
        itemsByWorkspaceKey,
        totalByWorkspaceKey,
        hasMoreByWorkspaceKey,
        loadingByWorkspaceKey,
        errorByWorkspaceKey,
      };
    });
  },
}));

export async function refreshRemoteTimelineTasksForSession({
  sessionId,
  workspacePath,
  workspaceIdentity,
  sortBy = "updated",
  limit = 10,
}: {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  sortBy?: ZCodeTaskListSortBy;
  limit?: number;
}): Promise<void> {
  const session = getRemoteWorkspaceSession(sessionId);
  if (!session) {
    logger.warn("[remoteTimelineTaskStore] 远端 session 尚未注册，跳过 timeline 读取", {
      sessionId,
      workspacePath,
      workspaceIdentity,
    });
    return;
  }

  await useRemoteTimelineTaskStore.getState().refreshWorkspace({
    workspacePath,
    workspaceIdentity,
    zcodeTaskService: session.services.zcodeTaskService,
    sortBy,
    limit,
  });
}
