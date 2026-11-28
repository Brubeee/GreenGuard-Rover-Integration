import test from "node:test";
import assert from "node:assert/strict";
import {
  createWebBluetoothV3Adapter,
  encodePhoneGattChunks,
  PHONE_GATT_V3,
  PhoneGattLineAssembler,
} from "../service-adapter-web-bluetooth-v3.mjs";
import { bindPhoneBleCaptureV3 } from "../phone-ble-capture-bridge-v3.mjs";
import { decodeLine, encodeLine, makeMessage } from "../protocol-v3.mjs";

const origin = Object.freeze({
  device_id: "esp32-unverified",
  boot_id: "boot-1",
  inspection_session_id: "inspection-1",
  request_id: "request-1",
});

function status({ envelopeSeq = 1, statusSeq = 1, motion = "unverified", deviceId = origin.device_id,
  bootId = origin.boot_id, inspectionSessionId = origin.inspection_session_id } = {}) {
  return makeMessage("device_status", "esp32", bootId, envelopeSeq, 30 + envelopeSeq, {
    device_id: deviceId,
    boot_id: bootId,
    inspection_session_id: inspectionSessionId,
    last_command_id: null,
    last_command_result: null,
    last_command_error: null,
    session_state: motion === "stopped_settled" ? "active" : "stopped",
    motion_state: motion,
    status_seq: statusSeq,
    stationary_evidence_id: motion === "stopped_settled" ? "source-status-evidence" : null,
    stationary_sampled_at_uptime_ms: motion === "stopped_settled" ? 29 : null,
    vision_device_id: null,
    vision_boot_id: null,
    motion_permission: false,
    outputs_enabled: false,
  });
}

class FakeCharacteristic extends EventTarget {
  constructor(uuid) { super(); this.uuid = uuid; this.writes = []; }
  async startNotifications() { return this; }
  async writeValueWithResponse(value) { this.writes.push(new Uint8Array(value)); }
  notify(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const event = new Event("characteristicvaluechanged");
    Object.defineProperty(event, "target", { value: { value: view } });
    this.dispatchEvent(event);
  }
  notifyMessage(message, transferId) {
    for (const chunk of encodePhoneGattChunks(encodeLine(message), transferId)) this.notify(chunk);
  }
}

class FakeBluetoothDevice extends EventTarget {
  constructor() {
    super();
    this.name = "test peer";
    this.gatt = {
      connected: false,
      connect: async () => { this.gatt.connected = true; return this.gatt; },
      disconnect: () => {
        this.gatt.connected = false;
        const event = new Event("gattserverdisconnected");
        this.dispatchEvent(event);
      },
      getPrimaryService: async (uuid) => {
        assert.equal(uuid, PHONE_GATT_V3.service);
        return { getCharacteristic: async (characteristicUuid) => {
          if (characteristicUuid === PHONE_GATT_V3.deviceToPhone) return this.tx;
          if (characteristicUuid === PHONE_GATT_V3.phoneToDevice) return this.rx;
          throw new Error("unexpected characteristic");
        } };
      },
    };
    this.tx = new FakeCharacteristic(PHONE_GATT_V3.deviceToPhone);
    this.rx = new FakeCharacteristic(PHONE_GATT_V3.phoneToDevice);
  }
}

function fakeBluetooth() {
  const device = new FakeBluetoothDevice();
  const calls = [];
  return {
    device,
    calls,
    bluetooth: { requestDevice: async (options) => { calls.push(options); return device; } },
  };
}

test("fixed ATT framing round-trips bounded lines, supports transfer-id wrap, and rejects replay/out-of-order input", () => {
  const line = "x".repeat(1023) + "\n";
  const first = encodePhoneGattChunks(line, 65535);
  const second = encodePhoneGattChunks("ok\n", 0);
  assert.equal(first.length, 61);
  assert.ok(first.every((chunk) => chunk.byteLength <= 20));
  const assembler = new PhoneGattLineAssembler();
  let received = null;
  first.forEach((chunk, index) => { received = assembler.push(chunk, index); });
  assert.equal(received.byteLength, 1024);
  assert.equal(new TextDecoder().decode(received), line);
  assert.equal(new TextDecoder().decode(assembler.push(second[0], 300)), "ok\n");
  assert.throws(() => assembler.push(second[0], 301), /replay|out.of.order/);

  const ordered = encodePhoneGattChunks("a".repeat(40) + "\n", 4);
  const broken = new PhoneGattLineAssembler();
  broken.push(ordered[0], 0);
  assert.throws(() => broken.push(ordered[2], 1), /incomplete or out of order/);
  assert.throws(() => encodePhoneGattChunks("x".repeat(1024) + "\n", 1), /GATT messages must/);
});

