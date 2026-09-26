// topicSubscriptionRecovery 决策表测试：状态机保持纯函数（无 IO/timer），
// 这里直接驱动事件并断言输出决策，覆盖两个投影 store 收敛前的全部分叉语义：
// gap→resume、连续失败升级 forceSnapshot、notOwned 特判、runtime restart 退避
// 序列、内容确定性失败终态与瞬时/慢速两张退避表。
import assert from "node:assert/strict";
import test from "node:test";
import { SUBSCRIPTION_CONTENT_REJECTED } from "@zcode/shared/zcode-protocol-v4";
import {
  classifyDeltaContinuity,
  errorRecoveryRetryDelayMs,
  INITIAL_RUNTIME_RESTART_BACKOFF_STATE,
  isSubscriptionNotOwnedErrorMessage,
  resolveSubscriptionVisibility,
  runtimeRestartReconnectDelayMs,
  TopicSubscriptionRecoveryMachine,
  transientSubscribeRetryDelayMs,
} from "../src/v4/topicSubscriptionRecovery.js";

// ── 断档检测决策表 ──────────────────────────────────────────────────────────

test("classifyDeltaContinuity: 衔接/重复/断档三分", () => {
  // 区间衔接（fromSeq == 水位，toSeq 推进）
  assert.equal(classifyDeltaContinuity(5, 5, 8), "apply");
  // 迟到/重复（toSeq ≤ 水位）静默丢弃
  assert.equal(classifyDeltaContinuity(5, 3, 4), "duplicate");
  assert.equal(classifyDeltaContinuity(5, 5, 5), "duplicate");
  // 断档不猜（fromSeq ≠ 水位）
  assert.equal(classifyDeltaContinuity(5, 6, 8), "gap");
  assert.equal(classifyDeltaContinuity(5, 4, 8), "gap");
  // 无水位（delta 不能拼到空状态）
  assert.equal(classifyDeltaContinuity(null, 0, 5), "gap");
});

// ── 退避表 ──────────────────────────────────────────────────────────────────

test("瞬时订阅退避: 250ms/1s/3s 后耗尽返回 null", () => {
  assert.equal(transientSubscribeRetryDelayMs(0), 250);
  assert.equal(transientSubscribeRetryDelayMs(1), 1_000);
  assert.equal(transientSubscribeRetryDelayMs(2), 3_000);
  assert.equal(transientSubscribeRetryDelayMs(3), null);
});

test("错误恢复退避: 5s/15s/60s，超表钳制在末档", () => {
  assert.equal(errorRecoveryRetryDelayMs(0), 5_000);
  assert.equal(errorRecoveryRetryDelayMs(1), 15_000);
  assert.equal(errorRecoveryRetryDelayMs(2), 60_000);
  assert.equal(errorRecoveryRetryDelayMs(7), 60_000);
});

test("runtime restart 退避: 首跳立即、burst 指数、30s 稳定后复位、5s 封顶", () => {
  const t0 = 1_000_000;
  // 首跳（初始 lastRestartAt=0 距今远超 30s，视为 burst 外）
  const first = runtimeRestartReconnectDelayMs(INITIAL_RUNTIME_RESTART_BACKOFF_STATE, t0);
  assert.equal(first.delayMs, 0);
  assert.equal(first.state.burstCount, 1);
  // 同一 burst 内连续 restart：100 → 200 → 400
  let state = first.state;
  assert.equal(runtimeRestartReconnectDelayMs(state, t0 + 1_000).delayMs, 100);
  state = runtimeRestartReconnectDelayMs(state, t0 + 1_100).state;
  assert.equal(runtimeRestartReconnectDelayMs(state, t0 + 1_200).delayMs, 200);
  state = runtimeRestartReconnectDelayMs(state, t0 + 1_300).state;
  assert.equal(runtimeRestartReconnectDelayMs(state, t0 + 1_400).delayMs, 400);
  // 指数封顶 5s
  const deep = runtimeRestartReconnectDelayMs({ burstCount: 20, lastRestartAt: t0 }, t0 + 1_000);
  assert.equal(deep.delayMs, 5_000);
  // 稳定 30s 后恢复首跳立即重连
  const quiet = runtimeRestartReconnectDelayMs({ burstCount: 5, lastRestartAt: t0 }, t0 + 31_000);
  assert.equal(quiet.delayMs, 0);
  assert.equal(quiet.state.burstCount, 1);
});

