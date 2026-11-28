import { opaqueId } from "./core.mjs";
import { normalizeImage } from "./photo-normalize.mjs";
import { makeMessage, validateMessage } from "./protocol-v3.mjs";
import { validateMessage as validateV2Message } from "./protocol.mjs";
import { assertV3ServiceAdapter } from "./service-adapter-v3.mjs";

const ORIGIN_FIELDS = Object.freeze(["device_id", "boot_id", "inspection_session_id", "request_id"]);
const validId = (value) => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const clone = (value) => structuredClone(value);

export function stationaryCaptureKey(origin) {
  if (!origin || typeof origin !== "object" || Array.isArray(origin)
    || Object.keys(origin).length !== ORIGIN_FIELDS.length
    || ORIGIN_FIELDS.some((key) => !validId(origin[key]))) {
    throw new TypeError("V3 capture origin must include device, boot, inspection session, and request identities.");
  }
  return JSON.stringify(ORIGIN_FIELDS.map((key) => origin[key]));
}

function sameOrigin(left, right) { return ORIGIN_FIELDS.every((key) => left?.[key] === right?.[key]); }
function asBigInt(value) { try { return typeof value === "bigint" ? value : BigInt(value); } catch { return null; } }

class StationaryCaptureFailure extends Error {
  constructor(code, message) { super(message); this.name = "StationaryCaptureFailure"; this.code = code; }
}

