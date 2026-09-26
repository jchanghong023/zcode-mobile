import { VSBuffer } from "./buffer.js";
import { CancellationToken, Event, Emitter, type IDisposable } from "./foundation.js";
import { BufferReader, BufferWriter, deserialize, serialize } from "./serialization.js";
import type { IMessagePassingProtocol } from "./protocol.js";
import {
  type IChannel,
  type IChannelClient,
  type IHandler,
  type IRawResponse,
  RequestType,
  ResponseType,
} from "./channels.shared.js";

enum State {
  Uninitialized,
  Idle,
}

/**
 * 客户端默认请求超时（毫秒）。
 * 依据：全仓 RPC 调用绝大多数是命令类/读操作（settings、task 列表、bootstrap 等），
 * 正常往返远低于 30s；30s 足以覆盖弱网下的慢往返，又能把“响应永久丢失”的
 * 挂起请求在有限时间内终结掉。长耗时调用应通过 RpcCallOptions.timeoutMs /
 * ChannelClientOptions.requestTimeoutMs 覆写（传 0 显式禁用）。
 */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** 单次 call 的可选参数；timeoutMs=0 表示该请求不启用超时。 */
export interface RpcCallOptions {
  timeoutMs?: number;
}

/**
 * 长耗时命令的集中豁免表：key 为 "channelName.method"。
 * 依据：服务调用方经 ProxyChannel.toService 代理访问，无法逐调用传 RpcCallOptions，
 * 而这些命令（插件市场下载安装、git push、LLM 生成提交信息、整附件预传、
 * 大文件/媒体读取）在弱网移动链路上的正常耗时可能超过默认 30s——若不豁免，
 * 默认超时会把仍在正常执行的慢操作误判为失败。值保持有限（而非 0），
 * 确保"响应永久丢失"的挂起仍会在有限时间内终结（fail-closed 不回退）。
 * 新增长耗时服务方法时在此登记；普通命令不要加进来。
 */
const LONG_RUNNING_COMMAND_TIMEOUT_MS: ReadonlyMap<string, number> = new Map(
  Object.entries({
    // 插件安装/卸载/更新/市场刷新：含 marketplace 下载，慢网可达分钟级。
    "plugins.installPlugin": 600_000,
    "plugins.uninstallPlugin": 600_000,
    "plugin-management.installPlugin": 600_000,
    "plugin-management.uninstallPlugin": 600_000,
    "plugin-management.updatePlugin": 600_000,
    "plugin-management.updatePluginMarketplace": 600_000,
    // git push 走网络推远端，大仓库/慢网分钟级。
    "git.push": 600_000,
    // 生成提交信息依赖 LLM 推理。
    "git.generateCommitMessage": 180_000,
    // Composer 附件预传：整附件单 promise 上传，移动上行带宽下大文件可达十分钟级。
    "prompt-attachment-transfer.stage": 900_000,
    // 媒体预览准备与大范围文件读取：移动链路下载受带宽限制。
    "media-preview.prepare": 300_000,
    "file.readFileRange": 600_000,
  }),
);

/** ChannelClient 构造参数；requestTimeoutMs=0 表示该客户端禁用请求超时。 */
export interface ChannelClientOptions {
  requestTimeoutMs?: number;
}

export class ChannelClient implements IChannelClient, IDisposable {
  private state = State.Uninitialized;
  private isDisposed = false;
  private activeRequests = new Set<IDisposable>();
  private handlers = new Map<number, IHandler>();
  // Promise 请求和事件监听共用 handlers，但只有前者需要在连接终结时 reject。
  // 单独维护 reject map，避免 dispose 把事件订阅误当成挂起的 RPC 请求。
  private pendingRejections = new Map<number, (error: Error) => void>();
  private lastRequestId = 0;
  private protocolListener: IDisposable | null;
  private readonly requestTimeoutMs: number;

  private readonly _onDidInitialize = new Emitter<void>();
  readonly onDidInitialize = this._onDidInitialize.event;

  constructor(
    private protocol: IMessagePassingProtocol,
    options?: ChannelClientOptions,
  ) {
    this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.protocolListener = this.protocol.onMessage((msg) => this.onBuffer(msg));
  }

  getChannel<T extends IChannel>(channelName: string): T {
    return {
      // 第 4 个可选参数 RpcCallOptions 允许直接持有 channel 的调用方逐个覆写
      // 超时；ProxyChannel.toService 生成的服务代理走默认值。
      call: (
        command: string,
        arg?: any,
        cancellationToken?: CancellationToken,
        options?: RpcCallOptions,
      ) => {
        if (this.isDisposed) {
          return Promise.reject(new Error("ChannelClient is disposed"));
        }
        return this.requestPromise(channelName, command, arg, cancellationToken, options);
      },
      listen: (event: string, arg?: any) => {
        if (this.isDisposed) {
          return Event.None;
        }
        return this.requestEvent(channelName, event, arg);
      },
    } as T;
  }

