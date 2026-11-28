import { decodeLine, encodeLine, makeMessage, validateMessage } from "./protocol-v3.mjs";

export const PHONE_GATT_V3 = Object.freeze({
  service: "f4d1c200-7a3e-4d91-ae42-6f32b96c0000",
  deviceToPhone: "f4d1c201-7a3e-4d91-ae42-6f32b96c0000",
  phoneToDevice: "f4d1c202-7a3e-4d91-ae42-6f32b96c0000",
  // BLE carries bounded control/result metadata only. Captured image bytes are
  // never sent over GATT; they remain on the phone and the result carries an id.
  maxLineBytes: 1024,
  maxChunkBytes: 20,
  headerBytes: 3,
  payloadBytes: 17,
  partialTimeoutMs: 1000,
});

const clone = (value) => structuredClone(value);
const validId = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const sameOrigin = (left, right) => ["device_id", "boot_id", "inspection_session_id", "request_id"]
  .every((key) => left?.[key] === right?.[key]);
const ORIGIN_KEYS = ["device_id", "boot_id", "inspection_session_id", "request_id"];
const originKey = (origin) => JSON.stringify(ORIGIN_KEYS.map((key) => origin?.[key] ?? null));
const resultKey = (message) => originKey(message.payload.origin) + "|" + message.session + "|" + message.seq;
const offerKey = (message) => originKey(message.payload.origin);
const newer16 = (candidate, previous) => {
  const difference = (candidate - previous) & 0xffff;
  return difference !== 0 && difference < 0x8000;
};

function createOpaqueId(prefix) {
  const random = globalThis.crypto?.randomUUID?.();
  if (random) return `${prefix}-${random}`;
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
}

export function encodePhoneGattChunks(line, transferId) {
  const bytes = typeof line === "string" ? new TextEncoder().encode(line) : line;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > PHONE_GATT_V3.maxLineBytes
    || bytes.at(-1) !== 0x0a || !Number.isInteger(transferId) || transferId < 0 || transferId > 0xffff) {
    throw new TypeError("GATT messages must be bounded UTF-8 JSONL with a 16-bit transfer id.");
  }
  const chunks = [];
  for (let offset = 0, index = 0; offset < bytes.length; offset += PHONE_GATT_V3.payloadBytes, index++) {
    if (index > 240) throw new RangeError("GATT message exceeds the 241-fragment bound.");
    const payload = bytes.subarray(offset, Math.min(offset + PHONE_GATT_V3.payloadBytes, bytes.length));
    const chunk = new Uint8Array(PHONE_GATT_V3.headerBytes + payload.length);
    chunk[0] = transferId & 0xff;
    chunk[1] = (transferId >>> 8) & 0xff;
    chunk[2] = index;
    chunk.set(payload, PHONE_GATT_V3.headerBytes);
    chunks.push(chunk);
  }
  return chunks;
}

export class PhoneGattLineAssembler {
  constructor({ monotonicNowMs = () => globalThis.performance?.now?.() ?? 0 } = {}) {
    this.monotonicNowMs = monotonicNowMs;
    this.reset();
  }

  reset() {
    this.transferId = null;
    this.lastTransferId = null;
    this.nextFragment = 0;
    this.parts = [];
    this.byteLength = 0;
    this.lastByteAt = null;
  }

  disconnect() { this.reset(); }

