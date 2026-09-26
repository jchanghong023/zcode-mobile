import assert from "node:assert/strict";
import test from "node:test";
import {
  BufferReader,
  BufferWriter,
  ChannelClient,
  deserialize,
  serialize,
  VSBuffer,
  type IChannel,
  type IMessagePassingProtocol,
} from "@zcode/rpc";

// 与 packages/rpc/src/channels.shared.ts 的 const enum 数值保持一致；
// const enum 不经包入口导出，测试侧直接使用字面量。
const REQUEST_PROMISE = 100;
const REQUEST_PROMISE_CANCEL = 101;
const RESPONSE_INITIALIZE = 200;
const RESPONSE_PROMISE_SUCCESS = 201;

interface Harness {
  protocol: IMessagePassingProtocol;
  /** 服务端视角收到的请求帧（已反序列化）。 */
  received: Array<{ header: unknown[]; body: unknown }>;
  /** 令 send 抛错，模拟 socket 非 OPEN。 */
  breakSend: () => void;
  /** 以 ChannelServer 相同的线格式注入响应帧。 */
  emitResponse: (header: unknown[], body?: unknown) => void;
}

function createHarness(): Harness {
  let listener: ((buffer: VSBuffer) => void) | undefined;
  let sendBroken = false;
  const received: Harness["received"] = [];

  const readFrame = (buffer: VSBuffer) => {
    const reader = new BufferReader(buffer);
    const header = deserialize(reader);
    const body = deserialize(reader);
    received.push({ header: header as unknown[], body });
  };

  return {
    protocol: {
      onMessage: (l: (buffer: VSBuffer) => void) => {
        listener = l;
        return { dispose: () => (listener = undefined) };
      },
      send: (buffer: VSBuffer) => {
        if (sendBroken) throw new Error("socket is not OPEN");
        readFrame(buffer);
      },
    },
    received,
    breakSend: () => {
      sendBroken = true;
    },
    emitResponse: (header: unknown[], body?: unknown) => {
      const writer = new BufferWriter();
      serialize(writer, header);
      serialize(writer, body);
      listener?.(writer.buffer);
    },
  };
}

function initialize(harness: Harness): void {
  harness.emitResponse([RESPONSE_INITIALIZE]);
}

/**
 * IChannel 之上叠加 ChannelClient 实现的 per-call 超时参数（第 4 个可选参数）。
 * 包入口只暴露 3 参的 IChannel；测试侧用该接口拿到带 options 的调用形态。
 */
interface TimeoutAwareChannel extends IChannel {
  call<T = unknown>(
    command: string,
    arg?: unknown,
    cancellationToken?: unknown,
    options?: { timeoutMs?: number },
  ): Promise<T>;
}

function timeoutAwareChannel(client: ChannelClient, channelName: string): TimeoutAwareChannel {
  return client.getChannel<TimeoutAwareChannel>(channelName);
}

test("send failure rejects the promise immediately instead of hanging forever", async () => {
  const harness = createHarness();
  const client = new ChannelClient(harness.protocol);
  initialize(harness);
  harness.breakSend();

  await assert.rejects(client.getChannel("settingService").call("get"), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.name, "RpcSendError");
    assert.match(error.message, /failed to send/);
    assert.equal((error as Error & { cause?: Error }).cause?.message, "socket is not OPEN");
    return true;
  });
  client.dispose();
});

test("request rejects with RpcTimeoutError after the configured timeout and sends cancel", async () => {
  const harness = createHarness();
  const client = new ChannelClient(harness.protocol);
  initialize(harness);

  const startedAt = Date.now();
  await assert.rejects(
    timeoutAwareChannel(client, "settingService").call("get", undefined, undefined, {
      timeoutMs: 40,
    }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "RpcTimeoutError");
      assert.match(error.message, /timed out after 40ms/);
      return true;
    },
  );
  assert.ok(Date.now() - startedAt < 5_000, "timeout must fire promptly, not hang");

  // 超时后应尽力发送 PromiseCancel，且本地不再持有该请求注册。
  const cancelFrame = harness.received.at(-1);
  assert.equal(cancelFrame?.header[0], REQUEST_PROMISE_CANCEL);

  // 同一请求超时后不能再次被响应resolve（注册已清理）：发一帧迟到成功响应不应影响后续。
  const requestId = harness.received[0]?.header[1];
  harness.emitResponse([RESPONSE_PROMISE_SUCCESS, requestId], "late");
  await assert.rejects(
    timeoutAwareChannel(client, "settingService").call("get", undefined, undefined, {
      timeoutMs: 40,
    }),
    { name: "RpcTimeoutError" },
  );
  client.dispose();
});

