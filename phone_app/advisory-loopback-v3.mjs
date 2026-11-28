import { decodeLine as decodeV2Line } from "./protocol.mjs";
import { makeMessage as makeV3Message, validateMessage as validateV3Message } from "./protocol-v3.mjs";

export const ADVISORY_LOOPBACK_BOUNDARY = Object.freeze({
  transport: "deterministic-in-process-loopback",
  authentication: "none; sender labels and bindings are not authentication",
  deviceEvidence: "synthetic-only-host-tests",
  physicalLink: "not-implemented",
});

const clone = (value) => structuredClone(value);
const validId = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const idFields = Object.freeze(["deviceId", "bootId", "inspectionSessionId", "visionSession"]);
const sameOrigin = (left, right) => left?.device_id === right?.deviceId
  && left?.boot_id === right?.bootId
  && left?.inspection_session_id === right?.inspectionSessionId;
const resultKey = (message) => JSON.stringify([
  message.payload.origin.device_id, message.payload.origin.boot_id,
  message.payload.origin.inspection_session_id, message.payload.origin.request_id,
]);
const asBigInt = (value) => { try { return typeof value === "bigint" ? value : BigInt(value); } catch { return null; } };

function checkedBinding(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).length !== idFields.length || idFields.some((key) => !validId(value[key]))) {
    throw new TypeError("Loopback connection requires bounded rover, boot, inspection, and vision-session identities.");
  }
  return Object.fromEntries(idFields.map((key) => [key, value[key]]));
}

function sameBinding(left, right) {
  return Boolean(left && right && idFields.every((key) => left[key] === right[key]));
}

/**
 * Deterministic host-only v2-row to v3-service boundary. It opens no port,
 * authenticates no sender, and marks all stationary evidence synthetic.
 */