// ── 杂项纯函数 ──────────────────────────────────────────────────────────────

test("notOwned 文案判定", () => {
  assert.equal(isSubscriptionNotOwnedErrorMessage("fault.subscription.notOwned"), true);
  assert.equal(isSubscriptionNotOwnedErrorMessage("fault.subscription.recoveryFailed"), false);
});

test("订阅 visibility 只按订阅瞬间可见性取值", () => {
  assert.equal(resolveSubscriptionVisibility("visible"), "foreground");
  assert.equal(resolveSubscriptionVisibility("hidden"), "background");
  assert.equal(resolveSubscriptionVisibility("prerender"), "background");
  assert.equal(resolveSubscriptionVisibility(undefined), "background");
});

// ── recovery flight 决策表 ─────────────────────────────────────────────────

test("gap → 先带水位 resume；ACK 后未见到 recovery 帧则布防 deadline", () => {
  const machine = new TopicSubscriptionRecoveryMachine();
  const decision = machine.requestRecovery({
    subscriptionId: "sub-1",
    recoveryEvent: false,
    contentFault: false,
  });
  assert.deepEqual(decision, { kind: "resync", forceSnapshot: false });
  const token = machine.onResyncIssued(false);
  assert.equal(machine.isActiveToken(token), true);
  const snapshot = machine.snapshot();
  assert.equal(snapshot?.requestInFlight, true);
  assert.equal(snapshot?.forceSnapshot, false);

  // ACK=resume 且尚无有效帧：不升级，布防 deadline 等 logical frame
  const afterAck = machine.onResyncAck("resume");
  assert.equal(afterAck.kind, "none");
  assert.equal(machine.deadlineArmed, true);
  assert.equal(machine.active, true);
});

test("recovery 帧已见后再 ACK：flight 正常收口", () => {
  const machine = new TopicSubscriptionRecoveryMachine();
  machine.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: false });
  const token = machine.onResyncIssued(false);
  // 帧先于 Promise continuation 到达
  const afterFrame = machine.onRecoveryFrameSeen();
  assert.equal(afterFrame.kind, "none");
  const afterAck = machine.onResyncAck("resume");
  assert.equal(afterAck.kind, "none");
  assert.equal(machine.active, false);
  assert.equal(machine.deadlineArmed, false);
  assert.equal(machine.isActiveToken(token), false);
});

test("post-recovery online gap：帧已见 + 水位推进 → ACK 收口时开 successor flight（不带 forceSnapshot）", () => {
  const machine = new TopicSubscriptionRecoveryMachine();
  machine.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: false });
  machine.onResyncIssued(false);
  machine.onRecoveryFrameSeen();
  machine.onOnlineFrameDuringFlight("deltas", true);
  const decision = machine.onResyncAck("resume");
  assert.deepEqual(decision, { kind: "resync", forceSnapshot: false });
});

test("post-recovery online gap：帧未见或水位未推进 → 不开 successor", () => {
  const machine = new TopicSubscriptionRecoveryMachine();
  machine.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: false });
  machine.onResyncIssued(false);
  // 帧未见：online 推进不计入；flight 保持打开等待自己的 recovery 帧
  machine.onOnlineFrameDuringFlight("deltas", true);
  assert.equal(machine.onResyncAck("resume").kind, "none");
  assert.equal(machine.active, true);
  assert.equal(machine.deadlineArmed, true);

  // 帧已见但水位未推进：同样不计入，flight 正常收口
  const second = new TopicSubscriptionRecoveryMachine();
  second.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: false });
  second.onResyncIssued(false);
  second.onRecoveryFrameSeen();
  second.onOnlineFrameDuringFlight("deltas", false);
  assert.equal(second.onResyncAck("resume").kind, "none");
  assert.equal(second.active, false);
});

