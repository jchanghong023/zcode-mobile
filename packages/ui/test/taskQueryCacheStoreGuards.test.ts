import assert from "node:assert/strict";
import test from "node:test";
import type { ZCodeTaskMeta } from "@zcode/shared";
import {
  buildTaskListCacheDescriptor,
  buildTaskListCacheKeyFromDescriptor,
} from "../src/lib/taskQueryCache.js";
import { useTaskQueryCacheStore } from "../src/store/taskQueryCacheStore.js";
import { attachTaskListRowActivity } from "../src/v4/taskListRowActivity.js";

function makeTask(params: {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  updatedAt?: number;
}): ZCodeTaskMeta {
  return {
    taskId: params.taskId,
    traceId: `trace-${params.taskId}`,
    title: `Task ${params.taskId}`,
    workspacePath: params.workspacePath,
    ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
    createdAt: 1,
    updatedAt: params.updatedAt ?? 2,
    mode: "build",
    provider: "glm",
  };
}

function makeWorkspaceDescriptor(workspacePath: string) {
  return buildTaskListCacheDescriptor({
    kind: "workspace",
    workspaceScopes: [{ workspacePath }],
    sortBy: "updated",
    search: "",
    expanded: false,
    visibleLimit: 5,
  });
}

test("invalidateWorkspaceKeys only drops caches whose descriptor exactly matches the workspace key", () => {
  const store = useTaskQueryCacheStore;
  store.getState().clearAll();

  const devDescriptor = makeWorkspaceDescriptor("/home/dev");
  const dev2Descriptor = makeWorkspaceDescriptor("/home/dev2");
  const devQueryKey = buildTaskListCacheKeyFromDescriptor(devDescriptor);
  const dev2QueryKey = buildTaskListCacheKeyFromDescriptor(dev2Descriptor);
  store.getState().setQueryResult({
    queryKey: devQueryKey,
    descriptor: devDescriptor,
    items: [makeTask({ taskId: "t1", workspacePath: "/home/dev" })],
    total: 1,
    hasMore: false,
  });
  store.getState().setQueryResult({
    queryKey: dev2QueryKey,
    descriptor: dev2Descriptor,
    items: [makeTask({ taskId: "t2", workspacePath: "/home/dev2" })],
    total: 1,
    hasMore: false,
  });

  // /home/dev 是 /home/dev2 的前缀；旧的 queryKey 子串匹配会连 /home/dev2 的缓存一起误删。
  store.getState().invalidateWorkspaceKeys(["/home/dev"]);

  const state = store.getState();
  assert.equal(state.resultsByQueryKey[devQueryKey], undefined);
  assert.notEqual(state.resultsByQueryKey[dev2QueryKey], undefined);
  assert.equal(state.taskMetaByEntityKey["/home/dev::t1"], undefined);
  assert.notEqual(state.taskMetaByEntityKey["/home/dev2::t2"], undefined);
});

test("identity workspace keys with a path-prefix relation stay isolated under invalidation", () => {
  const store = useTaskQueryCacheStore;
  store.getState().clearAll();

  const descriptorA = buildTaskListCacheDescriptor({
    kind: "workspace",
    workspaceScopes: [{ workspacePath: "/ws", workspaceIdentity: "identity-a" }],
    sortBy: "updated",
    search: "",
    expanded: false,
    visibleLimit: 5,
  });
  const descriptorAB = buildTaskListCacheDescriptor({
    kind: "workspace",
    workspaceScopes: [{ workspacePath: "/ws", workspaceIdentity: "identity-ab" }],
    sortBy: "updated",
    search: "",
    expanded: false,
    visibleLimit: 5,
  });
  const queryKeyA = buildTaskListCacheKeyFromDescriptor(descriptorA);
  const queryKeyAB = buildTaskListCacheKeyFromDescriptor(descriptorAB);
  store.getState().setQueryResult({
    queryKey: queryKeyA,
    descriptor: descriptorA,
    items: [makeTask({ taskId: "ta", workspacePath: "/ws", workspaceIdentity: "identity-a" })],
    total: 1,
    hasMore: false,
  });
  store.getState().setQueryResult({
    queryKey: queryKeyAB,
    descriptor: descriptorAB,
    items: [makeTask({ taskId: "tab", workspacePath: "/ws", workspaceIdentity: "identity-ab" })],
    total: 1,
    hasMore: false,
  });

  store.getState().invalidateWorkspaceKeys(["identity-a"]);

  const state = store.getState();
  assert.equal(state.resultsByQueryKey[queryKeyA], undefined);
  assert.notEqual(state.resultsByQueryKey[queryKeyAB], undefined);
});

