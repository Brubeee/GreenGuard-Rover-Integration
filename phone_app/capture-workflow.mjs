import { makeMessage, validateMessage } from "./protocol.mjs";

class CaptureFailure extends Error {
  constructor(code, message) { super(message); this.name = "CaptureFailure"; this.code = code; }
}

const opaqueId = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);

export function captureKeyFor({ deviceId, deviceSessionId, requestId }) {
  if (![deviceId, deviceSessionId, requestId].every(opaqueId)) throw new TypeError("Capture origin identity is invalid.");
  return JSON.stringify([deviceId, deviceSessionId, requestId]);
}

function abortError() {
  return new CaptureFailure("cancelled", "Capture was cancelled.");
}

function waitForAbort(signal) {
  return new Promise((_, reject) => {
    if (signal.aborted) { reject(abortError()); return; }
    signal.addEventListener("abort", () => reject(abortError()), { once: true });
  });
}

function awaitAbortable(value, signal) {
  return Promise.race([Promise.resolve(value), waitForAbort(signal)]);
}

function resultFor(capture) {
  if (capture.state === "captured") {
    return { request_id: capture.requestId, status: "captured", photo_id: capture.photoId };
  }
  if (capture.state === "failed") {
    return { request_id: capture.requestId, status: "failed", error_code: capture.errorCode ?? "capture_failed" };
  }
  return null;
}

/** Coordinates consent, local persistence, and an injected service acknowledgement link. */
export class CaptureCoordinator {
  constructor({
    store,
    camera,
    link,
    consent = async () => false,
    getFieldId = async () => null,
    timeoutMs = 15000,
    session = "phone-capture",
    clockMs = () => Math.trunc(globalThis.performance?.now?.() ?? Date.now()),
  }) {
    if (!store?.beginCapture || !store?.commitCapture || !store?.failCapture || !store?.saveCaptureAcknowledgement) {
      throw new TypeError("Capture store adapter is required.");
    }
    if (typeof camera?.capture !== "function") throw new TypeError("Camera adapter is required.");
    if (typeof link?.send !== "function") throw new TypeError("Acknowledgement service adapter is required.");
    if (typeof consent !== "function" || typeof getFieldId !== "function") throw new TypeError("Consent and field selection adapters are required.");
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new RangeError("Capture timeout must be a positive integer.");
    this.store = store;
    this.camera = camera;
    this.link = link;
    this.consent = consent;
    this.getFieldId = getFieldId;
    this.timeoutMs = timeoutMs;
    this.session = session;
    this.clockMs = clockMs;
    this.sequence = 0;
    this.active = new Map();
    this.deliveries = new Map();
  }