function awaitAbortable(value, signal, readCode) {
  if (!signal) return Promise.resolve(value);
  const pending = Promise.resolve(value);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      signal.removeEventListener("abort", onAbort);
      reject(new StationaryCaptureFailure(readCode(), "Capture was invalidated."));
    };
    if (signal.aborted) { pending.catch(() => {}); onAbort(); return; }
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (result) => { signal.removeEventListener("abort", onAbort); resolve(result); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

function validateFreshStatus(envelope, origin, offerMessage, { nowMonotonicMs, maxStatusAgeMs, receivedAfterMonotonicMs = 0 }) {
  if (!envelope || typeof envelope !== "object") throw new StationaryCaptureFailure("status_unavailable", "A fresh post-consent v3 status is required.");
  const status = validateMessage(envelope.message);
  const receivedAt = envelope.receivedMonotonicMs;
  if (status.type !== "device_status" || !Number.isFinite(receivedAt) || !Number.isFinite(nowMonotonicMs)
    || receivedAt < receivedAfterMonotonicMs || nowMonotonicMs < receivedAt || nowMonotonicMs - receivedAt > maxStatusAgeMs) {
    throw new StationaryCaptureFailure("status_stale", "V3 device status is missing or stale on the receiver-monotonic clock.");
  }
  const payload = status.payload;
  if (payload.device_id !== origin.device_id || payload.boot_id !== origin.boot_id
    || payload.inspection_session_id !== origin.inspection_session_id
    || status.session !== origin.boot_id || payload.session_state !== "active"
    || payload.motion_state !== "stopped_settled" || payload.stationary_evidence_id === null
    || payload.stationary_sampled_at_uptime_ms === null || payload.motion_permission !== false
    || payload.outputs_enabled !== false || asBigInt(payload.status_seq) <= asBigInt(offerMessage.payload.status_seq)) {
    throw new StationaryCaptureFailure("status_invalid", "V3 status does not prove a newer settled state for this capture origin.");
  }
  if (asBigInt(payload.stationary_sampled_at_uptime_ms) > asBigInt(status.sent_uptime_ms)) {
    throw new StationaryCaptureFailure("status_invalid", "Stationary evidence is newer than the device status that carries it.");
  }
  if (envelope.evidenceSource === "synthetic" && envelope.stationaryEvidenceSynthetic !== true) {
    throw new StationaryCaptureFailure("status_unverified", "Synthetic development evidence was not explicitly disclosed by its adapter.");
  }
  return { message: status, receivedMonotonicMs: receivedAt, evidenceSource: envelope.evidenceSource ?? "adapter" };
}

function validateFreshRow(envelope, origin, { nowMonotonicMs, maxRowAgeMs }) {
  if (!envelope || typeof envelope !== "object") throw new StationaryCaptureFailure("row_unavailable", "A current v2 row advisory is required by this service boundary.");
  const row = validateV2Message(envelope.message);
  const binding = envelope.binding;
  const receivedAt = envelope.receivedMonotonicMs;
  if (!binding || binding.deviceId !== origin.device_id || binding.bootId !== origin.boot_id
    || binding.inspectionSessionId !== origin.inspection_session_id || binding.visionSession !== row.session
    || row.source !== "uno_q" || row.type !== "row_hint" || row.payload.row_found !== true) {
    throw new StationaryCaptureFailure("row_unavailable", "The row advisory is unavailable or does not match the explicit v2/v3 session binding.");
  }
  if (!Number.isFinite(receivedAt) || !Number.isFinite(nowMonotonicMs)
    || nowMonotonicMs < receivedAt || nowMonotonicMs - receivedAt > maxRowAgeMs) {
    throw new StationaryCaptureFailure("row_stale", "The v2 row advisory is stale on the receiver-monotonic clock.");
  }
  return {
    message: row,
    receivedMonotonicMs: receivedAt,
    binding: clone(binding),
    evidenceSource: envelope.evidenceSource ?? "adapter",
  };
}

function isLifecycleInvalidation(status, origin) {
  try {
    const checked = validateMessage(status);
    if (checked.type !== "device_status") return false;
    const payload = checked.payload;
    return payload.device_id !== origin.device_id || payload.boot_id !== origin.boot_id
      || payload.inspection_session_id !== origin.inspection_session_id
      || payload.session_state !== "active" || payload.motion_state !== "stopped_settled"
      || payload.motion_permission !== false || payload.outputs_enabled !== false;
  } catch { return true; }
}

function advisoryLifecycleCode(event, origin) {
  if (event?.kind !== "advisory_transport_event") return null;
  const supported = new Set(["link_lost", "disconnected", "session_changed", "row_invalid", "row_unavailable", "row_stale"]);
  if (!supported.has(event.event)) return null;
  const binding = event.binding;
  if (binding && (binding.deviceId !== origin.device_id || binding.bootId !== origin.boot_id
    || binding.inspectionSessionId !== origin.inspection_session_id)) return null;
  return event.event;
}

/** Host-only coordinator. It performs no discovery, transport setup, or motor action. */
export class StationaryCaptureCoordinatorV3 {
  constructor({
    store,
    camera,
    service,
    consent = async () => false,
    getFieldId = async () => null,
    normalize = normalizeImage,
    phoneSessionId = opaqueId(),
    ownerId = opaqueId(),
    timeoutMs = 15000,
    maxStatusAgeMs = 1000,
    maxRowAgeMs = 1000,
    maxReceiptAgeMs = 5000,
    receiptWaitMs = 500,
  }) {
    if (!store?.beginStationaryCapture || !store?.commitStationaryCapture || !store?.failStationaryCapture
      || !store?.getStationaryCapture || !store?.listPendingStationaryCaptures
      || !store?.listUnfinishedStationaryCaptures || !store?.markStationaryResultDelivered
      || !store?.saveStationaryCaptureReceipt) throw new TypeError("V3 durable IndexedDB capture store is required.");
    if (typeof camera?.capture !== "function") throw new TypeError("V3 camera adapter is required.");
    if (typeof consent !== "function" || typeof getFieldId !== "function" || typeof normalize !== "function") {
      throw new TypeError("V3 consent, field binding, and image normalization adapters are required.");
    }
    if (!validId(phoneSessionId) || !validId(ownerId)) throw new TypeError("V3 phone and owner session identities are invalid.");
    for (const [value, label] of [[timeoutMs, "capture timeout"], [maxStatusAgeMs, "status freshness"], [maxRowAgeMs, "row freshness"], [maxReceiptAgeMs, "receipt freshness"], [receiptWaitMs, "receipt wait"]]) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError(`V3 ${label} must be a positive integer.`);
    }
    this.store = store;
    this.camera = camera;
    this.service = assertV3ServiceAdapter(service);
    this.consent = consent;
    this.getFieldId = getFieldId;
    this.normalize = normalize;
    this.phoneSessionId = phoneSessionId;
    this.ownerId = ownerId;
    this.timeoutMs = timeoutMs;
    this.maxStatusAgeMs = maxStatusAgeMs;
    this.maxRowAgeMs = maxRowAgeMs;
    this.maxReceiptAgeMs = maxReceiptAgeMs;
    this.receiptWaitMs = receiptWaitMs;
    this.inFlight = new Map();
    this.operations = new Map();
    this.deliveries = new Map();
    this.unsubscribeLifecycle = service.subscribeLifecycle((message) => this.#onLifecycle(message));
  }

  handleOffer(input) {
    const offer = validateMessage(input);
    if (offer.type !== "capture_offer") throw new TypeError("A validated v3 capture_offer is required.");
    const origin = clone(offer.payload.origin);
    const captureKey = stationaryCaptureKey(origin);
    const running = this.inFlight.get(captureKey);
    if (running) return running.then((result) => ({ ...result, duplicate: true }));
    const run = this.#handleNewOffer(offer, origin, captureKey);
    this.inFlight.set(captureKey, run);
    void run.finally(() => { if (this.inFlight.get(captureKey) === run) this.inFlight.delete(captureKey); }).catch(() => {});
    return run;
  }

  async cancel(origin) {
    const captureKey = stationaryCaptureKey(origin);
    const operation = this.operations.get(captureKey);
    if (operation) {
      this.#abort(operation, "cancelled");
      const active = this.inFlight.get(captureKey);
      if (active) return active;
    }
    const capture = await this.store.getStationaryCapture(captureKey);
    if (!capture || capture.state !== "pending") return capture ? this.#deliver(capture) : { state: "missing", duplicate: false };
    return this.#terminalFailure(captureKey, "cancelled", false);
  }

  invalidate(reason = "revoked", origin = null) {
    let count = 0;
    for (const operation of this.operations.values()) {
      if (origin && !sameOrigin(operation.origin, origin)) continue;
      this.#abort(operation, reason);
      count++;
    }
    return count;
  }

  async recoverInterruptedCaptures() {
    const pending = await this.store.listUnfinishedStationaryCaptures();
    const results = [];
    for (const capture of pending) {
      if (this.operations.has(capture.captureKey)) continue;
      const terminal = await this.#terminalFailure(capture.captureKey, "interrupted", false);
      results.push(terminal);
    }
    return results;
  }

  async retryPendingResults(fieldId = null) {
    const pending = await this.store.listPendingStationaryCaptures(fieldId);
    const results = [];
    for (const capture of pending) results.push(await this.#deliver(capture));
    return results;
  }

  close() {
    this.unsubscribeLifecycle?.();
    this.unsubscribeLifecycle = null;
    this.invalidate("cancelled");
  }

  async #handleNewOffer(offer, origin, captureKey) {
    // A persisted terminal result is authoritative and can be retried without
    // asking for a field again or reopening the camera.
    let prior;
    try { prior = await this.store.getStationaryCapture(captureKey); }
    catch { return { state: "failed", duplicate: false, errorCode: "storage_failed", capture: null, receiptState: "pending" }; }
    if (prior) {
      if (prior.state === "pending") {
        return { state: "pending", duplicate: true, capture: prior, deliveryState: "pending", receiptState: "pending" };
      }
      return { ...(await this.#deliver(prior)), duplicate: true };
    }
    let fieldId;
    try { fieldId = await this.getFieldId(clone(origin), clone(offer)); }
    catch { return { state: "failed", duplicate: false, errorCode: "field_unavailable", capture: null, receiptState: "pending" }; }
    if (typeof fieldId !== "string" || !fieldId) return { state: "failed", duplicate: false, errorCode: "field_unavailable", capture: null, receiptState: "pending" };
    const operation = {
      captureKey, origin, offerMessage: clone(offer), fieldId,
      controller: new AbortController(), abortCode: "cancelled", terminalPromise: null,
    };
    this.operations.set(captureKey, operation);
    const timeout = setTimeout(() => this.#abort(operation, "timeout"), this.timeoutMs);
    let captureStarted = false;
    let reserveAttempted = false;
    let reserveFailed = false;
    const reserveAfterDecision = async () => {
      reserveAttempted = true;
      let started;
      try { started = await this.store.beginStationaryCapture({ offerMessage: offer, fieldId, ownerId: this.ownerId }); }
      catch (error) { reserveFailed = true; throw error; }
      if (!started.created) {
        if (started.capture?.state === "pending") {
          return { state: "pending", duplicate: true, capture: started.capture, deliveryState: "pending", receiptState: "pending" };
        }
        return { ...(await this.#deliver(started.capture)), duplicate: true };
      }
      captureStarted = true;
      return null;
    };
    try {
      const approved = await awaitAbortable(this.consent({ origin: clone(origin), fieldId, offer: clone(offer), signal: operation.controller.signal }), operation.controller.signal, () => operation.abortCode);
      this.#assertLive(operation);
      if (approved !== true) {
        const duplicate = await reserveAfterDecision();
        if (duplicate) return duplicate;
        return await this.#terminalFailure(captureKey, "denied", false);
      }

      const consentResolvedMonotonicMs = this.service.monotonicNowMs();
      const received = await awaitAbortable(this.service.getFreshStatus({ origin: clone(origin), afterStatusSeq: offer.payload.status_seq, signal: operation.controller.signal }), operation.controller.signal, () => operation.abortCode);
      const verified = validateFreshStatus(received, origin, offer, { nowMonotonicMs: this.service.monotonicNowMs(), maxStatusAgeMs: this.maxStatusAgeMs, receivedAfterMonotonicMs: consentResolvedMonotonicMs });
      this.#assertLive(operation);
      const duplicate = await reserveAfterDecision();
      if (duplicate) return duplicate;

      let rowEvidence = await this.#getFreshRow(operation);

      const captured = await awaitAbortable(this.camera.capture({ origin: clone(origin), fieldId, signal: operation.controller.signal }), operation.controller.signal, () => operation.abortCode);
      this.#assertLive(operation);
      rowEvidence = await this.#getFreshRow(operation) ?? rowEvidence;
      const photoBlob = await awaitAbortable(this.normalize(captured), operation.controller.signal, () => operation.abortCode);
      this.#assertLive(operation);
      validateFreshStatus(received, origin, offer, { nowMonotonicMs: this.service.monotonicNowMs(), maxStatusAgeMs: this.maxStatusAgeMs, receivedAfterMonotonicMs: consentResolvedMonotonicMs });
      rowEvidence = await this.#getFreshRow(operation) ?? rowEvidence;
      if (!(photoBlob instanceof Blob) || photoBlob.type !== "image/jpeg" || photoBlob.size === 0) {
        throw new StationaryCaptureFailure("photo_normalization_failed", "Image did not normalize to a JPEG.");
      }
      const capture = await this.store.commitStationaryCapture({
        captureKey,
        photoBlob,
        verifiedStatus: verified.message,
        evidenceSource: verified.evidenceSource,
        stationaryEvidenceSynthetic: received.stationaryEvidenceSynthetic === true,
        receivedMonotonicMs: verified.receivedMonotonicMs,
        nowMonotonicMs: this.service.monotonicNowMs(),
        maxStatusAgeMs: this.maxStatusAgeMs,
        phoneSessionId: this.phoneSessionId,
        sentUptimeMs: Math.max(0, Math.floor(this.service.monotonicNowMs())),
        signal: operation.controller.signal,
        rowEvidence,
        maxRowAgeMs: this.maxRowAgeMs,
      });
      clearTimeout(timeout);
      if (this.operations.get(captureKey) === operation) this.operations.delete(captureKey);
      return await this.#deliver(capture);
    } catch (error) {
      const code = operation.abortCode && operation.controller.signal.aborted
        ? operation.abortCode
        : error instanceof StationaryCaptureFailure ? error.code
          : validId(error?.code) ? error.code : "capture_failed";
      if (reserveFailed) return { state: "failed", duplicate: false, errorCode: "storage_failed", capture: null, receiptState: "pending" };
      if (!captureStarted && !reserveAttempted) {
        try {
          const duplicate = await reserveAfterDecision();
          if (duplicate) return duplicate;
        } catch {
          return { state: "failed", duplicate: false, errorCode: "storage_failed", capture: null, receiptState: "pending" };
        }
      }
      if (!captureStarted) return { state: "failed", duplicate: false, errorCode: code, capture: null, receiptState: "pending" };
      return await this.#terminalFailure(captureKey, code, false);
    } finally {
      clearTimeout(timeout);
      if (this.operations.get(captureKey) === operation) this.operations.delete(captureKey);
    }
  }

  #assertLive(operation) {
    if (operation.controller.signal.aborted || this.operations.get(operation.captureKey) !== operation) {
      throw new StationaryCaptureFailure(operation.abortCode, "Capture authorization was invalidated.");
    }
  }

  async #getFreshRow(operation) {
    if (this.service.requiresFreshRow !== true) return null;
    if (typeof this.service.getFreshRow !== "function") {
      throw new StationaryCaptureFailure("row_unavailable", "The v2-to-v3 service boundary does not provide fresh row state.");
    }
    const envelope = await awaitAbortable(
      this.service.getFreshRow({ origin: clone(operation.origin), signal: operation.controller.signal }),
      operation.controller.signal,
      () => operation.abortCode,
    );
    const row = validateFreshRow(envelope, operation.origin, {
      nowMonotonicMs: this.service.monotonicNowMs(),
      maxRowAgeMs: this.maxRowAgeMs,
    });
    this.#assertLive(operation);
    return row;
  }

  #abort(operation, code) {
    if (operation.controller.signal.aborted) return;
    operation.abortCode = /^[A-Za-z0-9_]{1,64}$/.test(code) ? code : "revoked";
    operation.controller.abort();
  }

  #onLifecycle(message) {
    for (const operation of this.operations.values()) {
      const transportCode = advisoryLifecycleCode(message, operation.origin);
      if (transportCode) {
        this.#abort(operation, transportCode);
        continue;
      }
      if (isLifecycleInvalidation(message, operation.origin)) this.#abort(operation, "session_changed");
    }
  }

  async #terminalFailure(captureKey, errorCode, duplicate) {
    let capture;
    try {
      capture = await this.store.failStationaryCapture({
        captureKey,
        errorCode: /^[A-Za-z0-9_]{1,64}$/.test(errorCode) ? errorCode : "capture_failed",
        phoneSessionId: this.phoneSessionId,
        sentUptimeMs: Math.max(0, Math.floor(this.service.monotonicNowMs())),
      });
    } catch {
      return { state: "failed", duplicate, errorCode: "storage_failed", capture: null, deliveryState: "pending", receiptState: "pending" };
    }
    return { ...(await this.#deliver(capture)), duplicate };
  }

  async #deliver(capture, signal = null) {
    const running = this.deliveries.get(capture.captureKey);
    if (running) return running;
    const delivery = this.#deliverOnce(capture, signal);
    this.deliveries.set(capture.captureKey, delivery);
    try { return await delivery; }
    finally { if (this.deliveries.get(capture.captureKey) === delivery) this.deliveries.delete(capture.captureKey); }
  }

  async #deliverOnce(capture, signal) {
    if (!capture.resultMessage) return { state: capture.state, capture, deliveryState: "pending", receiptState: "pending", errorCode: "result_not_persisted" };
    if (capture.receiptState !== "pending") {
      return { state: capture.state, capture, deliveryState: capture.transportState, receiptState: capture.receiptState };
    }
    let current = capture;
    let deliveryState = capture.transportState;
    try {
      const delivery = await this.service.sendCaptureResult(clone(capture.resultMessage), { signal });
      if (delivery?.delivered !== true) throw new Error("Transport did not confirm delivery.");
      current = await this.store.markStationaryResultDelivered({ captureKey: capture.captureKey });
      deliveryState = "delivered";
    } catch {
      try { current = await this.store.markStationaryResultDelivered({ captureKey: capture.captureKey, error: "delivery_unavailable" }); }
      catch { /* The durable result remains retryable. */ }
      deliveryState = "pending";
      return { state: current.state, capture: current, deliveryState, receiptState: current.receiptState };
    }
    if (current.receiptState !== "pending") return { state: current.state, capture: current, deliveryState, receiptState: current.receiptState };

    let received = null;
    let receiptTimer;
    try {
      received = await Promise.race([
        Promise.resolve(this.service.waitForReceipt({ origin: clone(current.origin), resultMessage: clone(current.resultMessage), timeoutMs: this.receiptWaitMs, signal })),
        new Promise((resolve) => { receiptTimer = setTimeout(() => resolve(null), this.receiptWaitMs); }),
      ]);
    } catch { received = null; }
    finally { clearTimeout(receiptTimer); }
    if (received?.message) {
      try {
        const receipt = validateMessage(received.message);
        const nowMonotonicMs = this.service.monotonicNowMs();
        const saved = await this.store.saveStationaryCaptureReceipt({
          captureKey: current.captureKey,
          receiptMessage: receipt,
          receivedMonotonicMs: received.receivedMonotonicMs,
          nowMonotonicMs,
          maxReceiptAgeMs: this.maxReceiptAgeMs,
        });
        current = saved.capture;
      } catch { /* Wrong, stale, or malformed receipts leave acceptance pending. */ }
    }
    return { state: current.state, capture: current, deliveryState, receiptState: current.receiptState };
  }
}

export function makeDevelopmentCaptureOffer(origin, { statusSeq = 1, sentUptimeMs = 100 } = {}) {
  const checkedOrigin = clone(origin);
  stationaryCaptureKey(checkedOrigin);
  return makeMessage("capture_offer", "esp32", checkedOrigin.boot_id, 1, sentUptimeMs, {
    origin: checkedOrigin,
    status_seq: statusSeq,
    stationary_evidence_id: "synthetic-offer-evidence",
  });
}
