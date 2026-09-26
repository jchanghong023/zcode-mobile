import assert from "node:assert/strict";
import test from "node:test";
import type { ZCodeTaskListResult, ZCodeTaskListQuery, IZCodeTaskService } from "@zcode/services";
import type { ZCodeTaskMeta } from "@zcode/shared";
import { useRemoteTimelineTaskStore } from "../src/store/remoteTimelineTaskStore.js";
import { useRemotePinnedTaskStore } from "../src/store/remotePinnedTaskStore.js";

function makeTask(params: { taskId: string; updatedAt?: number }): ZCodeTaskMeta {
  return {
    taskId: params.taskId,
    traceId: `trace-${params.taskId}`,
    title: `Task ${params.taskId}`,
    workspacePath: "/ws",
    createdAt: 1,
    updatedAt: params.updatedAt ?? 2,
    mode: "build",
    provider: "glm",
  };
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeTimelineService(bySortBy: {
  updated: Deferred<ZCodeTaskListResult>;
  created: Deferred<ZCodeTaskListResult>;
}): Pick<IZCodeTaskService, "listTaskList"> {
  return {
    listTaskList: (query: ZCodeTaskListQuery) => {
      if (query.sortBy === "created") {
        return bySortBy.created.promise;
      }
      return bySortBy.updated.promise;
    },
  };
}

test("timeline refresh discards the stale response after a sortBy switch", async () => {
  const store = useRemoteTimelineTaskStore;
  store.getState().clearWorkspace("/ws");
  const updatedFlight = createDeferred<ZCodeTaskListResult>();
  const createdFlight = createDeferred<ZCodeTaskListResult>();
  const service = makeTimelineService({ updated: updatedFlight, created: createdFlight });

  // 先发起 sortBy=updated 的请求，再立刻切换到 sortBy=created。
  const staleRefresh = store.getState().refreshWorkspace({
    workspacePath: "/ws",
    zcodeTaskService: service,
    sortBy: "updated",
  });
  const freshRefresh = store.getState().refreshWorkspace({
    workspacePath: "/ws",
    zcodeTaskService: service,
    sortBy: "created",
  });

  // 新请求先返回；旧请求的结果后到，不允许覆盖新状态。
  createdFlight.resolve({
    items: [makeTask({ taskId: "fresh", updatedAt: 30 })],
    total: 1,
    hasMore: false,
  });
  await freshRefresh;
  updatedFlight.resolve({
    items: [makeTask({ taskId: "stale", updatedAt: 10 })],
    total: 1,
    hasMore: false,
  });
  await staleRefresh;

  const state = store.getState();
  assert.deepEqual(
    state.itemsByWorkspaceKey["/ws"]?.map((task) => task.taskId),
    ["fresh"],
  );
  assert.equal(state.loadingByWorkspaceKey["/ws"], false);
});

test("timeline refresh discards stale errors and results after clearWorkspace", async () => {
  const store = useRemoteTimelineTaskStore;
  store.getState().clearWorkspace("/ws");
  const flight = createDeferred<ZCodeTaskListResult>();
  const service = makeTimelineService({
    updated: flight,
    created: createDeferred<ZCodeTaskListResult>(),
  });

  const refresh = store.getState().refreshWorkspace({
    workspacePath: "/ws",
    zcodeTaskService: service,
    sortBy: "updated",
  });
  // 断开/换代清理后，在途响应一律作废，不能把已清理的数据复活。
  store.getState().clearWorkspace("/ws");
  flight.resolve({ items: [makeTask({ taskId: "ghost" })], total: 1, hasMore: false });
  await refresh;

  const state = store.getState();
  assert.equal(state.itemsByWorkspaceKey["/ws"], undefined);
  assert.equal(state.errorByWorkspaceKey["/ws"], undefined);

  // 过期请求的失败也不允许覆盖新状态。
  const errorFlight = createDeferred<ZCodeTaskListResult>();
  const errorRefresh = store.getState().refreshWorkspace({
    workspacePath: "/ws",
    zcodeTaskService: makeTimelineService({
      updated: errorFlight,
      created: createDeferred<ZCodeTaskListResult>(),
    }),
    sortBy: "updated",
  });
  store.getState().clearWorkspace("/ws");
  errorFlight.reject(new Error("stale failure"));
  await errorRefresh;
  assert.equal(store.getState().errorByWorkspaceKey["/ws"], undefined);
});

test("pinned refresh discards stale responses after a newer refresh or clearWorkspace", async () => {
  const store = useRemotePinnedTaskStore;
  store.getState().clearWorkspace("/ws");

  const staleFlight = createDeferred<ZCodeTaskMeta[]>();
  const freshFlight = createDeferred<ZCodeTaskMeta[]>();
  let call = 0;
  const service: Pick<IZCodeTaskService, "listPinnedTasks"> = {
    listPinnedTasks: () => {
      call += 1;
      return call === 1 ? staleFlight.promise : freshFlight.promise;
    },
  };

  const staleRefresh = store.getState().refreshWorkspace({
    workspacePath: "/ws",
    zcodeTaskService: service,
  });
  const freshRefresh = store.getState().refreshWorkspace({
    workspacePath: "/ws",
    zcodeTaskService: service,
  });

  freshFlight.resolve([makeTask({ taskId: "fresh-pinned", updatedAt: 30 })]);
  await freshRefresh;
  staleFlight.resolve([makeTask({ taskId: "stale-pinned", updatedAt: 10 })]);
  await staleRefresh;

  assert.deepEqual(
    store.getState().itemsByWorkspaceKey["/ws"]?.map((task) => task.taskId),
    ["fresh-pinned"],
  );

  // 清桶后在途响应不允许复活数据。
  const ghostFlight = createDeferred<ZCodeTaskMeta[]>();
  const ghostRefresh = store.getState().refreshWorkspace({
    workspacePath: "/ws",
    zcodeTaskService: {
      listPinnedTasks: () => ghostFlight.promise,
    },
  });
  store.getState().clearWorkspace("/ws");
  ghostFlight.resolve([makeTask({ taskId: "ghost-pinned" })]);
  await ghostRefresh;
  assert.equal(store.getState().itemsByWorkspaceKey["/ws"], undefined);
});