  async handleRequest(input, { deviceId, inspectionSessionId } = {}) {
    const message = validateMessage(input);
    if (message.type !== "capture_request") throw new TypeError("A v2 capture_request is required.");
    const requestId = message.payload.request_id;
    const origin = { deviceId, deviceSessionId: message.session, requestId, inspectionSessionId };
    const captureKey = captureKeyFor(origin);
    if (!opaqueId(inspectionSessionId)) throw new TypeError("Inspection session identity is required.");
    const fieldId = await this.getFieldId(message, origin);
    const started = await this.store.beginCapture({ ...origin, captureKey, fieldId: fieldId ?? null });
    if (!started.created) {
      const existing = started.capture;
      if (existing.state === "pending") return { state: "pending", duplicate: true, capture: existing, acknowledgementState: null };
      const delivery = await this.#deliver(existing);
      return { state: existing.state, duplicate: true, ...delivery };
    }

    const operation = { ...origin, captureKey, controller: new AbortController(), terminalPromise: null };
    this.active.set(captureKey, operation);
    const timer = setTimeout(() => { void this.#finishFailure(operation, "timeout").catch(() => {}); }, this.timeoutMs);
    try {
      const approved = await awaitAbortable(this.consent({ ...origin, fieldId, message, signal: operation.controller.signal }), operation.controller.signal);
      if (approved !== true) return await this.#finishFailure(operation, "denied");
      const photoBlob = await awaitAbortable(this.camera.capture({ ...origin, fieldId, signal: operation.controller.signal }), operation.controller.signal);
      if (this.active.get(captureKey) !== operation) return await this.#finishFailure(operation, "cancelled");
      let capture;
      try { capture = await this.store.commitCapture({ captureKey, photoBlob }); }
      catch { throw new CaptureFailure("storage_failed", "Photo and observation were not committed."); }
      if (!capture || !["captured", "failed"].includes(capture.state)) throw new CaptureFailure("storage_failed", "Photo and observation were not committed.");
      return { state: capture.state, duplicate: false, ...await this.#deliver(capture) };
    } catch (error) {
      if (operation.terminalPromise) return await operation.terminalPromise;
      const code = error instanceof CaptureFailure
        ? error.code
        : opaqueId(error?.code) ? error.code : "camera_failed";
      return await this.#finishFailure(operation, code);
    } finally {
      clearTimeout(timer);
      if (this.active.get(captureKey) === operation) this.active.delete(captureKey);
    }
  }

  async cancel(origin) {
    const captureKey = captureKeyFor(origin);
    const operation = this.active.get(captureKey);
    if (operation) return this.#finishFailure(operation, "cancelled");
    const capture = await this.store.failCapture({ captureKey, errorCode: "cancelled" });
    return { state: capture.state, duplicate: capture.state !== "failed", ...await this.#deliver(capture) };
  }

  async retryPendingAcknowledgements(fieldId = null) {
    const pending = await this.store.listPendingAcknowledgements(fieldId);
    const results = [];
    for (const capture of pending) results.push({ captureKey: capture.captureKey, ...await this.#deliver(capture) });
    return results;
  }

  #messageFor(capture) {
    const payload = resultFor(capture);
    if (!payload) throw new CaptureFailure("capture_failed", "Capture has no durable terminal result.");
    if (!Number.isSafeInteger(this.sequence) || this.sequence > 0xffffffff) throw new RangeError("Phone protocol sequence is exhausted.");
    return makeMessage("capture_result", "phone", this.session, this.sequence++, Math.max(0, Math.floor(this.clockMs())), payload);
  }

  async #deliver(capture) {
    const existingDelivery = this.deliveries.get(capture.captureKey);
    if (existingDelivery) return existingDelivery;
    const delivery = this.#deliverOnce(capture);
    this.deliveries.set(capture.captureKey, delivery);
    try { return await delivery; }
    finally { if (this.deliveries.get(capture.captureKey) === delivery) this.deliveries.delete(capture.captureKey); }
  }

  async #deliverOnce(capture) {
    let message = capture.ackMessage ?? null;
    if (!message) {
      try {
        capture = await this.store.saveCaptureAcknowledgement({ captureKey: capture.captureKey, message: this.#messageFor(capture) });
        message = capture.ackMessage;
      } catch {
        // The terminal capture is already durable. A later retry can rebuild and persist this result.
        return { capture, acknowledgement: null, acknowledgementState: "pending" };
      }
    }
    try {
      await this.link.send(message);
      const acknowledged = await this.store.markCaptureAcknowledged({ captureKey: capture.captureKey });
      return { capture: acknowledged, acknowledgement: message, acknowledgementState: "sent" };
    } catch {
      try { capture = await this.store.markCaptureAcknowledgementPending({ captureKey: capture.captureKey }); }
      catch { /* The saved terminal capture remains available for another recovery attempt. */ }
      return { capture, acknowledgement: message, acknowledgementState: "pending" };
    }
  }

  #finishFailure(operation, errorCode) {
    if (operation.terminalPromise) return operation.terminalPromise;
    operation.controller.abort();
    operation.terminalPromise = (async () => {
      const capture = await this.store.failCapture({ captureKey: operation.captureKey, errorCode });
      return { state: capture.state, duplicate: capture.state !== "failed", ...await this.#deliver(capture) };
    })();
    return operation.terminalPromise;
  }
}
