// snapshot+delta+游标 topic（conversation / sessions-index）的共享订阅恢复状态机。
// 两个投影 store（conversationProjectionStore / sessionsIndexStore）各自实现过一套
// same-sub recovery flight，且已在细节上语义分叉；本文件把与投影内容无关的
// 「断档检测 → resume/forceSnapshot 升级 → 终态」决策收敛为单一实现。
//
// 纯度约束：本文件不 import 任何 IO（无 timer、无 logger、无 DOM），状态机只做
// 显式状态转移并输出决策（decision），副作用（transport.resync / setTimeout /
// setState）由 store 侧执行——决策表因此可以用 node:test 直接覆盖。
import { SUBSCRIPTION_CONTENT_REJECTED } from "@zcode/shared/zcode-protocol-v4";

// ── 断档检测 ────────────────────────────────────────────────────────────────

export type TopicDeltaContinuity = "apply" | "duplicate" | "gap";

/**
 * delta 帧与本地水位的衔接判定（两 store 同一规则，原各自内联实现）：
 * - `duplicate`：toSeq ≤ 水位（迟到/重复 logical frame），静默丢弃；
 * - `gap`：无水位（delta 不能拼到空状态）或 fromSeq ≠ 水位（断档不猜）；
 * - `apply`：区间衔接，可推进投影。
 */
export function classifyDeltaContinuity(
  watermarkSeq: number | null,
  fromSeq: number,
  toSeq: number,
): TopicDeltaContinuity {
  if (watermarkSeq !== null && toSeq <= watermarkSeq) return "duplicate";
  if (watermarkSeq === null || fromSeq !== watermarkSeq) return "gap";
  return "apply";
}

// ── 错误分类 ────────────────────────────────────────────────────────────────

/** resync 失败时 ownership 已分歧（scope 换代静默驱逐等），确定性失效而非瞬态故障。 */
export function isSubscriptionNotOwnedErrorMessage(message: string): boolean {
  return message.includes("fault.subscription.notOwned");
}

/**
 * runtime 换代/回收导致的瞬态 subscribe 失败文案集合（conversation 侧既定词表）。
 * 三种文案来自同一次回收：transport 关闭时 rejectAll 打断在途请求（transport closed），
 * 复用已回收 client 时 assertNotDisposed 早退（client disposed），以及 runtime 尚未
 * 重新拉起时的 fail-fast（runtime is not running）。
 */
export function isRuntimeRecycleSubscribeErrorMessage(message: string): boolean {
  return (
    // 冷订阅可能亲自拉起新 runtime；restart 令在途 ACK 失效后仍须有界重订，不能停在 error。
    message.includes("fault.subscription.runtimeRestarted") ||
    message.includes("ZCode agent transport closed") ||
    message.includes("ZCode Protocol client disposed") ||
    message.includes("ZCode Protocol client is disposed") ||
    message.includes("ZCode Agent runtime is not running")
  );
}

// ── 退避节奏 ────────────────────────────────────────────────────────────────

/**
 * 订阅瞬时失败（runtime 回收打断 / Host 冷启动配置锁）的有界快退避。
 * conversation 的 RUNTIME_RECYCLE_RETRY_DELAYS_MS 与 sessions-index 的
 * TRANSIENT_SUBSCRIBE_RETRY_DELAYS_MS 是同一张表，收敛为单一常量。
 */
export const TRANSIENT_SUBSCRIBE_RETRY_DELAYS_MS = [250, 1_000, 3_000] as const;

/** 返回第 attempt 次（0 起）瞬时重试的延迟；null = 快退避额度耗尽，交上层终态。 */
export function transientSubscribeRetryDelayMs(attempt: number): number | null {
  return TRANSIENT_SUBSCRIBE_RETRY_DELAYS_MS[attempt] ?? null;
}

/**
 * recovery fail-closed 后的慢退避重订阅（sessions-index 既定节奏）。
 * attempt 超出表长后钳制在最后一档（60s），避免反复失败时退避归零。
 */
export const ERROR_RECOVERY_RETRY_DELAYS_MS = [5_000, 15_000, 60_000] as const;

export function errorRecoveryRetryDelayMs(attempt: number): number {
  const clamped = Math.min(Math.max(attempt, 0), ERROR_RECOVERY_RETRY_DELAYS_MS.length - 1);
  return ERROR_RECOVERY_RETRY_DELAYS_MS[clamped]!;
}

