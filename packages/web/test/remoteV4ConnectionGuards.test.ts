import assert from "node:assert/strict";
import test from "node:test";
import { BufferWriter, serialize } from "@zcode/rpc";
import { connectV4Remote } from "../src/remote-v4/connection.js";
import { encodeBase64 } from "../src/remote-v4/frame.js";
import { isRetryableRemoteError } from "../src/remote-v4/connectionRecovery.js";

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  }
  return value >>> 0;
});

/** 与 frame.ts 相同的反射 CRC-32/ISO-HDLC，用于构造合法入站帧。 */
function crc32(bytes: Uint8Array): string {
  let value = 0xffffffff;
  for (const byte of bytes) {
    value = CRC_TABLE[(value ^ byte) & 0xff]! ^ (value >>> 8);
  }
  return ((value ^ 0xffffffff) >>> 0).toString(16).padStart(8, "0");
}

function rpcFrame(
  bridgeSessionId: string,
  messageSeq: number,
  bytes: Uint8Array,
): Record<string, unknown> {
  return {
    zcode_type: "rpc-frame",
    bridgeSessionId,
    bridgeGeneration: 1,
    seq: messageSeq,
    messageSeq,
    fragmentIndex: 0,
    fragmentCount: 1,
    messageBytes: bytes.length,
    checksum: { algorithm: "crc32", value: crc32(bytes) },
    dataBase64: encodeBase64(bytes),
  };
}

function serializeWire(header: unknown[], body?: unknown): Uint8Array {
  const writer = new BufferWriter();
  serialize(writer, header);
  serialize(writer, body);
  return writer.buffer.buffer;
}

/** ChannelServer 线格式的 Initialize 响应（type=200，无 body）。 */
function initializeFrame(bridgeSessionId: string, messageSeq = 1): Record<string, unknown> {
  return rpcFrame(bridgeSessionId, messageSeq, serializeWire([200]));
}

class FakeWebSocket {
  static readonly OPEN = 1;
  static readonly instances: FakeWebSocket[] = [];
  readyState = 0;
  readonly sent: Array<Record<string, unknown>> = [];
  private readonly listeners = new Map<string, Array<(event: { data?: string }) => void>>();

  constructor(readonly url: string) {
    FakeWebSocket.instances.push(this);
  }

  addEventListener(type: string, listener: (event: { data?: string }) => void): void {
    const listeners = this.listeners.get(type) ?? [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  send(raw: string): void {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>);
  }

  emit(type: string, payload?: object): void {
    const event = payload ? { data: JSON.stringify(payload) } : {};
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }

  open(): void {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open");
  }

  close(): void {
    this.readyState = 3;
    this.emit("close");
  }
}

function withFakeWebSocket<T>(run: (sockets: FakeWebSocket[]) => Promise<T>): Promise<T> {
  // 生产代码通过全局 WebSocket 构造实例，这里用静态注册表捕获。
  const sockets = FakeWebSocket.instances;
  sockets.length = 0;
  const globals: Array<[string, PropertyDescriptor | undefined]> = [
    ["window", Object.getOwnPropertyDescriptor(globalThis, "window")],
    ["location", Object.getOwnPropertyDescriptor(globalThis, "location")],
    ["WebSocket", Object.getOwnPropertyDescriptor(globalThis, "WebSocket")],
  ];
  Object.defineProperty(globalThis, "window", { configurable: true, value: globalThis });
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { protocol: "https:", host: "relay.example" },
  });
  Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: FakeWebSocket });
  return run(sockets).finally(() => {
    sockets.length = 0;
    for (const [name, descriptor] of globals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  });
}

function freshParams(): URLSearchParams {
  return new URLSearchParams(`sid=test&hash=test&t=${Math.floor(Date.now() / 1000)}`);
}