test("连续失败升级：recovery 通道断档 → upgradePending → ACK=resume 后强制 snapshot；再失败终态", () => {
  const machine = new TopicSubscriptionRecoveryMachine();
  machine.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: false });
  machine.onResyncIssued(false);
  // resync 在途时 recovery 帧再次断档：不叠加 flight，记升级意图
  const pending = machine.requestRecovery({
    subscriptionId: "sub-1",
    recoveryEvent: true,
    contentFault: false,
  });
  assert.equal(pending.kind, "none");
  assert.equal(machine.snapshot()?.upgradePending, true);

  const upgraded = machine.onResyncAck("resume");
  assert.deepEqual(upgraded, { kind: "resync", forceSnapshot: true });
  machine.onResyncIssued(true);
  assert.equal(machine.snapshot()?.forceSnapshot, true);

  // forceSnapshot flight 内再次 recovery 失败：无更高档可升，fail closed
  const terminal = machine.requestRecovery({
    subscriptionId: "sub-1",
    recoveryEvent: true,
    contentFault: false,
  });
  assert.deepEqual(terminal, {
    kind: "failClosed",
    code: "fault.subscription.recoveryFailed",
    contentFault: false,
  });
  assert.equal(machine.active, false);
});

test("ACK=snapshot 后 recovery 通道再断档：无法升级，直接 fail closed", () => {
  const machine = new TopicSubscriptionRecoveryMachine();
  machine.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: false });
  machine.onResyncIssued(false);
  machine.onResyncAck("snapshot");
  const decision = machine.requestRecovery({
    subscriptionId: "sub-1",
    recoveryEvent: true,
    contentFault: false,
  });
  assert.deepEqual(decision, {
    kind: "failClosed",
    code: "fault.subscription.recoveryFailed",
    contentFault: false,
  });
});

test("deadline 超时：resume 档升级 forceSnapshot；snapshot 档终态（超时是传输症状，不计内容失败）", () => {
  const machine = new TopicSubscriptionRecoveryMachine();
  machine.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: false });
  machine.onResyncIssued(false);
  machine.onResyncAck("resume");
  assert.equal(machine.deadlineArmed, true);
  // 超时 → 升级
  const upgraded = machine.onFrameDeadlineElapsed();
  assert.deepEqual(upgraded, { kind: "resync", forceSnapshot: true });
  machine.onResyncIssued(true);
  machine.onResyncAck("snapshot");
  // 已收帧的超时是 no-op
  machine.onRecoveryFrameSeen();
  assert.equal(machine.onFrameDeadlineElapsed().kind, "none");
  assert.equal(machine.active, false);

  // 无帧的 snapshot flight 超时 → 终态 recoveryFrameTimedOut
  const second = new TopicSubscriptionRecoveryMachine();
  second.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: false });
  second.onResyncIssued(true);
  second.onResyncAck("snapshot");
  const timeout = second.onFrameDeadlineElapsed();
  assert.deepEqual(timeout, {
    kind: "failClosed",
    code: "fault.subscription.recoveryFrameTimedOut",
    contentFault: false,
  });
});

test("内容确定性失败：跳过 resume 档直接强制 snapshot；终态 code=contentRejected 且保留 contentFault 标记", () => {
  const machine = new TopicSubscriptionRecoveryMachine();
  const first = machine.requestRecovery({
    subscriptionId: "sub-1",
    recoveryEvent: true,
    contentFault: true,
  });
  assert.deepEqual(first, { kind: "resync", forceSnapshot: true });
  machine.onResyncIssued(true);

  // forceSnapshot flight 途中再遇瞬态 fault（recoveryEvent）：无档可升 → 终态归内容失败
  const terminal = machine.requestRecovery({
    subscriptionId: "sub-1",
    recoveryEvent: true,
    contentFault: false,
  });
  assert.deepEqual(terminal, {
    kind: "failClosed",
    code: SUBSCRIPTION_CONTENT_REJECTED,
    contentFault: true,
  });
  assert.equal(machine.active, false);
});