/** runtime restart 重连退避（sessions-index 既定节奏，conversation 经 lifecycle 复用同一参数空间）。 */
export const RUNTIME_RESTART_RECONNECT_BASE_DELAY_MS = 100;
export const RUNTIME_RESTART_RECONNECT_MAX_DELAY_MS = 5_000;
export const RUNTIME_RESTART_BURST_RESET_MS = 30_000;

export interface RuntimeRestartBackoffState {
  burstCount: number;
  lastRestartAt: number;
}

export const INITIAL_RUNTIME_RESTART_BACKOFF_STATE: RuntimeRestartBackoffState = {
  burstCount: 0,
  lastRestartAt: 0,
};

/**
 * restart burst 合并退避：连续 restart 按次数指数退避（100ms 起、5s 封顶），
 * 稳定超过 RUNTIME_RESTART_BURST_RESET_MS 后恢复首跳立即重连。纯函数：传入当前
 * 状态与时钟，返回本次延迟与下一状态；定时器由调用方持有。
 */
export function runtimeRestartReconnectDelayMs(
  state: RuntimeRestartBackoffState,
  now: number,
): { delayMs: number; state: RuntimeRestartBackoffState } {
  const burstCount =
    now - state.lastRestartAt >= RUNTIME_RESTART_BURST_RESET_MS ? 0 : state.burstCount;
  const delayMs =
    burstCount === 0
      ? 0
      : Math.min(
          RUNTIME_RESTART_RECONNECT_BASE_DELAY_MS * 2 ** Math.min(burstCount - 1, 16),
          RUNTIME_RESTART_RECONNECT_MAX_DELAY_MS,
        );
  return { delayMs, state: { burstCount: burstCount + 1, lastRestartAt: now } };
}

// ── 订阅 QoS hint ──────────────────────────────────────────────────────────

/**
 * 订阅发起时的 visibility QoS hint。只做订阅瞬间的取值，不做运行时重订阅/升降级。
 * document.visibilityState 为 "visible" 时前台，其余（hidden/prerender/unloading）
 * 与非 DOM 环境一律 background（低频调度语义）。
 */
export function resolveSubscriptionVisibility(
  visibilityState: string | undefined,
): "foreground" | "background" {
  return visibilityState === "visible" ? "foreground" : "background";
}

/** store 侧读取当前页面可见性（无 document 环境返回 undefined，交默认档）。 */
export function readDocumentVisibilityState(): string | undefined {
  return typeof document === "undefined" ? undefined : document.visibilityState;
}

// ── same-sub recovery flight 状态机 ────────────────────────────────────────

/** 一次 recovery flight 的可观测状态快照（日志/测试用）。 */
export interface TopicRecoveryFlightSnapshot {
  subscriptionId: string;
  requestInFlight: boolean;
  ackReceived: boolean;
  validFrameSeen: boolean;
  upgradePending: boolean;
  ackMode: "snapshot" | "resume" | null;
  forceSnapshot: boolean;
  postRecoveryGapPending: boolean;
  contentFault: boolean;
  /** 已建议 store 布防 logical frame deadline（store 持有定时器并回灌超时事件）。 */
  deadlineArmed: boolean;
}

/** resync RPC 失败的分类（store 侧负责按自身词表分类后传入）。 */
export type TopicResyncErrorKind = "notOwned" | "runtimeUnavailable" | "transient";

/**
 * 状态机输出：store 侧按 kind 执行副作用。
 * - `resync`：发出/升级 same-sub resync（forceSnapshot 为请求档；store 结合
 *   hasAppliedBase 计算生效档并回灌 onResyncIssued）；
 * - `freshSubscribe`：ownership 已分歧（notOwned），丢 flight 携当前水位 fresh subscribe；
 * - `runtimeUnavailable`：runtime 已不存在，终态语义（dormant/error）由 store 决定；
 * - `resyncFailed`：flight 已丢弃的传输性失败，message 原样透传，终态（error 文案 /
 *   退避重订阅）由 store 决定；
 * - `failClosed`：确定性终态。code 已解析（内容确定性失败 → contentRejected）；
 *   contentFault 供 sessions-index 决定是否豁免退避重订阅。
 */
export type TopicRecoveryDecision =
  | { kind: "none" }
  | { kind: "resync"; forceSnapshot: boolean }
  | { kind: "freshSubscribe"; reason: "notOwned" }
  | { kind: "runtimeUnavailable" }
  | { kind: "resyncFailed"; message: string }
  | { kind: "failClosed"; code: string; contentFault: boolean };

