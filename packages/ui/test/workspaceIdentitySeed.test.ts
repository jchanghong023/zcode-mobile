import assert from "node:assert/strict";
import test from "node:test";
import type { ZCodeTaskMeta } from "@zcode/shared";
import { createTaskSlice } from "../src/store/zcodeSessionStoreTaskSlice.js";
import {
  createDefaultWorkspaceState,
  type WorkspaceZCodeUIState,
  type ZCodeSessionStoreState,
} from "../src/store/zcodeSessionStoreTypes.js";
import { getWorkspaceState } from "../src/store/zcodeSessionStoreSelectors.js";

function makeTask(params: {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}): ZCodeTaskMeta {
  return {
    taskId: params.taskId,
    traceId: `trace-${params.taskId}`,
    title: `Task ${params.taskId}`,
    workspacePath: params.workspacePath,
    ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
    createdAt: 1,
    updatedAt: 2,
    mode: "build",
    provider: "glm",
  };
}

function createSessionStoreHarness(initialWorkspaces: Record<string, WorkspaceZCodeUIState>) {
  let state = { workspaces: initialWorkspaces } as unknown as ZCodeSessionStoreState;
  const slice = createTaskSlice((updater) => {
    const partial = updater(state);
    state = { ...state, ...partial } as ZCodeSessionStoreState;
  });
  return {
    slice,
    getState: () => state,
  };
}

function buildPathBucketWithRemoteTasks(): WorkspaceZCodeUIState {
  const pathState = createDefaultWorkspaceState("glm");
  pathState.configOptions = [
    {
      id: "model",
      name: "Model",
      type: "select",
      currentValue: "glm-max",
      options: [{ value: "glm-max", name: "GLM Max" }],
    },
  ];
  pathState.slashCommands = [{ name: "/init", description: "init workspace" }];
  pathState.taskListCache = [
    makeTask({ taskId: "task-1", workspacePath: "/home/dev", workspaceIdentity: "identity-a" }),
  ];
  return pathState;
}

test("usage frame arriving first seeds the identity bucket from the path bucket migration seed", () => {
  const harness = createSessionStoreHarness({ "/home/dev": buildPathBucketWithRemoteTasks() });

  // usage/contextWindow 是流式期间最早到达的帧之一；此前 identity 桶会用空默认桶创建，
  // path 桶的 configOptions/slashCommands 会在 identity 桶首次创建时永久丢失。
  harness.slice.setTaskUsage("/home/dev", "task-1", { size: 1000, used: 100 }, "identity-a");

  const identityState = (
    harness.getState().workspaces as Record<string, WorkspaceZCodeUIState | undefined>
  )["identity-a"];
  assert.ok(identityState, "identity bucket should be created by the usage frame");
  assert.deepEqual(
    identityState.configOptions,
    harness.getState().workspaces["/home/dev"]?.configOptions,
  );
  assert.deepEqual(identityState.slashCommands, [{ name: "/init", description: "init workspace" }]);
  assert.equal(identityState.taskRuntimeByTaskId["task-1"]?.usage?.used, 100);
});

test("contextWindow frame arriving first keeps the migration seed too", () => {
  const harness = createSessionStoreHarness({ "/home/dev": buildPathBucketWithRemoteTasks() });

  harness.slice.setTaskContextWindow("/home/dev", "task-1", 200000, "identity-a");

  const identityState = (
    harness.getState().workspaces as Record<string, WorkspaceZCodeUIState | undefined>
  )["identity-a"];
  assert.ok(identityState);
  assert.equal(identityState.configOptions?.length, 1);
  assert.equal(identityState.taskRuntimeByTaskId["task-1"]?.contextWindow, 200000);
  // path 桶保持原样，identity 写入不得污染 path 桶。
  assert.equal(
    getWorkspaceState(harness.getState(), "/home/dev", undefined).configOptions?.length,
    1,
  );
});

test("identity bucket is not recreated when an equal usage frame repeats", () => {
  const harness = createSessionStoreHarness({ "/home/dev": buildPathBucketWithRemoteTasks() });
  harness.slice.setTaskUsage("/home/dev", "task-1", { size: 1000, used: 100 }, "identity-a");
  const firstIdentityRef = (
    harness.getState().workspaces as Record<string, WorkspaceZCodeUIState | undefined>
  )["identity-a"];
  assert.ok(firstIdentityRef);

  harness.slice.setTaskUsage("/home/dev", "task-1", { size: 1000, used: 100 }, "identity-a");
  assert.equal(
    (harness.getState().workspaces as Record<string, WorkspaceZCodeUIState | undefined>)[
      "identity-a"
    ],
    firstIdentityRef,
  );
});