test("partial GATT transfers expire locally and disconnect clears framing state", () => {
  const chunks = encodePhoneGattChunks("a".repeat(64) + "\n", 12);
  const assembler = new PhoneGattLineAssembler();
  assert.equal(assembler.push(chunks[0], 0), null);
  assert.throws(() => assembler.push(chunks[1], 1001), /expired/);
  assembler.disconnect();
  assert.equal(new TextDecoder().decode(assembler.push(encodePhoneGattChunks("ok\n", 0)[0], 1002)), "ok\n");
});

test("Web Bluetooth is called only by explicit connect and status uses local receive time with fail-closed offer gating", async () => {
  const { bluetooth, device, calls } = fakeBluetooth();
  let now = 10;
  const adapter = createWebBluetoothV3Adapter({ bluetooth, secureContext: true, monotonicNowMs: () => now, statusWaitMs: 500 });
  const lifecycle = [];
  const offers = [];
  adapter.subscribeLifecycle((event) => lifecycle.push(event));
  adapter.subscribeOffers((event) => offers.push(event));
  assert.equal(calls.length, 0);
  assert.equal(adapter.captureOffersEnabled, false);
  await adapter.connect();
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].filters, [{ services: [PHONE_GATT_V3.service] }]);

  now = 20;
  device.tx.notifyMessage(status(), 1);
  const afterStatus = status({ envelopeSeq: 2, statusSeq: 2 });
  const waiting = adapter.getFreshStatus({ origin, afterStatusSeq: 1 });
  now = 40;
  device.tx.notifyMessage(afterStatus, 2);
  const fresh = await waiting;
  assert.equal(fresh.message.payload.motion_state, "unverified");
  assert.equal(fresh.evidenceSource, "web_bluetooth_unverified");
  assert.equal(fresh.receivedMonotonicMs, 40);

  now = 50;
  const settled = status({ envelopeSeq: 3, statusSeq: 3, motion: "stopped_settled" });
  device.tx.notifyMessage(settled, 3);
  const offer = makeMessage("capture_offer", "esp32", origin.boot_id, 4, 40, {
    origin: { ...origin },
    status_seq: 3,
    stationary_evidence_id: "source-status-evidence",
  });
  device.tx.notifyMessage(offer, 4);
  assert.equal(offers.length, 1);
  assert.equal(offers[0].available, false);
  assert.deepEqual(offers[0].message, offer, "a valid offer is surfaced with its complete immutable origin/status correlation");
  assert.equal(offers[0].receivedMonotonicMs, 50);
  assert.equal(lifecycle.some((item) => item.event === "capture_disabled_unverified"), true);
  assert.equal(lifecycle.some((item) => item.type === "device_status" && item.payload.motion_permission === false), true);
  await adapter.close();
});

test("Web Bluetooth discards an offer whose origin does not match the pinned inspection session", async () => {
  const { bluetooth, device } = fakeBluetooth();
  let now = 20;
  const adapter = createWebBluetoothV3Adapter({ bluetooth, secureContext: true, monotonicNowMs: () => now });
  const lifecycle = [];
  const offers = [];
  adapter.subscribeLifecycle((event) => lifecycle.push(event));
  adapter.subscribeOffers((event) => offers.push(event));
  await adapter.connect();
  device.tx.notifyMessage(status({ envelopeSeq: 1, statusSeq: 1, motion: "stopped_settled" }), 1);
  const mismatchedOrigin = { ...origin, inspection_session_id: "another-inspection" };
  const offer = makeMessage("capture_offer", "esp32", origin.boot_id, 2, 40, {
    origin: mismatchedOrigin,
    status_seq: 1,
    stationary_evidence_id: "source-status-evidence",
  });
  device.tx.notifyMessage(offer, 2);
  assert.equal(offers.length, 0, "an offer cannot reach the coordinator when its inspection binding differs");
  assert.equal(lifecycle.some((event) => event.event === "capture_unavailable" && event.message?.payload?.origin?.inspection_session_id === "another-inspection"), true);
  await adapter.close();
});

