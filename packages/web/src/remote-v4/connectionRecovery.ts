/** 仅把网络中断和握手超时交给自动重连；明确的协议/配对拒绝留给用户处理。 */
export class RemoteConnectionError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "RemoteConnectionError";
  }
}

export function isRetryableRemoteError(error: unknown): boolean {
  return error instanceof RemoteConnectionError && error.retryable;
}

export function retryDelayMs(failedAttempts: number): number {
  return Math.min(30_000, 1_000 * 2 ** Math.min(Math.max(failedAttempts - 1, 0), 5));
}

export const RESUME_PROBE_AFTER_MS = 15_000;
export const RESUME_PROBE_TIMEOUT_MS = 8_000;

/** 前台心跳间隔：连接 OPEN 且页面可见时周期性发轻量 RPC 测 RTT，检测半开连接。 */
export const HEARTBEAT_INTERVAL_MS = 15_000;
/**
 * 单次心跳超时，同时充当 RTT 阈值：轻量命令（settingService.get）在健康链路上
 * 毫秒级返回；超过该值即计一次失败。与 RESUME_PROBE_TIMEOUT_MS 保持同量级。
 */
export const HEARTBEAT_TIMEOUT_MS = 8_000;
/** 连续失败达到该次数即判定半开，复用 replaceStaleConnection 换连接（≈45s 内检出）。 */
export const HEARTBEAT_MAX_CONSECUTIVE_FAILURES = 3;