interface TopicRecoveryFlight extends TopicRecoveryFlightSnapshot {
  /** flight 身份令牌：旧 flight 的迟到 ACK/错误不允许污染新 flight（对齐原 recovery 对象身份判定）。 */
  readonly token: number;
}

let nextRecoveryFlightToken = 1;

/**
 * active subscription 上的 single-flight 恢复状态机：
 * gap/assembly fault → 先带水位 resume 续传；resume 仍断档 → 升级 forceSnapshot；
 * forceSnapshot 仍失败 → fail closed。内容确定性失败跳过 resume 档直接强制 snapshot，
 * 它再被内容拒绝就停手（resume 只会把同一批读不懂的 delta 再投一遍）。
 *
 * 原两份实现逐字段同构（subscriptionId/ack/frame/deadline/contentFault），仅终态
 * 副作用不同——因此终态只输出决策，由各 store 落各自的状态写入。
 */
export class TopicSubscriptionRecoveryMachine {
  private flight: TopicRecoveryFlight | null = null;

  get active(): boolean {
    return this.flight !== null;
  }

  get deadlineArmed(): boolean {
    return this.flight?.deadlineArmed === true;
  }

  /** 当前 flight 快照（只读副本；无 flight 返回 null）。 */
  snapshot(): TopicRecoveryFlightSnapshot | null {
    const flight = this.flight;
    return flight === null
      ? null
      : {
          subscriptionId: flight.subscriptionId,
          requestInFlight: flight.requestInFlight,
          ackReceived: flight.ackReceived,
          validFrameSeen: flight.validFrameSeen,
          upgradePending: flight.upgradePending,
          ackMode: flight.ackMode,
          forceSnapshot: flight.forceSnapshot,
          postRecoveryGapPending: flight.postRecoveryGapPending,
          contentFault: flight.contentFault,
          deadlineArmed: flight.deadlineArmed,
        };
  }

  /** 换代/终态/关闭时丢弃整个 flight（deadline 同步由 store 完成）。 */
  discard(): void {
    this.flight = null;
  }

  /**
   * 请求恢复。`recoveryEvent=true` 表示事件本身来自 recovery 通道（recovery 帧断档/
   * recovery delivery fault）——同一 flight 内应升级而非重复排队；false 表示普通
   * online gap/fault，flight 已存在时不再叠加。
   */
  requestRecovery(input: {
    subscriptionId: string;
    recoveryEvent: boolean;
    contentFault: boolean;
  }): TopicRecoveryDecision {
    const existing = this.flight;
    if (existing === null) {
      this.flight = {
        token: nextRecoveryFlightToken++,
        subscriptionId: input.subscriptionId,
        requestInFlight: false,
        ackReceived: false,
        validFrameSeen: false,
        upgradePending: false,
        ackMode: null,
        forceSnapshot: false,
        postRecoveryGapPending: false,
        contentFault: input.contentFault,
        deadlineArmed: false,
      };
      // 内容失败跳过 resume 档直接强制 snapshot；瞬态失败仍按阶梯先试 resume。
      return { kind: "resync", forceSnapshot: input.contentFault };
    }
    // 一旦本次 flight 里出现过内容失败，终态就归内容失败：后续瞬态 fault 不该把它洗白。
    if (input.contentFault) existing.contentFault = true;
    if (!input.recoveryEvent) return { kind: "none" };
    if (existing.forceSnapshot) {
      return this.failClosed("fault.subscription.recoveryFailed");
    }
    // recovery logical/fault 可早于 ACK Promise continuation；记住升级意图，
    // ACK=resume 后立即 force snapshot。普通 burst gap 不设置此标记。
    if (existing.requestInFlight || !existing.ackReceived) {
      existing.upgradePending = true;
      return { kind: "none" };
    }
    if (existing.ackMode === "resume") return { kind: "resync", forceSnapshot: true };
    return this.failClosed("fault.subscription.recoveryFailed");
  }

  /**
   * store 真正发出 transport.resync 前回灌：登记 in-flight 与生效档位
   * （forceSnapshot 为「请求档 || !hasAppliedBase」的生效值，由 store 计算）。
   * 返回 flight 令牌，供 RPC continuation 校验该次 resync 是否仍属于当前 flight。
   */
  onResyncIssued(forceSnapshot: boolean): number {
    const flight = this.flight;
    // requestRecovery 已保证 flight 存在；防御性兜底与原实现一致（无 flight 即不登记）。
    if (flight === null) throw new Error("topic recovery flight missing at resync issuance");
    flight.requestInFlight = true;
    flight.ackReceived = false;
    flight.ackMode = null;
    flight.upgradePending = false;
    flight.validFrameSeen = false;
    flight.forceSnapshot = forceSnapshot;
    flight.postRecoveryGapPending = false;
    flight.deadlineArmed = false;
    return flight.token;
  }