test("phone result writes are chunked and receipt wait is correlated to origin plus phone session and sequence", async () => {
  const { bluetooth, device } = fakeBluetooth();
  let now = 100;
  const adapter = createWebBluetoothV3Adapter({ bluetooth, secureContext: true, monotonicNowMs: () => now });
  await adapter.connect();
  device.tx.notifyMessage(status(), 1);
  now = 110;
  const resultMessage = makeMessage("capture_result", "phone", "phone-session", 5, 100, {
    origin: { ...origin },
    status: "failed",
    error_code: "photo_cancelled",
  });
  const receiptPromise = adapter.waitForReceipt({ resultMessage, timeoutMs: 300 });
  const delivery = await adapter.sendCaptureResult(resultMessage);
  assert.equal(delivery.delivered, true);
  const firstWriteCount = device.rx.writes.length;
  const changedResult = makeMessage("capture_result", "phone", "phone-session-2", 1, 101, {
    origin: { ...origin }, status: "failed", error_code: "photo_cancelled",
  });
  await assert.rejects(adapter.sendCaptureResult(changedResult), /byte-identical saved result/);
  assert.equal(device.rx.writes.length, firstWriteCount, "altered result must be rejected before any GATT write");
  const assembler = new PhoneGattLineAssembler();
  let line = null;
  device.rx.writes.forEach((chunk, index) => { line = assembler.push(chunk, index); });
  assert.equal(new TextDecoder().decode(line), encodeLine(resultMessage));

  now = 120;
  const receipt = makeMessage("capture_receipt", "esp32", origin.boot_id, 2, 111, {
    origin: { ...origin },
    phone_result_session: resultMessage.session,
    phone_result_seq: resultMessage.seq,
    status: "rejected",
    error_code: "capture_unavailable",
  });
  device.tx.notifyMessage(receipt, 2);
  const acceptedReceipt = await receiptPromise;
  assert.deepEqual(acceptedReceipt.message, receipt);
  assert.equal(acceptedReceipt.receivedMonotonicMs, 120);
  await adapter.close();
});

test("inspection commands require fresh bound status and retry byte-identically", async () => {
  const { bluetooth, device } = fakeBluetooth();
  let now = 10;
  const adapter = createWebBluetoothV3Adapter({
    bluetooth,
    secureContext: true,
    monotonicNowMs: () => now,
    phoneSessionId: "phone-session-test",
    maxStatusAgeMs: 100,
  });
  await adapter.connect();
  await assert.rejects(adapter.sendInspectionCommand("start", { commandId: "cmd-test-1" }), /fresh device status/);

  now = 20;
  device.tx.notifyMessage(status(), 1);
  const firstDelivery = await adapter.sendInspectionCommand("start", { commandId: "cmd-test-1" });
  assert.equal(firstDelivery.delivered, true);
  const firstWriteCount = device.rx.writes.length;
  const firstAssembler = new PhoneGattLineAssembler();
  let firstLine = null;
  device.rx.writes.slice(0, firstWriteCount).forEach((chunk, index) => { firstLine = firstAssembler.push(chunk, index); });
  const commandMessage = decodeLine(firstLine);
  assert.equal(commandMessage.type, "inspection_command");
  assert.equal(commandMessage.source, "phone");
  assert.equal(commandMessage.session, "phone-session-test");
  assert.equal(commandMessage.seq, 1);
  assert.deepEqual(commandMessage.payload, {
    command_id: "cmd-test-1",
    inspection_session_id: origin.inspection_session_id,
    command: "start",
  });

  await adapter.sendInspectionCommand("start", { commandId: "cmd-test-1" });
  const retryAssembler = new PhoneGattLineAssembler();
  let retryLine = null;
  device.rx.writes.slice(firstWriteCount).forEach((chunk, index) => { retryLine = retryAssembler.push(chunk, index); });
  assert.equal(new TextDecoder().decode(retryLine), new TextDecoder().decode(firstLine));
  const writesAfterRetry = device.rx.writes.length;
  await assert.rejects(adapter.sendInspectionCommand("stop", { commandId: "cmd-test-1" }), /only retry the same command/);
  assert.equal(device.rx.writes.length, writesAfterRetry, "changed command-id reuse is rejected before GATT write");

  now = 121;
  await assert.rejects(adapter.sendInspectionCommand("pause", { commandId: "cmd-test-2" }), /fresh device status/);
  await adapter.close();
});