  private requestPromise(
    channelName: string,
    name: string,
    arg?: any,
    cancellationToken = CancellationToken.None,
    options?: RpcCallOptions,
  ): Promise<any> {
    const id = this.lastRequestId++;

    if (cancellationToken.isCancellationRequested) {
      return Promise.reject(new Error("Cancelled"));
    }

    // 显式 per-call 覆写 > 长耗时命令豁免表 > 客户端默认值。
    const timeoutMs =
      options?.timeoutMs ??
      LONG_RUNNING_COMMAND_TIMEOUT_MS.get(`${channelName}.${name}`) ??
      this.requestTimeoutMs;
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    const stopTimeout = () => {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
        timeoutHandle = undefined;
      }
    };
    // 统一清理点：响应、超时、取消、发送失败都经此移除注册，避免残留 handler。
    const cleanupRequest = () => {
      this.handlers.delete(id);
      this.pendingRejections.delete(id);
      stopTimeout();
    };

    let disposable: IDisposable | undefined;
    const result = new Promise<any>((resolve, reject) => {
      this.pendingRejections.set(id, reject);

      const handler: IHandler = (response) => {
        if (!this.pendingRejections.has(id)) {
          return;
        }
        switch (response.type) {
          case ResponseType.PromiseSuccess:
            cleanupRequest();
            resolve(response.data);
            return;
          case ResponseType.PromiseError: {
            cleanupRequest();
            const error = new Error(response.data.message) as Error & Record<string, unknown>;
            error.name = response.data.name;
            if (response.data.stack) {
              error.stack = response.data.stack.join("\n");
            }
            const passthroughKeys = [
              "code",
              "kind",
              "status",
              "retryAfterMs",
              "data",
              "detail",
              "details",
              "taskId",
              "traceId",
            ] as const;
            for (const key of passthroughKeys) {
              const value = response.data[key];
              if (value !== undefined) {
                error[key] = value;
              }
            }
            reject(error);
            return;
          }
          case ResponseType.PromiseErrorObj:
            cleanupRequest();
            reject(response.data);
            return;
        }
      };

      const doRequest = () => {
        // dispose/cancel 可能发生在 Initialize 之前；此时不能再把已经 rejected
        // 的请求发送到新连接或已终结的传输上。
        if (this.isDisposed || !this.pendingRejections.has(id)) {
          return;
        }

        this.handlers.set(id, handler);
        try {
          this.sendRequest(RequestType.Promise, id, channelName, name, arg);
        } catch (cause) {
          // 修复：protocol.send 失败（例如 socket 非 OPEN）此前被 sendRequest
          // 内部吞掉，请求已注册 handler 却永远等不到响应，上层 Promise 永久悬挂。
          // 现在立即以该错误 fail-closed 并清理注册，让调用方感知并触发重连。
          const causeError = cause instanceof Error ? cause : new Error(String(cause));
          const error = new Error(
            `RPC request '${channelName}.${name}' failed to send: ${causeError.message}`,
          );
          error.name = "RpcSendError";
          (error as Error & { cause?: unknown }).cause = causeError;
          cleanupRequest();
          reject(error);
        }
      };

      if (timeoutMs > 0) {
        // 超时从注册即计时：等待 Initialize 的排队请求同样可能因握手帧丢失而永久挂起。
        const handle = setTimeout(() => {
          if (!this.pendingRejections.has(id)) {
            return;
          }
          const error = new Error(
            `RPC request '${channelName}.${name}' timed out after ${timeoutMs}ms`,
          );
          error.name = "RpcTimeoutError";
          cleanupRequest();
          // 本地放弃该请求；尽力通知服务端取消，连接本身保持，由上层决定是否换连接。
          try {
            this.sendCancelOrDispose(RequestType.PromiseCancel, id);
          } catch {
            /* socket 已不可写时取消帧无法送达，请求本地已终结 */
          }
          // 与 channelServer 的超时路径一致保留诊断日志，便于检索挂起原因。
          console.error(`[rpc] ${error.message}`);
          reject(error);
        }, timeoutMs);
        // Node 侧避免测试/进程被空闲计时器拖住生命周期；浏览器返回 number 无 unref。
        (handle as { unref?: () => void }).unref?.();
        timeoutHandle = handle;
      }

      if (this.state === State.Idle) {
        doRequest();
      } else {
        this.whenInitialized().then(doRequest);
      }

      disposable = cancellationToken.onCancellationRequested(() => {
        if (!this.pendingRejections.has(id)) {
          return;
        }
        this.sendCancelOrDispose(RequestType.PromiseCancel, id);
        cleanupRequest();
        reject(new Error("Cancelled"));
      });
      this.activeRequests.add(disposable);
    });