test("constructor requestTimeoutMs provides the default for calls without options", async () => {
  const harness = createHarness();
  const client = new ChannelClient(harness.protocol, { requestTimeoutMs: 30 });
  initialize(harness);
  await assert.rejects(client.getChannel("ch").call("cmd"), { name: "RpcTimeoutError" });
  client.dispose();
});

test("timeoutMs=0 opts out; queued requests still resolve once the response arrives", async () => {
  const harness = createHarness();
  const client = new ChannelClient(harness.protocol, { requestTimeoutMs: 30 });
  initialize(harness);

  const pending = timeoutAwareChannel(client, "ch").call("cmd", undefined, undefined, {
    timeoutMs: 0,
  });
  const requestId = harness.received.at(-1)?.header[1];
  await new Promise((resolve) => setTimeout(resolve, 60));
  harness.emitResponse([RESPONSE_PROMISE_SUCCESS, requestId], { value: 42 });
  assert.deepEqual(await pending, { value: 42 });
  client.dispose();
});

test("normal request resolves with the response payload", async () => {
  const harness = createHarness();
  const client = new ChannelClient(harness.protocol);
  initialize(harness);

  const result = client.getChannel("settingService").call("get");
  const request = harness.received.at(-1);
  assert.equal(request?.header[0], REQUEST_PROMISE);
  assert.equal(request?.header[2], "settingService");
  assert.equal(request?.header[3], "get");
  harness.emitResponse([RESPONSE_PROMISE_SUCCESS, request?.header[1]], { recentProjects: [] });
  assert.deepEqual(await result, { recentProjects: [] });
  client.dispose();
});

test("dispose rejects in-flight requests fail-closed", async () => {
  const harness = createHarness();
  const client = new ChannelClient(harness.protocol);
  initialize(harness);

  const pending = timeoutAwareChannel(client, "ch").call("cmd", undefined, undefined, {
    timeoutMs: 0,
  });
  const reason = new Error("connection replaced");
  client.dispose(reason);
  await assert.rejects(pending, (error: unknown) => {
    assert.equal(error, reason);
    return true;
  });
});

test("long-running command exemption table overrides the client default timeout", async () => {
  const harness = createHarness();
  // 客户端默认 30ms：普通命令会超时，豁免表中的 plugins.installPlugin 不应受其影响。
  const client = new ChannelClient(harness.protocol, { requestTimeoutMs: 30 });
  initialize(harness);

  await assert.rejects(client.getChannel("ch").call("cmd"), { name: "RpcTimeoutError" });

  const exempted = timeoutAwareChannel(client, "plugins").call("installPlugin");
  const overridden = timeoutAwareChannel(client, "plugins").call(
    "installPlugin",
    undefined,
    undefined,
    { timeoutMs: 30 },
  );
  // assert.rejects 同步挂上 rejection handler，避免 30ms 先 reject 再处理
  // 产生的瞬态 unhandledRejection 被 node:test 判为失败。
  const overriddenRejected = assert.rejects(overridden, { name: "RpcTimeoutError" });
  await new Promise((resolve) => setTimeout(resolve, 80));
  // 显式 per-call 覆写优先于豁免表：短超时仍然生效。
  await overriddenRejected;

  // 豁免表条目在默认超时窗口后仍挂起（未被 30ms 默认值终结），由 dispose 收口。
  const reason = new Error("connection replaced");
  client.dispose(reason);
  await assert.rejects(exempted, (error: unknown) => error === reason);
});