/** 走完整握手并返回实际使用的 bridgeSessionId。 */
async function driveHandshake(
  socket: FakeWebSocket,
  options?: { workspacePath?: string },
): Promise<string> {
  socket.open();
  socket.emit("message", { type: "auth_ack", pair_status: "matched" });
  const bootstrap = socket.sent.at(-1)?.payload as { requestId: string };
  socket.emit("message", {
    type: "data",
    payload: {
      zcode_type: "bootstrap-response",
      requestId: bootstrap.requestId,
      result: {
        workspaces: [{ kind: "local", workspacePath: options?.workspacePath ?? "/work" }],
      },
    },
  });
  const open = socket.sent.at(-1)?.payload as { requestId: string; bridgeSessionId: string };
  socket.emit("message", {
    type: "data",
    payload: {
      zcode_type: "workspace-bridge-ready",
      requestId: open.requestId,
      bridge: {
        bridgeSessionId: open.bridgeSessionId,
        bridgeGeneration: 1,
        workspaceKey: "/work",
        workspacePath: "/work",
      },
    },
  });
  return open.bridgeSessionId;
}

test("stale pairing timestamp still connects; expiry is the relay's call, not a local precheck", async () => {
  // 回归锁：桌面端复制的有效链接曾被客户端 5 分钟新鲜度预检误拒（"二维码已过期"）。
  // 配对时效由 relay 权威裁决，10 分钟前（秒级精度）的时间戳必须照常发起连接。
  const staleSeconds = Math.floor(Date.now() / 1000) - 600;
  await withFakeWebSocket(async (sockets) => {
    const connected = connectV4Remote(
      new URLSearchParams(`sid=s&hash=h&t=${staleSeconds}`),
      () => {},
    );
    const socket = sockets.at(-1)!;
    await driveHandshake(socket);
    const session = await connected;
    assert.equal(session.isOpen(), true);
    session.dispose();
  });
});

test("known relay error codes map to actionable Chinese copy; unknown codes stay retryable", async () => {
  await withFakeWebSocket(async (sockets) => {
    const cases: Array<{ code: string | undefined; messagePattern: RegExp; retryable: boolean }> = [
      { code: "pair_expired", messagePattern: /重新生成二维码/, retryable: false },
      { code: "weird_new_code", messagePattern: /weird_new_code/, retryable: true },
    ];
    for (const testCase of cases) {
      const promise = connectV4Remote(freshParams(), () => {});
      const socket = sockets.at(-1)!;
      socket.open();
      socket.emit("message", { type: "error", code: testCase.code });
      await assert.rejects(promise, (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, testCase.messagePattern);
        assert.equal(isRetryableRemoteError(error), testCase.retryable);
        return true;
      });
    }
  });
});

test("V4Connection.dispose fail-closes in-flight RPC through the services dispose handle", async () => {
  await withFakeWebSocket(async (sockets) => {
    const disconnects: Error[] = [];
    const connected = connectV4Remote(freshParams(), (reason) => disconnects.push(reason));
    const socket = sockets.at(-1)!;
    const bridgeId = await driveHandshake(socket);
    const session = await connected;
    assert.equal(typeof session.services.dispose, "function", "dispose handle must be exposed");

    // 先送 Initialize 让请求真正发出，再让请求在途时 dispose。
    socket.emit("message", { type: "data", payload: initializeFrame(bridgeId) });
    const pending = session.services.settingService.get();
    const outboundFrame = socket.sent.at(-1)?.payload as Record<string, unknown>;
    assert.equal(outboundFrame.zcode_type, "rpc-frame", "request must be on the wire");

    session.dispose();
    await assert.rejects(pending, (error: unknown) => {
      assert.ok(error instanceof Error);
      return true;
    });
    assert.equal(socket.readyState, 3);
  });
});

test("bridge fatal (inbound sequence gap) tears the connection down as retryable", async () => {
  await withFakeWebSocket(async (sockets) => {
    const disconnects: Error[] = [];
    const connected = connectV4Remote(freshParams(), (reason) => disconnects.push(reason));
    const socket = sockets.at(-1)!;
    const bridgeId = await driveHandshake(socket);
    const session = await connected;

    socket.emit("message", { type: "data", payload: initializeFrame(bridgeId, 1) });
    // 直接完成 messageSeq=3：1 已投递、2 缺失 → 序号空洞 → fail-closed。
    socket.emit("message", {
      type: "data",
      payload: rpcFrame(bridgeId, 3, serializeWire([201, 1], "x")),
    });

    assert.equal(session.isOpen(), false);
    assert.equal(disconnects.length, 1);
    assert.match(disconnects[0]!.message, /sequence gap/);
    assert.equal(isRetryableRemoteError(disconnects[0]!), true);
  });
});