  push(value, receivedAtMs = this.monotonicNowMs()) {
    const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
    if (bytes.byteLength < 4 || bytes.byteLength > PHONE_GATT_V3.maxChunkBytes) {
      this.#clearPartial();
      throw new Error("GATT chunk length is outside the fixed ATT value bound.");
    }
    if (!Number.isFinite(receivedAtMs)) throw new TypeError("Receive time must be monotonic milliseconds.");
    if (this.transferId !== null && receivedAtMs - this.lastByteAt > PHONE_GATT_V3.partialTimeoutMs) {
      this.#clearPartial();
      if (bytes[2] !== 0) throw new Error("GATT partial message expired.");
    }
    const transferId = bytes[0] | (bytes[1] << 8);
    const fragment = bytes[2];
    if (fragment === 0) {
      if ((this.lastTransferId !== null && !newer16(transferId, this.lastTransferId))
        || (this.transferId !== null && (transferId === this.transferId || !newer16(transferId, this.transferId)))) {
        this.#clearPartial();
        throw new Error("GATT transfer replay or out-of-order transfer.");
      }
      this.transferId = transferId;
      this.nextFragment = 1;
      this.parts = [];
      this.byteLength = 0;
    } else if (this.transferId === null || transferId !== this.transferId || fragment !== this.nextFragment) {
      this.#clearPartial();
      throw new Error("GATT fragment sequence is incomplete or out of order.");
    } else {
      if (this.nextFragment > 240) { this.#clearPartial(); throw new Error("GATT fragment count exceeds bound."); }
      this.nextFragment++;
    }

    const payload = bytes.subarray(PHONE_GATT_V3.headerBytes);
    for (let index = 0; index < payload.length; index++) {
      const byte = payload[index];
      if (byte === 0x0a) {
        if (index !== payload.length - 1 || this.byteLength >= PHONE_GATT_V3.maxLineBytes) {
          this.#clearPartial();
          throw new Error("A GATT transfer must contain exactly one bounded JSONL line.");
        }
        if (index > 0) this.parts.push(payload.subarray(0, index).slice());
        this.parts.push(Uint8Array.of(byte));
        const line = new Uint8Array(this.byteLength + 1);
        let offset = 0;
        for (const part of this.parts) { line.set(part, offset); offset += part.length; }
        this.lastTransferId = transferId;
        this.#clearPartial();
        return line;
      }
      if (this.byteLength >= PHONE_GATT_V3.maxLineBytes - 1) {
        this.#clearPartial();
        throw new Error("GATT JSONL message exceeds 1024 bytes.");
      }
      this.byteLength++;
    }
    this.parts.push(payload.slice());
    this.lastByteAt = receivedAtMs;
    return null;
  }

  #clearPartial() {
    this.transferId = null;
    this.nextFragment = 0;
    this.parts = [];
    this.byteLength = 0;
    this.lastByteAt = null;
  }
}

/**
 * Explicit-action Web Bluetooth adapter. Inspection commands are protocol
 * messages, not a motor API. Firmware must still reject them unless its
 * independently reviewed safety gates are configured. Capture stays closed.
 */
