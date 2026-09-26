// sessions-index 传输面（desktop/host 实现）：桥到 IZCodeAgentService 的 v4 sessions-index 转发面
// （与 agentConversationTransport 同构；web 直连 relay 时换实现即可）。
import type { IZCodeAgentService } from "@zcode/services";
import {
  sessionsIndexTopicFrameSchema,
  TopicWireFrameAssembler,
  type ConversationResyncParams,
  type SessionsIndexTopicFrame,
  type SessionsIndexTopicWireCandidate,
  type TopicFrameDeliveryKind,
  type V4ConversationResyncResult,
  type V4SessionsIndexSubscribeResult,
} from "@zcode/shared/zcode-protocol-v4";
import { sessionsIndexTopic } from "@zcode/shared/zcode-protocol-v4";
import { logger } from "@/logger.js";
import { ensureAgentV4ConnectionHandshake } from "@/v4/agentV4ConnectionHandshake.js";
import { createAckActivationBarrier } from "@/v4/ackActivationBarrier.js";
import { createTopicWireDecoder } from "@/v4/topicWireDecoder.js";

export interface SessionsIndexTransport {
  subscribe(params: {
    base?: { logEpoch: string; seq: number };
    visibility?: "foreground" | "background";
  }): Promise<V4SessionsIndexSubscribeResult>;
  activate(subscriptionId: string): void;
  resync(params: ConversationResyncParams): Promise<V4ConversationResyncResult>;
  unsubscribe(subscriptionId: string): Promise<void>;
  onFrame(
    listener: (
      frame: SessionsIndexTopicFrame,
      context?: { deliveryKind: TopicFrameDeliveryKind },
    ) => void,
  ): () => void;
  onAssemblyFault(
    listener: (fault: {
      topic: string;
      subscriptionId: string;
      reasonCode?: string;
      deliveryKind?: TopicFrameDeliveryKind;
    }) => void,
  ): () => void;
  onRuntimeRestart(listener: () => void): () => void;
  onRuntimeLifecycle?: (listener: (state: "available" | "unavailable") => void) => () => void;
}

interface AgentSessionsIndexTransportTarget {
  workspacePath: string;
  workspaceIdentity?: string;
}

type SessionsIndexV4AgentService = Pick<
  IZCodeAgentService,
  | "subscribeSessionsIndexV4"
  | "resyncSessionsIndexV4"
  | "unsubscribeSessionsIndexV4"
  | "onDynamicSessionsIndexFrame"
  | "onAgentRuntimeRestarted"
> &
  Partial<
    Pick<
      IZCodeAgentService,
      "helloConversationV4" | "initializeConversationV4" | "onAgentRuntimeLifecycle"
    >
  >;

