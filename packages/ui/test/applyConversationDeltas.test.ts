import assert from "node:assert/strict";
import test from "node:test";
import {
  applyConversationDelta,
  applyConversationDeltas,
} from "../../shared/src/zcode-protocol-v4/apply.js";
import type {
  AssistantTextRow,
  ConversationRow,
  TurnHeaderRow,
  UserInputRow,
} from "../../shared/src/zcode-protocol-v4/rows.js";
import type { ConversationDelta } from "../../shared/src/zcode-protocol-v4/delta.js";
import type { ConversationSnapshot } from "../../shared/src/zcode-protocol-v4/snapshot.js";

// apply 只读写 rows 与顶层状态键；快照其余分区对本测试不可观察，用最小字面量 + as 收口。
function makeSnapshot(window: ConversationRow[]): ConversationSnapshot {
  return {
    protocolVersion: 1,
    sessionId: "session-1",
    logEpoch: "epoch-1",
    seq: 10,
    revision: 3,
    rows: {
      window,
      totalCount: window.length,
      firstRowId: window[0]?.rowId ?? null,
    },
  } as ConversationSnapshot;
}

function turnHeader(rowId: number, turnId: string): TurnHeaderRow {
  return {
    rowId,
    turnId,
    kind: "turnHeader",
    origin: "userInput",
    executionKind: "agent",
    state: "running",
    startedAt: 1_000,
    createdAt: 1_000,
    createdAtSeq: rowId,
  };
}

function userInputRow(rowId: number, turnId: string, text: string): UserInputRow {
  return {
    rowId,
    turnId,
    kind: "userInput",
    origin: "realUser",
    text,
    createdAt: 1_000 + rowId,
    createdAtSeq: rowId,
  };
}

function assistantTextRow(
  rowId: number,
  turnId: string,
  text: string,
  state: AssistantTextRow["state"] = "streaming",
): AssistantTextRow {
  return {
    rowId,
    turnId,
    kind: "assistantText",
    text,
    state,
    createdAt: 1_000 + rowId,
    createdAtSeq: rowId,
  };
}

function baseRows(): ConversationRow[] {
  return [
    turnHeader(1, "t1"),
    userInputRow(2, "t1", "你好"),
    assistantTextRow(3, "t1", "第一轮回答"),
    turnHeader(4, "t2"),
    userInputRow(5, "t2", "继续"),
    assistantTextRow(6, "t2", "流式"),
  ];
}

test("batch apply 与逐条不可变 apply 在混合操作序列上结果一致", () => {
  const appended = assistantTextRow(7, "t2", "追加");
  const upserted = assistantTextRow(6, "t2", "终态", "complete");
  const deltas: ConversationDelta[] = [
    { op: "row.delta", rowId: 6, path: "text", append: "输出" },
    { op: "row.upserted", row: upserted },
    { op: "row.appended", row: appended },
    { op: "row.delta", rowId: 7, path: "text", append: "！" },
    { op: "state.updated", patch: { revision: 4 } },
    { op: "row.upserted", row: assistantTextRow(3, "t1", "第一轮回答（旧轮终态）", "complete") },
    { op: "row.removed", fromRowId: 7 },
    { op: "row.appended", row: assistantTextRow(9, "t2", "rewind 后重答") },
    { op: "row.delta", rowId: 999, path: "text", append: "未加载行 no-op" },
  ];
  const snapshot = makeSnapshot(baseRows());
  let sequential = snapshot;
  for (const delta of deltas) {
    sequential = applyConversationDelta(sequential, delta);
  }
  assert.deepEqual(applyConversationDeltas(snapshot, deltas), sequential);
});

test("batch apply 不改写输入快照，未触碰行保持原引用", () => {
  const snapshot = makeSnapshot(baseRows());
  const originalWindow = [...snapshot.rows.window];
  const next = applyConversationDeltas(snapshot, [
    { op: "row.delta", rowId: 6, path: "text", append: "更多" },
    { op: "state.updated", patch: { revision: 5 } },
  ]);
  // 输入快照与输入行对象都不能被原地改写（不可变语义的底线）。
  assert.deepEqual(snapshot.rows.window, originalWindow);
  assert.equal(snapshot.rows.window[5].rowId, 6);
  assert.equal((snapshot.rows.window[5] as AssistantTextRow).text, "流式");
  assert.equal(snapshot.revision, 3);
  // 未触碰的行沿用输入引用；被 delta 命中的行必须换成新对象。
  for (let index = 0; index < 5; index += 1) {
    assert.equal(next.rows.window[index], snapshot.rows.window[index]);
  }
  assert.notEqual(next.rows.window[5], snapshot.rows.window[5]);
  assert.equal((next.rows.window[5] as AssistantTextRow).text, "流式更多");
});

test("仅状态键的批次复用输入 rows 引用，空/全 no-op 批次原样返回输入快照", () => {
  const snapshot = makeSnapshot(baseRows());
  const stateOnly = applyConversationDeltas(snapshot, [
    { op: "state.updated", patch: { revision: 4 } },
  ]);
  assert.notEqual(stateOnly, snapshot);
  assert.equal(stateOnly.rows, snapshot.rows);
  assert.equal(stateOnly.rows.window, snapshot.rows.window);

  assert.equal(applyConversationDeltas(snapshot, []), snapshot);
  const allNoOp = applyConversationDeltas(snapshot, [
    { op: "row.upserted", row: assistantTextRow(999, "t2", "未加载") },
    { op: "row.delta", rowId: 998, path: "text", append: "未加载" },
    // 窗口内最大 rowId 是 6；fromRowId 超过全部已加载行时才是 no-op。
    { op: "row.removed", fromRowId: 100 },
  ]);
  assert.equal(allNoOp, snapshot);
});

test("row.removed 裁掉整个有效分支时重置 totalCount/firstRowId，并与逐条结果一致", () => {
  const snapshot = makeSnapshot(baseRows());
  const deltas: ConversationDelta[] = [{ op: "row.removed", fromRowId: 1 }];
  const next = applyConversationDeltas(snapshot, deltas);
  assert.equal(next.rows.window.length, 0);
  assert.equal(next.rows.totalCount, 0);
  assert.equal(next.rows.firstRowId, null);
  let sequential = snapshot;
  for (const delta of deltas) {
    sequential = applyConversationDelta(sequential, delta);
  }
  assert.deepEqual(next, sequential);

  // 部分裁剪：t2 分支从中间截断，firstRowId 保留、totalCount 扣减。
  const partial = applyConversationDeltas(makeSnapshot(baseRows()), [
    { op: "row.removed", fromRowId: 6 },
  ]);
  assert.equal(partial.rows.window.length, 5);
  assert.equal(partial.rows.totalCount, 5);
  assert.equal(partial.rows.firstRowId, 1);
});

test("row.removed 之后追加的行重新建立首行，索引按裁剪后窗口工作", () => {
  const snapshot = makeSnapshot(baseRows());
  const appended = assistantTextRow(20, "t3", "新分支");
  const next = applyConversationDeltas(snapshot, [
    { op: "row.removed", fromRowId: 4 },
    { op: "row.appended", row: appended },
    { op: "row.delta", rowId: 20, path: "text", append: "…" },
  ]);
  assert.equal(next.rows.window.length, 4);
  assert.equal(next.rows.firstRowId, 1);
  // row.delta 会替换行对象，这里校验内容与 rowId 定位即可。
  assert.equal((next.rows.window[3] as AssistantTextRow).rowId, 20);
  assert.equal((next.rows.window[3] as AssistantTextRow).text, "新分支…");
});