    return result.finally(() => {
      stopTimeout();
      disposable?.dispose();
      if (disposable) {
        this.activeRequests.delete(disposable);
      }
    });
  }

  private requestEvent(channelName: string, name: string, arg?: any): Event<any> {
    const id = this.lastRequestId++;
    const emitter = new Emitter<any>({
      onWillAddFirstListener: () => {
        const doRequest = () => {
          this.activeRequests.add(emitter);
          try {
            this.sendRequest(RequestType.EventListen, id, channelName, name, arg);
          } catch (cause) {
            // 修复：EventListen 帧发送失败（如 socket 非 OPEN）此前被静默吞掉，
            // 订阅者拿到一个永不触发的事件流。现在清理注册并把错误抛给订阅方，
            // 使其感知连接已终结。注意：协议没有 EventListen 的 ACK 响应，
            // 因此事件订阅无法用超时检测丢失，只能依赖发送失败与连接 dispose。
            this.activeRequests.delete(emitter);
            this.handlers.delete(id);
            throw cause instanceof Error ? cause : new Error(String(cause));
          }
        };

        if (this.state === State.Idle) {
          doRequest();
        } else {
          // 等待 Initialize 期间订阅回调已返回，这里的发送失败没有同步调用方可抛；
          // 记录后清理，事件流保持终止状态（连接终结由 dispose 统一 fail-closed）。
          this.whenInitialized()
            .then(doRequest)
            .catch((cause: unknown) => {
              console.error(
                `[rpc] EventListen '${channelName}.${name}' failed to register:`,
                cause instanceof Error ? cause.message : cause,
              );
            });
        }
      },
      onDidRemoveLastListener: () => {
        this.activeRequests.delete(emitter);
        this.sendCancelOrDispose(RequestType.EventDispose, id);
        this.handlers.delete(id);
      },
    });

    this.handlers.set(id, (response) => {
      emitter.fire((response as { data: any }).data);
    });

    return emitter.event;
  }

  private sendRequest(
    type: RequestType,
    id: number,
    channelName: string,
    name: string,
    arg?: any,
  ): void {
    const writer = new BufferWriter();
    serialize(writer, [type, id, channelName, name]);
    serialize(writer, arg);
    // 不再吞异常：发送失败直接抛给调用方，由其 fail-closed（Promise 请求 reject、
    // 事件订阅抛错）。静默吞掉会让已注册的请求永远等不到响应。
    this.protocol.send(writer.buffer);
  }

  private sendCancelOrDispose(
    type: RequestType.PromiseCancel | RequestType.EventDispose,
    id: number,
  ): void {
    const writer = new BufferWriter();
    serialize(writer, [type, id]);
    serialize(writer, undefined);
    try {
      this.protocol.send(writer.buffer);
    } catch {
      // 取消/注销帧只是善后通知：本地请求已终结，连接断开时服务端会自行清理
      // 订阅；这里发送失败不应反向打断调用方的清理流程。
    }
  }

  private onBuffer(message: VSBuffer): void {
    const reader = new BufferReader(message);
    const header = deserialize(reader);
    const body = deserialize(reader);
    const type = header[0] as ResponseType;

    switch (type) {
      case ResponseType.Initialize:
        this.onResponse({ type: ResponseType.Initialize });
        return;
      case ResponseType.PromiseSuccess:
      case ResponseType.PromiseError:
      case ResponseType.EventFire:
      case ResponseType.PromiseErrorObj:
        this.onResponse({
          type,
          id: header[1],
          data: body,
        } as IRawResponse);
        return;
    }
  }

  private onResponse(response: IRawResponse): void {
    if (response.type === ResponseType.Initialize) {
      this.state = State.Idle;
      this._onDidInitialize.fire();
      return;
    }

    this.handlers.get(response.id)?.(response);
  }

  private whenInitialized(): Promise<void> {
    if (this.state === State.Idle) {
      return Promise.resolve();
    }
    return Event.toPromise(this.onDidInitialize);
  }

  dispose(reason?: Error): void {
    if (this.isDisposed) {
      return;
    }
    this.isDisposed = true;
    this.protocolListener?.dispose();
    this.protocolListener = null;

    const rejection = reason ?? new Error("ChannelClient disposed");
    if (!reason) {
      rejection.name = "ConnectionClosed";
    }
    // 传输已终结时，所有已发出以及排队等待 Initialize 的 Promise 请求都必须
    // fail-closed。否则上层的 in-flight 去重 Promise 会永久占用 workspace key。
    for (const [id, reject] of this.pendingRejections) {
      this.pendingRejections.delete(id);
      this.handlers.delete(id);
      reject(rejection);
    }
    for (const disposable of this.activeRequests) {
      disposable.dispose();
    }
    this.activeRequests.clear();
    this.pendingRejections.clear();
    this._onDidInitialize.dispose();
  }
}