/** 一条 host 连接（= 一个 workspace）上的 sessions-index 传输面。 */
export function createAgentSessionsIndexTransport(
  agentService: SessionsIndexV4AgentService,
  target: AgentSessionsIndexTransportTarget,
): SessionsIndexTransport {
  const workspace = {
    workspacePath: target.workspacePath,
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
  };
  const ensureHandshake = () => {
    if (!agentService.helloConversationV4 || !agentService.initializeConversationV4) {
      return Promise.reject(new Error("fault.connection.handshakeUnavailable"));
    }
    return ensureAgentV4ConnectionHandshake(
      agentService as Pick<IZCodeAgentService, "helloConversationV4" | "initializeConversationV4">,
    );
  };
  const topic = sessionsIndexTopic(target.workspaceIdentity?.trim() || target.workspacePath);
  const listeners = new Set<
    (frame: SessionsIndexTopicFrame, context?: { deliveryKind: TopicFrameDeliveryKind }) => void
  >();
  const faultListeners = new Set<
    (fault: {
      topic: string;
      subscriptionId: string;
      reasonCode?: string;
      deliveryKind?: TopicFrameDeliveryKind;
    }) => void
  >();
  const restartListeners = new Set<() => void>();
  const runtimeLifecycleListeners = new Set<(state: "available" | "unavailable") => void>();
  const decoder = createTopicWireDecoder(
    new TopicWireFrameAssembler(sessionsIndexTopicFrameSchema),
    (frame: SessionsIndexTopicFrame, deliveryKind) => {
      for (const listener of listeners) listener(frame, { deliveryKind });
    },
    (fault) => {
      for (const listener of faultListeners) listener(fault);
    },
  );
  const barrier = createAckActivationBarrier<SessionsIndexTopicWireCandidate>((wire) => {
    decoder.accept(wire);
  });
  let upstream: { dispose(): void } | null = null;
  let restartUpstream: { dispose(): void } | null = null;
  let lifecycleUpstream: { dispose(): void } | null = null;
  let activeSubscriptionId: string | null = null;
  let runtimeGeneration = 0;
  const targetWorkspaceKey = target.workspaceIdentity?.trim() || target.workspacePath;
  // runtime 换代的唯一收口：generation 递增 + ownership/assembler 原子失效只在
  // onAgentRuntimeRestarted（新进程已 spawn、可安全重订）做一次。原实现在
  // onRuntimeLifecycle 里也递增并清理——lifecycle 的 available 不是旧 ownership 的
  // 失效边界（冷启动「pending → available → ACK」会把合法 ACK 误判 stale，服务端
  // zcodeAgentConnectionScope 已有同一结论），且同一次重启会经两个通道重复递增
  // （generation 双跳）。统一为 agentConversationTransport 的注释规则：lifecycle
  // 只转发、不动 runtimeGeneration/barrier/decoder。
  const ensureRuntimeRestartUpstream = () => {
    restartUpstream ??= agentService.onAgentRuntimeRestarted((event) => {
      if (event.workspaceKey !== targetWorkspaceKey) return;
      runtimeGeneration += 1;
      barrier.clear();
      decoder.clear();
      activeSubscriptionId = null;
      for (const restartListener of restartListeners) restartListener();
    });
  };
  // restart 上游同时服务 restart/lifecycle 两个通道的换代清理；两个 listener 集合
  // 都清空后才允许拆上游，避免「restart listener 先注销、lifecycle 仍活跃」的窗口里
  // 漏掉下一次 restart 的 ownership 失效。
  const disposeRuntimeRestartUpstreamIfIdle = () => {
    if (restartListeners.size === 0 && runtimeLifecycleListeners.size === 0) {
      restartUpstream?.dispose();
      restartUpstream = null;
    }
  };
  return {
    async subscribe(params) {
      await ensureHandshake();
      const pending = barrier.begin(topic);
      const subscribeRuntimeGeneration = runtimeGeneration;
      try {
        const result = await agentService.subscribeSessionsIndexV4({
          ...workspace,
          runtimePolicy: "existing-only",
          ...(params.base ? { base: params.base } : {}),
          ...(params.visibility ? { visibility: params.visibility } : {}),
        });
        if (subscribeRuntimeGeneration !== runtimeGeneration) {
          barrier.cancel(pending);
          throw new Error("fault.subscription.runtimeRestarted");
        }
        try {
          barrier.bind(pending, result.ack.subscriptionId);
        } catch (error) {
          // ACK 前 physical batch 越界后不能用残缺初始态激活 store。
          try {
            await agentService.unsubscribeSessionsIndexV4({
              ...workspace,
              subscriptionId: result.ack.subscriptionId,
              runtimePolicy: "existing-only",
            });
          } catch (cleanupError) {
            logger.warn("[v4-sessions-index] failed to undo rejected subscription", cleanupError);
          }
          throw error;
        }
        return result;
      } catch (error) {
        barrier.cancel(pending);
        throw error;
      }
    },
    activate(subscriptionId) {
      const activation = barrier.activate(subscriptionId);
      if (activation) activeSubscriptionId = subscriptionId;
      if (activation?.previousSubscriptionId) {
        decoder.discard(activation.topic, activation.previousSubscriptionId);
      }
    },
    async resync(params) {
      await ensureHandshake();
      if (activeSubscriptionId !== params.subscriptionId) {
        throw new Error("fault.subscription.notOwned");
      }
      decoder.recover(topic, params.subscriptionId);
      return agentService.resyncSessionsIndexV4({
        ...workspace,
        subscriptionId: params.subscriptionId,
        base: params.base,
        runtimePolicy: "existing-only",
        ...(params.forceSnapshot !== undefined ? { forceSnapshot: params.forceSnapshot } : {}),
      });
    },
    async unsubscribe(subscriptionId) {
      // 本地 ownership 先释放；旧 service proxy 的 handshake/RPC 已失败时也不能继续投帧。
      barrier.forget(subscriptionId);
      if (activeSubscriptionId === subscriptionId) activeSubscriptionId = null;
      decoder.discard(topic, subscriptionId);
      await ensureHandshake();
      return agentService.unsubscribeSessionsIndexV4({
        ...workspace,
        subscriptionId,
        runtimePolicy: "existing-only",
      });
    },
    onFrame(listener) {
      listeners.add(listener);
      upstream ??= agentService.onDynamicSessionsIndexFrame(workspace)((frame) =>
        barrier.accept(frame),
      );
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          upstream?.dispose();
          upstream = null;
        }
      };
    },
    onAssemblyFault(listener) {
      faultListeners.add(listener);
      return () => faultListeners.delete(listener);
    },
    onRuntimeRestart(listener) {
      restartListeners.add(listener);
      // 换代清理（generation++/barrier/decoder）必须随任一 runtime 通道的首次订阅就位：
      // 本 transport 的消费方（sessionsIndexStore）按「有 lifecycle 就不订阅 restart」
      // 二选一，若只在 onRuntimeRestart 里挂上游，restart 事件将无人观察、旧 ownership
      // 不会被失效——runtime 换代可能复用 subId/ordinal，迟到旧帧会错配新订阅。
      ensureRuntimeRestartUpstream();
      return () => {
        restartListeners.delete(listener);
        disposeRuntimeRestartUpstreamIfIdle();
      };
    },
    ...(agentService.onAgentRuntimeLifecycle
      ? {
          onRuntimeLifecycle(listener: (state: "available" | "unavailable") => void) {
            const lifecycleListeners = runtimeLifecycleListeners;
            lifecycleListeners.add(listener);
            // 注册即挂 restart 上游：restart 可能先于任何 lifecycle 事件到达（上游进程
            // 在 spawn 时先 fire runtimeRestarted 再 fire available），不能等到首个
            // lifecycle 事件才接线，否则会漏掉一次 ownership 原子失效。
            ensureRuntimeRestartUpstream();
            // lifecycle 只转发，不动 runtimeGeneration/barrier/decoder：unavailable 时
            // 旧 CLI 已死不会再有帧到达，提前递增 generation 会让随后 restart 的 ownership
            // 判定错位（并把冷启动合法 ACK 误判 stale）；换代清理由 restart 上游在
            // onAgentRuntimeRestarted 上原子完成（对齐 agentConversationTransport
            // onRuntimeLifecycle 的既定规则）。
            lifecycleUpstream ??=
              agentService.onAgentRuntimeLifecycle?.((event) => {
                if (event.workspaceKey !== targetWorkspaceKey) return;
                for (const lifecycleListener of lifecycleListeners) {
                  lifecycleListener(event.state);
                }
              }) ?? null;
            return () => {
              lifecycleListeners.delete(listener);
              if (lifecycleListeners.size === 0) {
                lifecycleUpstream?.dispose();
                lifecycleUpstream = null;
              }
              disposeRuntimeRestartUpstreamIfIdle();
            };
          },
        }
      : {}),
  };
}