test("内容失败后混入瞬态 fault 不洗白终态；超时终态不被重标为内容失败", () => {
  // 瞬态 flight 中途出现内容失败：contentFault 粘住（后续终态归内容失败）
  const machine = new TopicSubscriptionRecoveryMachine();
  machine.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: false });
  machine.onResyncIssued(true);
  machine.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: true });
  machine.onResyncAck("snapshot");
  // deadline 超时：contentEligible=false → code 保持传输症状，contentFault=false，
  // 不能把超时重标成 contentRejected（那会取消一次仍有意义的重试）
  const timeout = machine.onFrameDeadlineElapsed();
  assert.deepEqual(timeout, {
    kind: "failClosed",
    code: "fault.subscription.recoveryFrameTimedOut",
    contentFault: false,
  });

  // 内容失败粘住后，flight 内再遇 recovery 失败仍归内容终态（不被瞬态洗白）
  const second = new TopicSubscriptionRecoveryMachine();
  second.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: false });
  second.onResyncIssued(true);
  second.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: true });
  const terminal = second.requestRecovery({
    subscriptionId: "sub-1",
    recoveryEvent: true,
    contentFault: false,
  });
  assert.deepEqual(terminal, {
    kind: "failClosed",
    code: SUBSCRIPTION_CONTENT_REJECTED,
    contentFault: true,
  });
});

test("notOwned：flight 丢弃并指示携水位 fresh subscribe", () => {
  const machine = new TopicSubscriptionRecoveryMachine();
  machine.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: false });
  const token = machine.onResyncIssued(false);
  const decision = machine.onResyncError("notOwned", "fault.subscription.notOwned");
  assert.deepEqual(decision, { kind: "freshSubscribe", reason: "notOwned" });
  assert.equal(machine.active, false);
  assert.equal(machine.isActiveToken(token), false);
});

test("resync 传输性失败/运行时缺失：flight 丢弃，终态交 store", () => {
  const machine = new TopicSubscriptionRecoveryMachine();
  machine.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: false });
  machine.onResyncIssued(false);
  assert.deepEqual(machine.onResyncError("transient", "boom"), {
    kind: "resyncFailed",
    message: "boom",
  });
  assert.equal(machine.active, false);

  const second = new TopicSubscriptionRecoveryMachine();
  second.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: false });
  second.onResyncIssued(false);
  assert.deepEqual(second.onResyncError("runtimeUnavailable"), { kind: "runtimeUnavailable" });
  assert.equal(second.active, false);
});

test("换代 discard：旧 flight 的迟到 ACK/错误不得污染新 flight", () => {
  const machine = new TopicSubscriptionRecoveryMachine();
  machine.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: false });
  const staleToken = machine.onResyncIssued(false);
  machine.discard();
  assert.equal(machine.isActiveToken(staleToken), false);
  assert.equal(machine.onResyncAck("resume").kind, "none");
  assert.equal(machine.onResyncError("notOwned").kind, "freshSubscribe");

  // 同一订阅上的后继 flight：旧 token 失效，新 token 有效
  machine.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: false });
  const freshToken = machine.onResyncIssued(false);
  assert.equal(machine.isActiveToken(staleToken), false);
  assert.equal(machine.isActiveToken(freshToken), true);
});

test("普通 online gap 在 flight 存在时不叠加第二次恢复", () => {
  const machine = new TopicSubscriptionRecoveryMachine();
  machine.requestRecovery({ subscriptionId: "sub-1", recoveryEvent: false, contentFault: false });
  machine.onResyncIssued(false);
  const decision = machine.requestRecovery({
    subscriptionId: "sub-1",
    recoveryEvent: false,
    contentFault: false,
  });
  assert.equal(decision.kind, "none");
  assert.equal(machine.snapshot()?.upgradePending, false);
});