  /** 该令牌的 resync 是否仍属于当前 flight（对齐原 `this.recovery !== recovery` 身份判定）。 */
  isActiveToken(token: number): boolean {
    return this.flight !== null && this.flight.token === token;
  }

  /** resync ACK 到达（subscriptionId 一致性由 store 先行校验）。 */
  onResyncAck(mode: "snapshot" | "resume"): TopicRecoveryDecision {
    const flight = this.flight;
    if (flight === null) return { kind: "none" };
    flight.requestInFlight = false;
    flight.ackReceived = true;
    flight.ackMode = mode;
    return this.settle();
  }

  /** resync 失败：丢弃 flight 并按失败类别输出决策（message 原样透传给 store 终态）。 */
  onResyncError(kind: TopicResyncErrorKind, message = ""): TopicRecoveryDecision {
    this.flight = null;
    if (kind === "notOwned") return { kind: "freshSubscribe", reason: "notOwned" };
    if (kind === "runtimeUnavailable") return { kind: "runtimeUnavailable" };
    return { kind: "resyncFailed", message };
  }

  /** recovery logical frame 已见（对齐原 markRecoveryFrameSeen：记录后立即收口判定）。 */
  onRecoveryFrameSeen(): TopicRecoveryDecision {
    const flight = this.flight;
    if (flight === null) return { kind: "none" };
    flight.validFrameSeen = true;
    return this.settle();
  }

  /** store 的 logical frame deadline 到期（传输症状，不计入内容失败终态）。 */
  onFrameDeadlineElapsed(): TopicRecoveryDecision {
    const flight = this.flight;
    if (flight === null || flight.validFrameSeen) return { kind: "none" };
    flight.deadlineArmed = false;
    if (!flight.forceSnapshot) return { kind: "resync", forceSnapshot: true };
    return this.failClosed("fault.subscription.recoveryFrameTimedOut", { contentEligible: false });
  }

  /**
   * recovery reservation 之后的 online 帧旁路：online snapshot 本身是完整权威状态
   * （store 侧直接 apply），deltas 只在推进水位且 flight 已见过有效帧时标记
   * postRecoveryGapPending——ACK 收口时再开 successor flight。
   */
  onOnlineFrameDuringFlight(payloadKind: "snapshot" | "deltas", advancesWatermark: boolean): void {
    const flight = this.flight;
    if (flight === null || payloadKind !== "deltas" || !advancesWatermark) return;
    flight.postRecoveryGapPending ||= flight.validFrameSeen;
  }

  private settle(): TopicRecoveryDecision {
    const flight = this.flight;
    if (flight === null || !flight.ackReceived || flight.requestInFlight) {
      return { kind: "none" };
    }
    if (flight.upgradePending) {
      flight.deadlineArmed = false;
      if (!flight.forceSnapshot && flight.ackMode === "resume") {
        return { kind: "resync", forceSnapshot: true };
      }
      return this.failClosed("fault.subscription.recoveryFailed");
    }
    if (flight.validFrameSeen) {
      flight.deadlineArmed = false;
      if (flight.postRecoveryGapPending) return { kind: "resync", forceSnapshot: false };
      this.flight = null;
      return { kind: "none" };
    }
    // ACK 已收但 logical frame 未到：布防 deadline（幂等；store 侧同步定时器）。
    flight.deadlineArmed = true;
    return { kind: "none" };
  }

  /**
   * 终态失败。`contentEligible: false` 给**超时**终态用：deadline 没等到 recovery 帧
   * 是传输症状，即使本次 flight 起因是内容失败，也不该被重标成 contentRejected——
   * 那会连带取消一次仍然有意义的重试。
   */
  private failClosed(
    reasonCode: string,
    options: { contentEligible?: boolean } = {},
  ): TopicRecoveryDecision {
    const flight = this.flight;
    this.flight = null;
    const contentFault = flight?.contentFault === true && options.contentEligible !== false;
    return {
      kind: "failClosed",
      code: contentFault ? SUBSCRIPTION_CONTENT_REJECTED : reasonCode,
      contentFault,
    };
  }
}