test("republished items with equivalent nested fields keep the cached item reference", () => {
  const store = useTaskQueryCacheStore;
  store.getState().clearAll();

  const descriptor = makeWorkspaceDescriptor("/home/dev");
  const queryKey = buildTaskListCacheKeyFromDescriptor(descriptor);
  const firstItem = {
    ...makeTask({ taskId: "t1", workspacePath: "/home/dev" }),
    lastError: {
      message: "boom",
      code: "E_TIMEOUT",
      attribution: { source: "provider" as const, statusCode: 502 },
    },
    target: {
      sessionID: "s1",
      targetID: "g1",
      objective: "ship it",
      summaryTitle: null,
      status: "active" as const,
      tokenBudget: null,
      tokensUsed: 3,
      timeUsedSeconds: 5,
      time: { created: 1, updated: 2 },
    },
  };
  store.getState().setQueryResult({
    queryKey,
    descriptor,
    items: [firstItem],
    total: 1,
    hasMore: false,
  });
  const firstRef = store.getState().taskMetaByEntityKey["/home/dev::t1"];
  assert.ok(firstRef);

  // republish 场景：全新对象引用、嵌套字段键序不同但内容一致。
  const republishedItem = {
    target: {
      time: { updated: 2, created: 1 },
      timeUsedSeconds: 5,
      tokensUsed: 3,
      tokenBudget: null,
      status: "active" as const,
      summaryTitle: null,
      objective: "ship it",
      targetID: "g1",
      sessionID: "s1",
    },
    lastError: {
      attribution: { statusCode: 502, source: "provider" as const },
      code: "E_TIMEOUT",
      message: "boom",
    },
    ...makeTask({ taskId: "t1", workspacePath: "/home/dev" }),
  };
  store.getState().setQueryResult({
    queryKey,
    descriptor,
    items: [republishedItem],
    total: 1,
    hasMore: false,
  });
  assert.equal(store.getState().taskMetaByEntityKey["/home/dev::t1"], firstRef);

  // 嵌套字段真实变化时必须换新引用，否则下游 memo 会读到陈旧内容。
  const changedItem = {
    ...republishedItem,
    lastError: { message: "boom twice", code: "E_TIMEOUT" },
  };
  store.getState().setQueryResult({
    queryKey,
    descriptor,
    items: [changedItem],
    total: 1,
    hasMore: false,
  });
  const changedRef = store.getState().taskMetaByEntityKey["/home/dev::t1"];
  assert.notEqual(changedRef, firstRef);
  assert.equal(changedRef.lastError?.message, "boom twice");
});

test("activity sidecar equivalence drives reference reuse without JSON key-order sensitivity", () => {
  const store = useTaskQueryCacheStore;
  store.getState().clearAll();

  const descriptor = makeWorkspaceDescriptor("/home/dev");
  const queryKey = buildTaskListCacheKeyFromDescriptor(descriptor);
  const baseTask = makeTask({ taskId: "t1", workspacePath: "/home/dev" });
  const activity = {
    phase: "running" as const,
    lastActivityAt: 10,
    hasBackgroundWork: false,
    pendingInteractions: { permissionCount: 1, userInputCount: 0 },
    workflowActivity: {
      runs: [
        {
          runId: "r1",
          status: "running" as const,
          phases: [{ name: "build", status: "running" as const, alongside: [0] }],
          agentsWorking: 2,
        },
      ],
    },
  };
  store.getState().setQueryResult({
    queryKey,
    descriptor,
    items: [attachTaskListRowActivity(baseTask, activity)],
    total: 1,
    hasMore: false,
  });
  const firstRef = store.getState().taskMetaByEntityKey["/home/dev::t1"];
  assert.ok(firstRef);

  // 等价 sidecar（全新对象、字段值一致）应保留旧引用。
  const equivalentActivity = {
    hasBackgroundWork: false,
    lastActivityAt: 10,
    phase: "running" as const,
    pendingInteractions: { userInputCount: 0, permissionCount: 1 },
    workflowActivity: {
      runs: [
        {
          agentsWorking: 2,
          phases: [{ status: "running" as const, name: "build", alongside: [0] }],
          status: "running" as const,
          runId: "r1",
        },
      ],
    },
  };
  store.getState().setQueryResult({
    queryKey,
    descriptor,
    items: [attachTaskListRowActivity({ ...baseTask }, equivalentActivity)],
    total: 1,
    hasMore: false,
  });
  assert.equal(store.getState().taskMetaByEntityKey["/home/dev::t1"], firstRef);

  // phase 变化属于内容变化，必须换新引用。
  store.getState().setQueryResult({
    queryKey,
    descriptor,
    items: [
      attachTaskListRowActivity(
        { ...baseTask },
        { ...equivalentActivity, phase: "completedSuccess" },
      ),
    ],
    total: 1,
    hasMore: false,
  });
  assert.notEqual(store.getState().taskMetaByEntityKey["/home/dev::t1"], firstRef);
});

test("search snippet records stay referentially stable across equivalent republishes", () => {
  const store = useTaskQueryCacheStore;
  store.getState().clearAll();

  const descriptor = buildTaskListCacheDescriptor({
    kind: "timeline",
    workspaceScopes: [{ workspacePath: "/home/dev" }],
    sortBy: "updated",
    search: "ship",
    expanded: false,
    visibleLimit: null,
  });
  const queryKey = buildTaskListCacheKeyFromDescriptor(descriptor);
  store.getState().setQueryResult({
    queryKey,
    descriptor,
    items: [
      {
        ...makeTask({ taskId: "t1", workspacePath: "/home/dev" }),
        searchSnippet: "ship it",
        searchSnippets: ["ship it", "shipment"],
      },
    ],
    total: 1,
    hasMore: false,
  });
  const firstEntry = store.getState().resultsByQueryKey[queryKey];
  assert.ok(firstEntry);

  // 键序不同但内容一致的 snippet record 应视为等价，不换 result 引用。
  store.getState().setQueryResult({
    queryKey,
    descriptor,
    items: [
      {
        searchSnippets: ["ship it", "shipment"],
        searchSnippet: "ship it",
        ...makeTask({ taskId: "t1", workspacePath: "/home/dev" }),
      },
    ],
    total: 1,
    hasMore: false,
  });
  assert.equal(store.getState().resultsByQueryKey[queryKey], firstEntry);
});
