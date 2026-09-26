import assert from "node:assert/strict";
import test from "node:test";
import { VSBuffer } from "@zcode/rpc";
import { V4RpcBridge } from "../src/remote-v4/frame.js";
import { isRetryableRemoteError } from "../src/remote-v4/connectionRecovery.js";

const BRIDGE = {
  bridgeSessionId: "session-a",
  bridgeGeneration: 1,
  workspaceKey: "host-a:/w",
  workspacePath: "/w",
};

interface FrameHarness {
  bridge: V4RpcBridge;
  /** sendPayload 捕获的全部出站 payload（rpc-frame 与 ack）。 */
  sent: Array<Record<string, unknown>>;
  framesOf: (messageSeq: number) => Array<Record<string, unknown>>;
}

function createHarness(): FrameHarness {
  const sent: Array<Record<string, unknown>> = [];
  const bridge = new V4RpcBridge(BRIDGE, (payload) => {
    sent.push(payload as Record<string, unknown>);
  });
  const framesOf = (messageSeq: number) =>
    sent.filter((f) => f.zcode_type === "rpc-frame" && f.messageSeq === messageSeq);
  return { bridge, sent, framesOf };
}

/** 超过 256KiB 单片阈值，强制产生多分片消息。 */
function multiFragmentMessage(size = 300_000): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes[0] = 1;
  bytes[size - 1] = 2;
  return bytes;
}

function deliveredBytes(bridge: V4RpcBridge): Uint8Array[] {
  const received: Uint8Array[] = [];
  bridge.protocol.onMessage((buffer) => received.push(buffer.buffer));
  return received;
}

test("out-of-order fragments of the same message still assemble and deliver", () => {
  const { bridge, sent, framesOf } = createHarness();
  const received = deliveredBytes(bridge);
  const payload = multiFragmentMessage();

  bridge.protocol.send(VSBuffer.wrap(payload));
  const frames = framesOf(1);
  assert.equal(frames.length, 2, "300KiB payload must split into two fragments");

  // 乱序投递：先到第 1 片再到第 0 片，必须正常组装。
  assert.equal(bridge.accept(frames[1]!), true);
  assert.equal(received.length, 0, "incomplete message must not deliver");
  assert.equal(bridge.accept(frames[0]!), true);
  assert.equal(received.length, 1);
  assert.deepEqual(received[0], payload);
  const ack = sent.at(-1);
  assert.equal(ack?.zcode_type, "rpc-frame-ack");
  assert.equal(ack?.ackMessageSeq, 1);
  bridge.dispose();
});

test("duplicate frames for a delivered message re-ack without error", () => {
  const { bridge, framesOf } = createHarness();
  const received = deliveredBytes(bridge);
  bridge.protocol.send(VSBuffer.wrap(new Uint8Array([9, 9, 9])));
  const frames = framesOf(1);
  assert.equal(bridge.accept(frames[0]!), true);
  assert.equal(received.length, 1);
  // 重放/重复帧不得再次投递，也不得触发 fail-closed。
  assert.equal(bridge.accept(frames[0]!), true);
  assert.equal(received.length, 1);
  bridge.dispose();
});

test("completing a higher messageSeq while a lower one is incomplete fails closed", () => {
  const { bridge, framesOf } = createHarness();
  const received = deliveredBytes(bridge);
  const fatalErrors: Error[] = [];
  bridge.onFatalError((error) => fatalErrors.push(error));

  // 消息 1：两个分片只投第一个；消息 2：单片完整投递。
  bridge.protocol.send(VSBuffer.wrap(multiFragmentMessage()));
  bridge.protocol.send(VSBuffer.wrap(new Uint8Array([7])));
  const message1Frames = framesOf(1);
  const message2Frame = framesOf(2)[0]!;
  assert.equal(bridge.accept(message1Frames[0]!), true);

  // 完成投递 messageSeq=2 时 lastInboundMessageSeq 仍为 0，出现 1 的空洞。
  assert.throws(
    () => bridge.accept(message2Frame),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /sequence gap/);
      assert.equal(isRetryableRemoteError(error), true);
      return true;
    },
  );
  assert.equal(fatalErrors.length, 1, "gap must fire the fatal channel exactly once");
  assert.equal(received.length, 0, "gapped message must not be delivered");
  // fail-closed 后迟到的第 1 片也不得再被接受。
  assert.throws(() => bridge.accept(message1Frames[1]!), /sequence gap/);
  bridge.dispose();
});

test("fragment assembly timeout fails closed", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { bridge, framesOf } = createHarness();
  const fatalErrors: Error[] = [];
  bridge.onFatalError((error) => fatalErrors.push(error));

  bridge.protocol.send(VSBuffer.wrap(multiFragmentMessage()));
  const frames = framesOf(1);
  assert.equal(bridge.accept(frames[0]!), true);
  assert.equal(fatalErrors.length, 0);

  t.mock.timers.tick(30_001);
  assert.equal(fatalErrors.length, 1);
  assert.match(fatalErrors[0]!.message, /fragment assembly timed out/);
  assert.equal(isRetryableRemoteError(fatalErrors[0]!), true);
  bridge.dispose();
});

test("outbound message-count cap fails closed", () => {
  const { bridge } = createHarness();
  const fatalErrors: Error[] = [];
  bridge.onFatalError((error) => fatalErrors.push(error));

  const small = VSBuffer.wrap(new Uint8Array([1, 2, 3]));
  for (let index = 0; index < 512; index += 1) {
    bridge.protocol.send(small);
  }
  assert.equal(fatalErrors.length, 0);
  assert.throws(
    () => bridge.protocol.send(small),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.match(error.message, /backlog limit exceeded/);
      assert.equal(isRetryableRemoteError(error), true);
      return true;
    },
  );
  assert.equal(fatalErrors.length, 1);
  bridge.dispose();
});

test("outbound byte cap fails closed", () => {
  const { bridge } = createHarness();
  const large = VSBuffer.wrap(new Uint8Array(16 * 1024 * 1024));
  bridge.protocol.send(large);
  bridge.protocol.send(large);
  // 两条 16MiB 消息恰好 32MiB（未超限）；第三条触发字节上限。
  assert.throws(() => bridge.protocol.send(large), /backlog limit exceeded/);
  bridge.dispose();
});

test("ack releases outbound entries and replay only replays unacknowledged frames", () => {
  const { bridge, sent, framesOf } = createHarness();
  const small = VSBuffer.wrap(new Uint8Array([5]));
  bridge.protocol.send(small);
  bridge.protocol.send(small);
  bridge.protocol.send(small);
  const frameCountBefore = sent.filter((f) => f.zcode_type === "rpc-frame").length;
  assert.equal(frameCountBefore, 3);

  assert.equal(
    bridge.accept({
      zcode_type: "rpc-frame-ack",
      bridgeSessionId: BRIDGE.bridgeSessionId,
      bridgeGeneration: BRIDGE.bridgeGeneration,
      ackMessageSeq: 2,
    }),
    true,
  );

  bridge.replayUnacknowledged();
  const replayed = sent.slice(sent.length - 1);
  assert.equal(replayed.length, 1, "only messageSeq 3 remains unacknowledged");
  assert.equal(replayed[0]?.messageSeq, 3);
  assert.equal(framesOf(3).length, 2, "messageSeq 3 sent once + replayed once");
  bridge.dispose();
});
