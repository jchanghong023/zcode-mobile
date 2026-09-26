import { useShallow } from "zustand/react/shallow";
import type {
  CachedTaskListResult,
  TaskEntityKey,
  TaskListCacheKey,
} from "@/lib/taskQueryCache.js";
import { useTaskQueryCacheStore, type CachedTaskListMeta } from "@/store/taskQueryCacheStore.js";

/**
 * taskQueryCacheStore 的 per-key 订阅入口。
 *
 * 之前消费方（如 useWorkspaceTaskLists）直接整表订阅 resultsByQueryKey /
 * taskMetaByEntityKey / taskUnreadOverlayByEntityKey 三个大 Record，
 * 任何 workspace 的写入都会触发侧栏 hook 树重渲染。这里改为按键订阅：
 * store 侧已保证条目级引用保持（内容等价时复用旧对象，见
 * taskQueryCacheStore 的 mergeIncomingTaskListItem / isQueryResultEquivalent），
 * useShallow 对选中键的引用数组做逐元素浅比较，无关 workspace 的写入不再唤醒订阅方。
 */

/** 订阅单个 query 的缓存结果；条目引用在内容等价时保持稳定。 */
export function useTaskQueryResult(queryKey: TaskListCacheKey): CachedTaskListResult | undefined {
  return useTaskQueryCacheStore((state) => state.resultsByQueryKey[queryKey]);
}

/** 批量订阅多个 query 的缓存结果；任一相关条目引用变化才重渲染。 */
export function useTaskQueryResults(
  queryKeys: readonly TaskListCacheKey[],
): Array<CachedTaskListResult | undefined> {
  return useTaskQueryCacheStore(
    useShallow((state) => queryKeys.map((queryKey) => state.resultsByQueryKey[queryKey])),
  );
}

/** 批量订阅指定 entity key 的 task meta；无关实体写入不触发重渲染。 */
export function useTaskMetaByEntityKeys(
  entityKeys: readonly TaskEntityKey[],
): Array<CachedTaskListMeta | undefined> {
  return useTaskQueryCacheStore(
    useShallow((state) => entityKeys.map((entityKey) => state.taskMetaByEntityKey[entityKey])),
  );
}

/** 批量订阅指定 entity key 的 unread overlay；overlay 写入按 key 生效。 */
export function useTaskUnreadOverlayByEntityKeys(
  entityKeys: readonly TaskEntityKey[],
): Array<number | null | undefined> {
  return useTaskQueryCacheStore(
    useShallow((state) =>
      entityKeys.map((entityKey) => state.taskUnreadOverlayByEntityKey[entityKey]),
    ),
  );
}