test("BLE command and capture-result messages share the persistent phone sequence stream", async () => {
  const { bluetooth, device } = fakeBluetooth();
  let nextSequence = 0;
  const allocatedSessions = [];
  const adapter = createWebBluetoothV3Adapter({
    bluetooth,
    secureContext: true,
    phoneSessionId: "phone-session-shared",
    sequenceAllocator: async (sessionId) => {
      allocatedSessions.push(sessionId);
      return nextSequence++;
    },
  });
  await adapter.connect();
  device.tx.notifyMessage(status(), 1);

  await adapter.sendInspectionCommand("start", { commandId: "shared-cmd-1" });
  await adapter.sendInspectionCommand("start", { commandId: "shared-cmd-1" });
  const resultSequence = nextSequence++;
  const result = makeMessage("capture_result", "phone", adapter.phoneSessionId, resultSequence, 40, {
    origin: { ...origin },
    status: "failed",
    error_code: "photo_cancelled",
  });
  await adapter.sendCaptureResult(result);
  await adapter.sendCaptureResult(result);
  await adapter.sendInspectionCommand("pause", { commandId: "shared-cmd-2" });

  const assembler = new PhoneGattLineAssembler();
  const messages = [];
  device.rx.writes.forEach((chunk, index) => {
    const line = assembler.push(chunk, index);
    if (line) messages.push(decodeLine(line));
  });
  assert.deepEqual(messages.map((message) => message.seq), [0, 0, 1, 1, 2]);
  assert.deepEqual(messages.map((message) => message.type), [
    "inspection_command", "inspection_command", "capture_result", "capture_result", "inspection_command",
  ]);
  assert.deepEqual(allocatedSessions, ["phone-session-shared", "phone-session-shared"]);
  await adapter.close();
});

test("BLE capture bridge refuses to call camera workflow while capability is hard-disabled", async () => {
  let receiveOffer;
  let handled = 0;
  const unavailable = [];
  const results = [];
  const service = {
    captureOffersEnabled: false,
    subscribeOffers(callback) { receiveOffer = callback; return () => { receiveOffer = null; }; },
  };
  const coordinator = {
    handleOffer() { handled++; return Promise.resolve({ state: "captured" }); },
    invalidate() {},
  };
  const bridge = bindPhoneBleCaptureV3({
    service,
    coordinator,
    onUnavailable: (event) => unavailable.push(event),
    onResult: (result) => results.push(result),
  });
  receiveOffer({ available: true, message: { type: "capture_offer" } });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(handled, 0, "the adapter capability gate blocks camera/storage coordinator invocation");
  assert.equal(unavailable[0]?.reason, "capture_disabled_unverified");
  assert.equal(results.length, 0);
  bridge.close();
  assert.equal(receiveOffer, null);
});

test("BLE capture bridge dispatches only an explicitly available offer from a capture-enabled adapter", async () => {
  let receiveOffer;
  const results = [];
  let handledOffer;
  const message = makeMessage("capture_offer", "esp32", origin.boot_id, 1, 10, {
    origin: { ...origin }, status_seq: 2, stationary_evidence_id: "evidence-2",
  });
  const service = {
    captureOffersEnabled: true,
    subscribeOffers(callback) { receiveOffer = callback; return () => { receiveOffer = null; }; },
  };
  const coordinator = { handleOffer(input) { handledOffer = input; return Promise.resolve({ state: "pending" }); } };
  const bridge = bindPhoneBleCaptureV3({ service, coordinator, onResult: (result) => results.push(result) });
  const deliveredMessage = structuredClone(message);
  receiveOffer({ available: true, message: deliveredMessage });
  deliveredMessage.payload.origin.request_id = "mutated-after-notification";
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(handledOffer, message, "offer identity is snapshotted before asynchronous coordinator dispatch");
  assert.deepEqual(results, [{ state: "pending" }]);
  bridge.close();
});