export function createAdvisoryLoopbackV3Service({
  monotonicNowMs = () => globalThis.performance?.now?.() ?? 0,
  maxRowAgeMs = 1000,
  maxStatusAgeMs = 1000,
} = {}) {
  if (typeof monotonicNowMs !== "function") throw new TypeError("A receiver-monotonic clock is required.");
  for (const [value, label] of [[maxRowAgeMs, "row freshness"], [maxStatusAgeMs, "status freshness"]]) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`Loopback ${label} must be a positive integer.`);
  }

  let binding = null;
  let connected = false;
  let latestStatus = null;
  let statusReceivedMonotonicMs = null;
  let latestRow = null;
  let rowReceivedMonotonicMs = null;
  let lastRowSeq = null;
  let lastFrameId = null;
  let receiptSeq = 1;
  const subscribers = new Set();
  const delivered = new Map();
  const accepted = new Map();
  const receipts = new Map();

  function now() {
    const value = monotonicNowMs();
    if (!Number.isFinite(value) || value < 0) throw new RangeError("Loopback receiver clock must be finite and non-negative.");
    return value;
  }

  function notify(event) {
    const checked = clone(event);
    for (const callback of subscribers) callback(checked, now());
  }

  function requireConnection(origin = null) {
    if (!connected || !binding) throw new Error("Loopback service is disconnected.");
    if (origin && !sameOrigin(origin, binding)) throw new Error("Message origin does not match the explicit rover/boot/session binding.");
  }

  function failRow(reason) {
    latestRow = null;
    rowReceivedMonotonicMs = null;
    notify({ kind: "advisory_transport_event", event: reason, binding });
  }

  const service = {
    developmentOnly: true,
    requiresFreshRow: true,
    evidenceSource: "synthetic",
    monotonicNowMs: now,
    get isConnected() { return connected; },
    get currentBinding() { return binding ? clone(binding) : null; },
    get deliveredResults() { return [...delivered.values()].map(({ message }) => clone(message)); },
    connect(requestedBinding) {
      const next = checkedBinding(requestedBinding);
      const sameSession = sameBinding(binding, next);
      const changed = Boolean(binding && !sameSession);
      if (changed) notify({ kind: "advisory_transport_event", event: "session_changed", binding });
      binding = next;
      connected = true;
      latestStatus = null;
      statusReceivedMonotonicMs = null;
      latestRow = null;
      rowReceivedMonotonicMs = null;
      if (!sameSession) {
        lastRowSeq = null;
        lastFrameId = null;
      }
      return { connected: true, binding: clone(binding), evidenceSource: "synthetic" };
    },
    disconnect(reason = "link_lost") {
      if (!connected) return false;
      const previous = clone(binding);
      connected = false;
      latestStatus = null;
      statusReceivedMonotonicMs = null;
      latestRow = null;
      rowReceivedMonotonicMs = null;
      notify({ kind: "advisory_transport_event", event: reason === "link_lost" ? "link_lost" : "disconnected", binding: previous });
      return true;
    },
    setDeviceStatus(message, { receivedMonotonicMs = now() } = {}) {
      requireConnection();
      const checked = validateV3Message(clone(message));
      if (checked.type !== "device_status" || checked.payload.device_id !== binding.deviceId
        || checked.payload.boot_id !== binding.bootId
        || checked.payload.inspection_session_id !== binding.inspectionSessionId) {
        notify({ kind: "advisory_transport_event", event: "session_changed", binding });
        throw new Error("Loopback v3 status does not match its bound rover session.");
      }
      if (!Number.isFinite(receivedMonotonicMs) || receivedMonotonicMs < 0) throw new RangeError("Status receive time must be receiver-monotonic.");
      latestStatus = checked;
      statusReceivedMonotonicMs = receivedMonotonicMs;
      notify(clone(checked));
      return clone(checked);
    },
    ingestV2RowLine(raw, { receivedMonotonicMs = now() } = {}) {
      requireConnection();
      let message;
      try { message = decodeV2Line(raw); }
      catch (error) { failRow("row_invalid"); throw error; }
      if (!Number.isFinite(receivedMonotonicMs) || receivedMonotonicMs < 0) {
        failRow("row_invalid");
        throw new RangeError("Row receive time must be receiver-monotonic.");
      }
      if (message.source !== "uno_q" || !["row_hint", "row_unavailable"].includes(message.type)
        || message.session !== binding.visionSession) {
        failRow("row_invalid");
        throw new Error("Only the explicitly bound v2 UNO Q row session is accepted.");
      }
      const frameId = asBigInt(message.payload.frame_id);
      const seq = asBigInt(message.seq);
      if (frameId === null || seq === null
        || (lastRowSeq !== null && seq <= lastRowSeq)
        || (lastFrameId !== null && frameId <= lastFrameId)) {
        failRow("row_invalid");
        throw new Error("V2 row sequence and frame identity must increase strictly.");
      }
      lastRowSeq = seq;
      lastFrameId = frameId;
      latestRow = clone(message);
      rowReceivedMonotonicMs = receivedMonotonicMs;
      if (message.type === "row_unavailable" || message.payload.row_found !== true) {
        notify({ kind: "advisory_transport_event", event: "row_unavailable", binding });
      }
      return clone(message);
    },
    async getFreshRow({ origin, signal } = {}) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      requireConnection(origin);
      const received = rowReceivedMonotonicMs;
      const current = now();
      if (!latestRow || received === null) {
        failRow("row_unavailable");
        throw new Error("No bound v2 row advisory is available.");
      }
      if (current < received || current - received > maxRowAgeMs) {
        failRow("row_stale");
        throw new Error("Bound v2 row advisory is stale on the receiver-monotonic clock.");
      }
      if (latestRow.type !== "row_hint" || latestRow.source !== "uno_q"
        || latestRow.session !== binding.visionSession || latestRow.payload.row_found !== true) {
        failRow("row_unavailable");
        throw new Error("A fresh available UNO Q row hint is required.");
      }
      return {
        message: clone(latestRow),
        receivedMonotonicMs: received,
        binding: clone(binding),
        evidenceSource: "synthetic",
      };
    },
    async getFreshStatus({ origin, signal } = {}) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      requireConnection(origin);
      if (!latestStatus || statusReceivedMonotonicMs === null) throw new Error("No bound v3 device status is available.");
      const current = now();
      if (current < statusReceivedMonotonicMs || current - statusReceivedMonotonicMs > maxStatusAgeMs) {
        throw new Error("Bound v3 status is stale on the receiver-monotonic clock.");
      }
      return {
        message: clone(latestStatus),
        receivedMonotonicMs: statusReceivedMonotonicMs,
        evidenceSource: "synthetic",
        stationaryEvidenceSynthetic: true,
      };
    },
    async sendCaptureResult(message, { signal } = {}) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      const checked = validateV3Message(clone(message));
      if (checked.type !== "capture_result" || checked.source !== "phone") throw new TypeError("A validated v3 phone capture_result is required.");
      requireConnection(checked.payload.origin);
      const key = resultKey(checked);
      const prior = delivered.get(key);
      if (prior) {
        if (JSON.stringify(prior.message) !== JSON.stringify(checked)) throw new Error("A result identity was replayed with different content.");
        return { delivered: true, duplicate: true, evidenceSource: "synthetic" };
      }
      delivered.set(key, { message: clone(checked), deliveredMonotonicMs: now() });
      return { delivered: true, duplicate: false, evidenceSource: "synthetic" };
    },
    acceptDeliveredResult(message, { status = "accepted", errorCode = "capture_not_authorized" } = {}) {
      const checked = validateV3Message(clone(message));
      if (checked.type !== "capture_result" || checked.source !== "phone") throw new TypeError("A validated v3 phone capture_result is required.");
      requireConnection(checked.payload.origin);
      const key = resultKey(checked);
      const delivery = delivered.get(key);
      if (!delivery || JSON.stringify(delivery.message) !== JSON.stringify(checked)) throw new Error("The exact capture_result must be delivered before the rover can accept it.");
      if (accepted.has(key)) return clone(accepted.get(key));
      const payload = {
        origin: clone(checked.payload.origin),
        phone_result_session: checked.session,
        phone_result_seq: checked.seq,
        status,
        ...(status === "rejected" ? { error_code: errorCode } : {}),
      };
      const receipt = {
        message: makeV3Message("capture_receipt", "esp32", binding.bootId, receiptSeq++, Math.max(0, Math.floor(now())), payload),
        receivedMonotonicMs: now(),
        evidenceSource: "synthetic",
      };
      accepted.set(key, clone(receipt));
      receipts.set(key, clone(receipt));
      return clone(receipt);
    },
    async waitForReceipt({ origin, resultMessage, signal } = {}) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      requireConnection(origin);
      const checked = validateV3Message(clone(resultMessage));
      if (checked.type !== "capture_result" || !sameOrigin(checked.payload.origin, binding)) return null;
      const key = resultKey(checked);
      const receipt = receipts.get(key);
      if (!receipt) return null;
      receipts.delete(key);
      return clone(receipt);
    },
    subscribeLifecycle(callback) {
      if (typeof callback !== "function") throw new TypeError("Lifecycle listener must be a function.");
      subscribers.add(callback);
      return () => subscribers.delete(callback);
    },
  };
  return Object.freeze(service);
}