export function createWebBluetoothV3Adapter({
  bluetooth = globalThis.navigator?.bluetooth,
  monotonicNowMs = () => globalThis.performance?.now?.() ?? 0,
  secureContext = globalThis.isSecureContext === true,
  maxStatusAgeMs = 1000,
  receiptMaxAgeMs = 5000,
  statusWaitMs = 4000,
  writeChunkDelayMs = 0,
  phoneSessionId = null,
  sequenceAllocator = null,
} = {}) {
  let device = null;
  let server = null;
  let tx = null;
  let rx = null;
  let connected = false;
  let transferId = 0;
  const outboundSessionId = phoneSessionId ?? createOpaqueId("phone");
  if (!validId(outboundSessionId)) throw new TypeError("Phone session id must be an opaque protocol id.");
  if (sequenceAllocator !== null && typeof sequenceAllocator !== "function") {
    throw new TypeError("Phone sequence allocator must be a function when provided.");
  }
  let lastAllocatedSequence = -1;
  let highestQueuedSequence = -1;
  let sequenceAllocationQueue = Promise.resolve();
  let outboundWriteQueue = Promise.resolve();
  let pinned = null;
  let lastEnvelopeSeq = null;
  let lastStatusSeq = null;
  let latestStatus = null;
  const seenOffers = new Set();
  const subscribers = new Set();
  const offerSubscribers = new Set();
  const statusWaiters = new Set();
  const receiptWaiters = new Map();
  const recentReceipts = new Map();
  const sentResultsByOrigin = new Map();
  const sentCommandsById = new Map();
  const sentLinesBySequence = new Map();
  const assembler = new PhoneGattLineAssembler({ monotonicNowMs });
  const textEncoder = new TextEncoder();

  function emitLifecycle(event, message = null) {
    const value = { kind: "transport_event", event, message: message ? clone(message) : null };
    for (const callback of subscribers) callback(value);
  }

  function rejectStatusWaiters(error) {
    for (const waiter of statusWaiters) {
      clearTimeout(waiter.timer);
      waiter.cleanup?.();
      waiter.reject(error);
    }
    statusWaiters.clear();
  }

  function rejectReceiptWaiters(error) {
    for (const waiter of receiptWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.cleanup?.();
      waiter.reject(error);
    }
    receiptWaiters.clear();
  }

  function deviceDisconnected() {
    connected = false;
    tx = null;
    rx = null;
    server = null;
    latestStatus = null;
    assembler.disconnect();
    rejectStatusWaiters(new Error("Bluetooth link disconnected; status is unavailable."));
    rejectReceiptWaiters(new Error("Bluetooth link disconnected before a correlated receipt arrived."));
    emitLifecycle("link_lost");
  }

  function routeStatus(message, receivedAt) {
    const value = message.payload;
    const nextBinding = { deviceId: value.device_id, bootId: value.boot_id, inspectionSessionId: value.inspection_session_id };
    if (!pinned) {
      pinned = nextBinding;
      lastEnvelopeSeq = null;
      lastStatusSeq = null;
      seenOffers.clear();
    } else if (value.device_id !== pinned.deviceId) {
      latestStatus = null;
      rejectStatusWaiters(new Error("Bluetooth device identity changed; status is unavailable."));
      rejectReceiptWaiters(new Error("Bluetooth device identity changed before a correlated receipt arrived."));
      emitLifecycle("device_identity_changed");
      return;
    } else if (value.boot_id !== pinned.bootId) {
      latestStatus = null;
      rejectStatusWaiters(new Error("Bluetooth device rebooted; fresh status is unavailable."));
      rejectReceiptWaiters(new Error("Bluetooth device rebooted before a correlated receipt arrived."));
      emitLifecycle("reboot", message);
      pinned = nextBinding;
      lastEnvelopeSeq = null;
      lastStatusSeq = null;
      latestStatus = null;
      seenOffers.clear();
    } else if (value.inspection_session_id !== pinned.inspectionSessionId) {
      latestStatus = null;
      rejectStatusWaiters(new Error("Bluetooth inspection session changed; fresh status is unavailable."));
      rejectReceiptWaiters(new Error("Bluetooth inspection session changed before a correlated receipt arrived."));
      emitLifecycle("session_changed", message);
      pinned = nextBinding;
      lastEnvelopeSeq = null;
      lastStatusSeq = null;
      latestStatus = null;
      seenOffers.clear();
    }
    if (lastEnvelopeSeq !== null && message.seq <= lastEnvelopeSeq) {
      emitLifecycle("sequence_replay");
      return;
    }
    const statusSeq = BigInt(value.status_seq);
    if (lastStatusSeq !== null && statusSeq <= lastStatusSeq) {
      emitLifecycle("status_replay");
      return;
    }
    lastEnvelopeSeq = message.seq;
    lastStatusSeq = statusSeq;
    latestStatus = { message: clone(message), receivedMonotonicMs: receivedAt, evidenceSource: "web_bluetooth_unverified" };
    for (const callback of subscribers) callback(clone(message));
    for (const waiter of [...statusWaiters]) {
      if (receivedAt > waiter.afterMonotonicMs && statusSeq > waiter.afterStatusSeq) {
        clearTimeout(waiter.timer);
        statusWaiters.delete(waiter);
        waiter.cleanup?.();
        waiter.resolve(clone(latestStatus));
      }
    }
  }

  function routeOffer(message, receivedAt) {
    const origin = message.payload.origin;
    const key = offerKey(message);
    const status = latestStatus;
    const fresh = status && monotonicNowMs() >= status.receivedMonotonicMs
      && monotonicNowMs() - status.receivedMonotonicMs <= maxStatusAgeMs;
    const bindingMatches = pinned && origin.device_id === pinned.deviceId && origin.boot_id === pinned.bootId
      && origin.inspection_session_id === pinned.inspectionSessionId;
    const statusMatches = fresh && status.message.payload.session_state === "active"
      && status.message.payload.motion_state === "stopped_settled"
      && status.message.payload.stationary_evidence_id === message.payload.stationary_evidence_id
      && BigInt(status.message.payload.status_seq) === BigInt(message.payload.status_seq);
    if (!connected || !bindingMatches || !statusMatches || seenOffers.has(key) || seenOffers.size >= 32
      || (lastEnvelopeSeq !== null && message.seq <= lastEnvelopeSeq)) {
      emitLifecycle("capture_unavailable", message);
      return;
    }
    lastEnvelopeSeq = message.seq;
    seenOffers.add(key);
    // Source-only fail-closed gate: firmware has no reviewed stop-source
    // implementation, so even a syntactically valid external offer is not
    // forwarded into camera/storage.
    emitLifecycle("capture_disabled_unverified", message);
    for (const callback of offerSubscribers) callback({ message: clone(message), receivedMonotonicMs: receivedAt, available: false });
  }

  function routeReceipt(message, receivedAt) {
    const origin = message.payload.origin;
    if (!pinned || origin.device_id !== pinned.deviceId || origin.boot_id !== pinned.bootId
      || origin.inspection_session_id !== pinned.inspectionSessionId
      || (lastEnvelopeSeq !== null && message.seq <= lastEnvelopeSeq)) {
      emitLifecycle("receipt_unavailable", message);
      return;
    }
    lastEnvelopeSeq = message.seq;
    const key = originKey(message.payload.origin) + "|" + message.payload.phone_result_session + "|" + message.payload.phone_result_seq;
    const envelope = { message: clone(message), receivedMonotonicMs: receivedAt, evidenceSource: "web_bluetooth_unverified" };
    const waiter = receiptWaiters.get(key);
    if (waiter) {
      clearTimeout(waiter.timer);
      receiptWaiters.delete(key);
      waiter.cleanup?.();
      waiter.resolve(envelope);
    } else {
      recentReceipts.set(key, envelope);
      if (recentReceipts.size > 32) recentReceipts.delete(recentReceipts.keys().next().value);
    }
  }

  function onNotification(event) {
    const receivedAt = monotonicNowMs();
    try {
      const bytes = new Uint8Array(event.target.value.buffer, event.target.value.byteOffset, event.target.value.byteLength);
      const line = assembler.push(bytes, receivedAt);
      if (!line) return;
      const message = decodeLine(line);
      if (message.source !== "esp32") throw new Error("Only ESP32 v3 messages are accepted on the notify characteristic.");
      if (message.type === "device_status") routeStatus(message, receivedAt);
      else if (message.type === "capture_offer") routeOffer(message, receivedAt);
      else if (message.type === "capture_receipt") routeReceipt(message, receivedAt);
      else throw new Error("Unexpected message direction on the notify characteristic.");
    } catch {
      emitLifecycle("malformed_or_replayed_message");
    }
  }

  async function connect() {
    if (!secureContext) throw new Error("Web Bluetooth requires a secure context such as HTTPS or localhost.");
    if (!bluetooth || typeof bluetooth.requestDevice !== "function") throw new Error("Web Bluetooth is unavailable in this browser.");
    if (connected) return { connected: true, deviceName: device?.name ?? "selected ESP32", captureAvailable: false };
    // Called only from the explicit Developer tools button; no background scan.
    device = await bluetooth.requestDevice({ filters: [{ services: [PHONE_GATT_V3.service] }] });
    if (!device?.gatt) throw new Error("The selected Bluetooth device has no GATT server.");
    device.addEventListener?.("gattserverdisconnected", deviceDisconnected);
    server = await device.gatt.connect();
    const service = await server.getPrimaryService(PHONE_GATT_V3.service);
    tx = await service.getCharacteristic(PHONE_GATT_V3.deviceToPhone);
    rx = await service.getCharacteristic(PHONE_GATT_V3.phoneToDevice);
    tx.addEventListener("characteristicvaluechanged", onNotification);
    await tx.startNotifications();
    connected = true;
    latestStatus = null;
    assembler.disconnect();
    emitLifecycle("connected");
    return { connected: true, deviceName: device.name ?? "selected ESP32", captureAvailable: false };
  }

  async function disconnect() {
    if (device?.gatt?.connected) device.gatt.disconnect();
    else if (connected) deviceDisconnected();
  }

  async function allocatePhoneSequence() {
    const allocation = sequenceAllocationQueue.then(async () => {
      const candidate = sequenceAllocator
        ? await sequenceAllocator(outboundSessionId)
        : (lastAllocatedSequence < 0 ? 1 : lastAllocatedSequence + 1);
      if (!Number.isSafeInteger(candidate) || candidate < 0 || candidate > 0xffffffff) {
        throw new RangeError("V3 phone sequence allocator returned an invalid or exhausted sequence.");
      }
      if (candidate <= lastAllocatedSequence) {
        throw new Error("V3 phone sequence allocator must share one strictly increasing session stream.");
      }
      lastAllocatedSequence = candidate;
      return candidate;
    });
    sequenceAllocationQueue = allocation.catch(() => {});
    return allocation;
  }

  async function writeMessage(message, encodedLine = null) {
    validateMessage(message);
    if (!connected || !rx) throw new Error("Bluetooth GATT link is not connected.");
    const bytes = textEncoder.encode(encodedLine ?? encodeLine(message));
    if (bytes.byteLength > PHONE_GATT_V3.maxLineBytes) throw new Error("Protocol v3 GATT line exceeds 1024 bytes.");
    transferId = (transferId + 1) & 0xffff;
    const chunks = encodePhoneGattChunks(bytes, transferId);
    for (const chunk of chunks) {
      if (!connected || !rx) throw new Error("Bluetooth link was lost during message delivery.");
      if (typeof rx.writeValueWithResponse === "function") await rx.writeValueWithResponse(chunk);
      else throw new Error("This browser lacks acknowledged GATT writes; result delivery is unavailable.");
      if (writeChunkDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, writeChunkDelayMs));
    }
    return { delivered: true, evidenceSource: "web_bluetooth_transport_write_ack" };
  }

  function queuePhoneMessage(message) {
    const line = encodeLine(message);
    const prior = sentLinesBySequence.get(message.seq);
    if (prior !== undefined && prior !== line) {
      throw new Error("A phone sequence may only retry its byte-identical message.");
    }
    if (prior === undefined) {
      if (message.seq <= highestQueuedSequence) {
        throw new Error("Phone messages must be written in strictly increasing shared sequence order.");
      }
      if (sentLinesBySequence.size >= 64) {
        throw new Error("The bounded combined phone-message replay ledger is full for this adapter lifetime.");
      }
      sentLinesBySequence.set(message.seq, line);
      highestQueuedSequence = message.seq;
    }
    const delivery = outboundWriteQueue.then(() => writeMessage(message, line));
    outboundWriteQueue = delivery.catch(() => {});
    return delivery;
  }

  return Object.freeze({
    adapterType: "web_bluetooth_v3_opt_in",
    requiresFreshRow: false,
    captureOffersEnabled: false,
    monotonicNowMs,
    get phoneSessionId() { return outboundSessionId; },
    get connected() { return connected; },
    get selectedDeviceName() { return device?.name ?? null; },
    connect,
    disconnect,
    async getFreshStatus({ origin, afterStatusSeq, signal } = {}) {
      if (!connected) throw new Error("Bluetooth link is disconnected.");
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const afterMonotonicMs = monotonicNowMs();
      const seq = BigInt(afterStatusSeq);
      return new Promise((resolve, reject) => {
        const waiter = { afterMonotonicMs, afterStatusSeq: seq, resolve, reject, timer: null, cleanup: null };
        const onAbort = () => {
          clearTimeout(waiter.timer);
          statusWaiters.delete(waiter);
          waiter.cleanup?.();
          reject(new DOMException("Aborted", "AbortError"));
        };
        waiter.cleanup = () => signal?.removeEventListener("abort", onAbort);
        waiter.timer = setTimeout(() => {
          statusWaiters.delete(waiter);
          waiter.cleanup?.();
          reject(new Error("No fresh post-consent device status arrived."));
        }, statusWaitMs);
        signal?.addEventListener("abort", onAbort, { once: true });
        statusWaiters.add(waiter);
        if (signal?.aborted) { onAbort(); return; }
        if (origin && pinned && (origin.device_id !== pinned.deviceId || origin.boot_id !== pinned.bootId
          || origin.inspection_session_id !== pinned.inspectionSessionId)) onAbort();
      });
    },
    async sendCaptureResult(message) {
      if (message?.type !== "capture_result" || message?.source !== "phone") throw new TypeError("A phone v3 capture_result is required.");
      validateMessage(message);
      const key = originKey(message.payload.origin);
      const line = encodeLine(message);
      const previous = sentResultsByOrigin.get(key);
      if (previous !== undefined && previous !== line) {
        throw new Error("A capture origin may only retry its byte-identical saved result.");
      }
      if (previous === undefined && sentResultsByOrigin.size >= 32) {
        throw new Error("The bounded result replay ledger is full for this adapter lifetime.");
      }
      sentResultsByOrigin.set(key, line);
      return queuePhoneMessage(message);
    },
    async sendInspectionCommand(command, { commandId = createOpaqueId("cmd") } = {}) {
      if (!connected) throw new Error("Bluetooth GATT link is not connected.");
      if (!validId(commandId)) throw new TypeError("Inspection command id must be an opaque protocol id.");
      const previous = sentCommandsById.get(commandId);
      if (previous) {
        if (previous.command !== command) throw new Error("An inspection command id may only retry the same command.");
        return queuePhoneMessage(previous.message);
      }
      if (sentCommandsById.size >= 32) throw new Error("The bounded command replay ledger is full for this adapter lifetime.");
      const status = latestStatus;
      const age = status ? monotonicNowMs() - status.receivedMonotonicMs : Infinity;
      const inspectionSessionId = status?.message?.payload?.inspection_session_id;
      if (!status || age < 0 || age > maxStatusAgeMs || !validId(inspectionSessionId)) {
        throw new Error("A fresh device status with an inspection-session binding is required before sending a command.");
      }
      const firstStatus = latestStatus;
      const sequence = await allocatePhoneSequence();
      const statusAfterAllocation = latestStatus;
      const ageAfterAllocation = statusAfterAllocation
        ? monotonicNowMs() - statusAfterAllocation.receivedMonotonicMs : Infinity;
      const currentInspectionSessionId = statusAfterAllocation?.message?.payload?.inspection_session_id;
      if (!statusAfterAllocation || ageAfterAllocation < 0 || ageAfterAllocation > maxStatusAgeMs
        || !validId(currentInspectionSessionId)
        || currentInspectionSessionId !== firstStatus.message.payload.inspection_session_id) {
        throw new Error("Fresh device status binding changed while reserving the phone sequence.");
      }
      const message = makeMessage("inspection_command", "phone", outboundSessionId, sequence,
        Math.max(0, Math.trunc(monotonicNowMs())), {
          command_id: commandId,
          inspection_session_id: currentInspectionSessionId,
          command,
        });
      sentCommandsById.set(commandId, { command, message: clone(message) });
      return queuePhoneMessage(message);
    },
    waitForReceipt({ resultMessage, signal, timeoutMs = 5000 } = {}) {
      validateMessage(resultMessage);
      const key = resultKey(resultMessage);
      const cached = recentReceipts.get(key);
      if (cached && monotonicNowMs() - cached.receivedMonotonicMs <= receiptMaxAgeMs) {
        recentReceipts.delete(key);
        return Promise.resolve(clone(cached));
      }
      return new Promise((resolve, reject) => {
        const waiter = { resolve, reject, timer: null, cleanup: null };
        const onAbort = () => { clearTimeout(waiter.timer); receiptWaiters.delete(key); waiter.cleanup?.(); reject(new DOMException("Aborted", "AbortError")); };
        waiter.cleanup = () => signal?.removeEventListener("abort", onAbort);
        waiter.timer = setTimeout(() => { receiptWaiters.delete(key); waiter.cleanup?.(); resolve(null); }, timeoutMs);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) { onAbort(); return; }
        receiptWaiters.set(key, waiter);
      });
    },
    subscribeLifecycle(callback) {
      if (typeof callback !== "function") throw new TypeError("Lifecycle listener must be a function.");
      subscribers.add(callback);
      return () => subscribers.delete(callback);
    },
    subscribeOffers(callback) {
      if (typeof callback !== "function") throw new TypeError("Offer listener must be a function.");
      offerSubscribers.add(callback);
      return () => offerSubscribers.delete(callback);
    },
    async sendMessage(message) { return writeMessage(message); },
    async waitForReceiptMessage({ origin, phoneResultSession, phoneResultSeq, timeoutMs = 5000, signal } = {}) {
      if (!validId(phoneResultSession) || !Number.isInteger(phoneResultSeq) || phoneResultSeq < 0) throw new TypeError("Receipt correlation key is invalid.");
      const key = originKey(origin) + "|" + phoneResultSession + "|" + phoneResultSeq;
      const cached = recentReceipts.get(key);
      if (cached && monotonicNowMs() - cached.receivedMonotonicMs <= receiptMaxAgeMs) return clone(cached);
      return new Promise((resolve, reject) => {
        const waiter = { resolve, reject, timer: null, cleanup: null };
        const onAbort = () => { clearTimeout(waiter.timer); receiptWaiters.delete(key); waiter.cleanup?.(); reject(new DOMException("Aborted", "AbortError")); };
        waiter.cleanup = () => signal?.removeEventListener("abort", onAbort);
        waiter.timer = setTimeout(() => { receiptWaiters.delete(key); waiter.cleanup?.(); resolve(null); }, timeoutMs);
        signal?.addEventListener("abort", onAbort, { once: true });
        if (signal?.aborted) { onAbort(); return; }
        receiptWaiters.set(key, waiter);
      });
    },
    async close() { await disconnect(); },
  });
}