test("BLE bridge rejects malformed offers and reports synchronous coordinator failures", async () => {
  let receiveOffer;
  let handled = 0;
  const unavailable = [];
  const results = [];
  const service = {
    captureOffersEnabled: true,
    subscribeOffers(callback) { receiveOffer = callback; return () => { receiveOffer = null; }; },
  };
  const bridge = bindPhoneBleCaptureV3({
    service,
    coordinator: { handleOffer() { handled++; throw new Error("coordinator unavailable"); } },
    onUnavailable: (event) => unavailable.push(event),
    onResult: (result) => results.push(result),
  });
  receiveOffer({ available: true, message: { type: "capture_offer" } });
  assert.equal(handled, 0, "malformed events are rejected before coordinator invocation");
  assert.equal(unavailable[0]?.reason, "invalid_capture_offer");

  const message = makeMessage("capture_offer", "esp32", origin.boot_id, 1, 10, {
    origin: { ...origin }, status_seq: 2, stationary_evidence_id: "evidence-2",
  });
  receiveOffer({ available: true, message });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(handled, 1);
  assert.equal(results[0]?.state, "failed", "synchronous failures use the same terminal callback path");
  assert.equal(results[0]?.errorCode, "capture_failed");
  bridge.close();
});

test("Web Bluetooth unavailable/permission cancellation stays local and disconnect invalidates status", async () => {
  const unavailable = createWebBluetoothV3Adapter({ bluetooth: null, secureContext: true });
  await assert.rejects(unavailable.connect(), /unavailable/);
  const insecure = createWebBluetoothV3Adapter({ bluetooth: { requestDevice: async () => { throw new Error("must not prompt"); } }, secureContext: false });
  await assert.rejects(insecure.connect(), /secure context/);

  const { bluetooth, device } = fakeBluetooth();
  const adapter = createWebBluetoothV3Adapter({ bluetooth, secureContext: true });
  const events = [];
  adapter.subscribeLifecycle((event) => events.push(event));
  await adapter.connect();
  device.gatt.disconnect();
  assert.equal(adapter.connected, false);
  assert.equal(events.some((item) => item.event === "link_lost"), true);
});

test("device reboot and inspection-session changes reject pending status and receipt waits", async () => {
  const { bluetooth, device } = fakeBluetooth();
  let now = 10;
  const adapter = createWebBluetoothV3Adapter({ bluetooth, secureContext: true, monotonicNowMs: () => now, statusWaitMs: 500 });
  const events = [];
  adapter.subscribeLifecycle((event) => events.push(event));
  await adapter.connect();
  device.tx.notifyMessage(status(), 1);

  now = 20;
  const statusAfterReboot = adapter.getFreshStatus({ origin, afterStatusSeq: 1 });
  const resultBeforeReboot = makeMessage("capture_result", "phone", "phone-session", 6, 20, {
    origin: { ...origin }, status: "failed", error_code: "photo_cancelled",
  });
  const receiptAfterReboot = adapter.waitForReceipt({ resultMessage: resultBeforeReboot, timeoutMs: 500 });
  now = 30;
  device.tx.notifyMessage(status({ envelopeSeq: 1, statusSeq: 1, bootId: "boot-2" }), 2);
  await assert.rejects(statusAfterReboot, /rebooted/);
  await assert.rejects(receiptAfterReboot, /rebooted/);
  assert.equal(events.some((item) => item.event === "reboot"), true);

  const rebootedOrigin = { ...origin, boot_id: "boot-2" };
  device.tx.notifyMessage(status({ envelopeSeq: 2, statusSeq: 2, bootId: "boot-2" }), 3);
  now = 40;
  const statusAfterSessionChange = adapter.getFreshStatus({ origin: rebootedOrigin, afterStatusSeq: 2 });
  const resultBeforeSessionChange = makeMessage("capture_result", "phone", "phone-session", 7, 30, {
    origin: rebootedOrigin, status: "failed", error_code: "photo_cancelled",
  });
  const receiptAfterSessionChange = adapter.waitForReceipt({ resultMessage: resultBeforeSessionChange, timeoutMs: 500 });
  now = 50;
  device.tx.notifyMessage(status({ envelopeSeq: 1, statusSeq: 1, bootId: "boot-2", inspectionSessionId: "inspection-2" }), 4);
  await assert.rejects(statusAfterSessionChange, /session changed/);
  await assert.rejects(receiptAfterSessionChange, /session changed/);
  assert.equal(events.some((item) => item.event === "session_changed"), true);
  await adapter.close();
});
