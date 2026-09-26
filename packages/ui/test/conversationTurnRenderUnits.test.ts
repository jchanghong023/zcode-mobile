// 运行方式（仓库根目录，显式指定 ui 的 tsconfig 以解析 @/ 别名）：
//   pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/conversationTurnRenderUnits.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { buildConversationTurnRenderUnits } from "../src/v4/conversationTurnRenderUnits.js";
import type {
  AssistantTextRow,
  ConversationRow,
  TurnHeaderRow,
  UserInputRow,
} from "../../shared/src/zcode-protocol-v4/rows.js";

function turnHeader(rowId: number, turnId: string, state: TurnHeaderRow["state"]): TurnHeaderRow {
  return {
    rowId,
    turnId,
    kind: "turnHeader",
    origin: "userInput",
    executionKind: "agent",
    state,
    startedAt: 1_000,
    ...(state === "running" ? {} : { endedAt: 2_000 }),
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

function assistantTextRow(rowId: number, turnId: string, text: string): AssistantTextRow {
  return {
    rowId,
    turnId,
    kind: "assistantText",
    text,
    state: "complete",
    createdAt: 1_000 + rowId,
    createdAtSeq: rowId,
  };
}

function conversationRows(): ConversationRow[] {
  return [
    turnHeader(1, "t1", "completedSuccess"),
    userInputRow(2, "t1", "你好"),
    assistantTextRow(3, "t1", "第一轮回答"),
    turnHeader(4, "t2", "running"),
  ];
}

test("输入数组引用未变时直接复用上次产出", () => {
  const rows = conversationRows();
  const first = buildConversationTurnRenderUnits(rows);
  assert.equal(buildConversationTurnRenderUnits(rows), first);
});

test("窗口数组重建但行引用未变时，未受影响 turn 的 unit 复用引用", () => {
  const rows = conversationRows();
  const first = buildConversationTurnRenderUnits([...rows]);
  // 模拟协议 apply：新 window 数组 + 未触碰行引用保持不变。
  const second = buildConversationTurnRenderUnits([...rows]);
  assert.equal(first.length, second.length);
  for (let index = 0; index < first.length; index += 1) {
    assert.equal(second[index], first[index]);
  }
});

test("单个 turn 的行引用变化只重建该 turn 的 unit", () => {
  const rows = conversationRows();
  const first = buildConversationTurnRenderUnits(rows);
  // rowId 3 属于 t1；模拟 row.delta 产出新行对象后，t1 重建、t2（仅 header）复用。
  const edited = rows.map((row) =>
    row.rowId === 3 ? { ...row, text: "被 row.delta 修改后的新行对象" } : row,
  );
  const second = buildConversationTurnRenderUnits(edited);
  assert.notEqual(second[0], first[0]);
  assert.equal(second[1], first[1]);
  assert.equal(second[0]?.latestAssistantTextRow?.text, "被 row.delta 修改后的新行对象");
});

test("nowMs 每秒推进时仅重建 running turn，其余 turn 引用稳定", () => {
  const rows = conversationRows();
  const first = buildConversationTurnRenderUnits(rows, { nowMs: 11_000 });
  assert.equal(first[0]?.isRunning, false);
  assert.equal(first[1]?.isRunning, true);
  assert.equal(first[1]?.workStatus?.durationMs, 10_000);
  const second = buildConversationTurnRenderUnits(rows, { nowMs: 12_000 });
  assert.equal(second[0], first[0]);
  assert.notEqual(second[1], first[1]);
  assert.equal(second[1]?.workStatus?.durationMs, 11_000);
  // 同一 nowMs 重复调用命中快路径。
  assert.equal(buildConversationTurnRenderUnits(rows, { nowMs: 12_000 }), second);
});

test("追加新 turn 后旧 turn 的 isLastTurn 正确迁移（缓存不跨位置误复用）", () => {
  const rows = conversationRows();
  const first = buildConversationTurnRenderUnits(rows, { nowMs: 11_000 });
  assert.equal(first[1]?.isLastTurn, true);
  const grown = [...rows, userInputRow(5, "t3", "第二轮提问"), assistantTextRow(6, "t3", "流式中")];
  const second = buildConversationTurnRenderUnits(grown, { nowMs: 11_000 });
  assert.equal(second.length, 3);
  assert.equal(second[1]?.isLastTurn, false);
  assert.equal(second[2]?.isLastTurn, true);
  // 位置未变的 t1 在追加后仍复用引用（draftIndex/unitsTotal 校验放行）。
  assert.equal(second[0], first[0]);
});

test("sessionPhase 变化使缓存整槽失效并产出正确终态裁决", () => {
  const rows = conversationRows();
  const live = buildConversationTurnRenderUnits(rows, { nowMs: 11_000 });
  const ended = buildConversationTurnRenderUnits(rows, {
    nowMs: 11_000,
    sessionPhase: "completedSuccess",
  });
  // 冷尾窗缺 header 的兜底依赖 sessionPhase；这里 t2 有 header，运行态仍以 header 为权威。
  assert.equal(ended[1]?.isRunning, true);
  assert.notEqual(ended[1], live[1]);
  // 换档后的重复调用重新命中缓存。
  assert.equal(
    buildConversationTurnRenderUnits(rows, { nowMs: 11_000, sessionPhase: "completedSuccess" }),
    ended,
  );
});
