import { makeMessage, validateMessage } from "./protocol-v3.mjs";

export const V3_SERVICE_BOUNDARY = Object.freeze({
  transport: "unimplemented",
  authentication: "unimplemented",
  discovery: "unimplemented",
  stationaryEvidence: "synthetic-only-in-development-fake",
});

const clone = (value) => structuredClone(value);

export function assertV3ServiceAdapter(adapter) {
  const required = ["getFreshStatus", "sendCaptureResult", "waitForReceipt", "subscribeLifecycle", "monotonicNowMs"];
  if (!adapter || required.some((name) => typeof adapter[name] !== "function")) {
    throw new TypeError("V3 service adapter must supply fresh status, monotonic receive time, result delivery, receipt wait, and lifecycle subscription methods.");
  }
  return adapter;
}

/** Explicitly synthetic status for deterministic host tests; it proves no physical stop. */
export function makeSyntheticStationaryStatus({
  deviceId = "dev-rover",
  bootId = "dev-boot",
  inspectionSessionId = "dev-inspection",
  statusSeq = 2,
  envelopeSeq = statusSeq,
  sentUptimeMs = 100,
  sampledAtUptimeMs = 90,
  evidenceId = `synthetic-evidence-${statusSeq}`,
  sessionState = "active",
  motionState = "stopped_settled",
} = {}) {
  return makeMessage("device_status", "esp32", bootId, envelopeSeq, sentUptimeMs, {
    device_id: deviceId,
    boot_id: bootId,
    inspection_session_id: inspectionSessionId,
    last_command_id: null,
    last_command_result: null,
    last_command_error: null,
    session_state: sessionState,
    motion_state: motionState,
    status_seq: statusSeq,
    stationary_evidence_id: motionState === "stopped_settled" ? evidenceId : null,
    stationary_sampled_at_uptime_ms: motionState === "stopped_settled" ? sampledAtUptimeMs : null,
    vision_device_id: null,
    vision_boot_id: null,
    motion_permission: false,
    outputs_enabled: false,
  });
}

/**
 * Development-only v3 adapter. Status/evidence and any generated receipt are
 * synthetic. It has no radio, serial, Bluetooth, Wi-Fi, discovery, or auth path.
 */
export function createDevelopmentV3Adapter({
  monotonicNowMs = () => globalThis.performance?.now?.() ?? 0,
  initialStatus = makeSyntheticStationaryStatus(),
  receiptProvider = async () => null,
  deliveryAvailable = true,
} = {}) {
  let currentStatus = validateMessage(clone(initialStatus));
  let statusReceivedAt = monotonicNowMs();
  let canDeliver = deliveryAvailable;
  let receipt = receiptProvider;
  let receiptSeq = 1000;
  const subscribers = new Set();
  const sentResults = [];

  const adapter = {
    developmentOnly: true,
    evidenceSource: "synthetic",
    get sentResults() { return sentResults.map((message) => clone(message)); },
    monotonicNowMs,
    setStatus(message) {
      currentStatus = validateMessage(clone(message));
      statusReceivedAt = monotonicNowMs();
      for (const callback of subscribers) callback(clone(currentStatus), statusReceivedAt);
    },
    emitLifecycle(message) {
      const checked = validateMessage(clone(message));
      for (const callback of subscribers) callback(checked, monotonicNowMs());
    },
    setDeliveryAvailable(value) { canDeliver = value === true; },
    setReceiptProvider(value) {
      if (typeof value !== "function") throw new TypeError("Receipt provider must be a function.");
      receipt = value;
    },
    makeReceiptFor(resultMessage, { status = "accepted", errorCode = "capture_not_authorized", ageMs = 0 } = {}) {
      const payload = {
        origin: clone(resultMessage.payload.origin),
        phone_result_session: resultMessage.session,
        phone_result_seq: resultMessage.seq,
        status,
        ...(status === "rejected" ? { error_code: errorCode } : {}),
      };
      const message = makeMessage("capture_receipt", "esp32", resultMessage.payload.origin.boot_id, receiptSeq++, Math.max(0, Math.floor(monotonicNowMs())), payload);
      return { message, receivedMonotonicMs: monotonicNowMs() - ageMs, evidenceSource: "synthetic" };
    },
    async getFreshStatus({ signal } = {}) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      return { message: clone(currentStatus), receivedMonotonicMs: statusReceivedAt, evidenceSource: "synthetic", stationaryEvidenceSynthetic: true };
    },
    async sendCaptureResult(message) {
      validateMessage(message);
      if (message.type !== "capture_result") throw new TypeError("A v3 capture_result is required.");
      if (!canDeliver) throw new Error("Development adapter delivery is disabled.");
      sentResults.push(clone(message));
      return { delivered: true, evidenceSource: "synthetic" };
    },
    async waitForReceipt({ resultMessage, signal, timeoutMs }) {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      return receipt({ resultMessage: clone(resultMessage), signal, timeoutMs, adapter });
    },
    subscribeLifecycle(callback) {
      if (typeof callback !== "function") throw new TypeError("Lifecycle listener must be a function.");
      subscribers.add(callback);
      return () => subscribers.delete(callback);
    },
  };
  return Object.freeze(adapter);
}
