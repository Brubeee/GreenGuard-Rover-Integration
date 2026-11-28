import test from "node:test";
import assert from "node:assert/strict";
import { makeInspection } from "../core.mjs";
import { StationaryCaptureCoordinatorV3, makeDevelopmentCaptureOffer, stationaryCaptureKey } from "../capture-workflow-v3.mjs";
import { makeMessage } from "../protocol-v3.mjs";
import { encodeLine as encodeV2Line, makeMessage as makeV2Message } from "../protocol.mjs";
import { createDevelopmentV3Adapter, makeSyntheticStationaryStatus } from "../service-adapter-v3.mjs";
import { createAdvisoryLoopbackV3Service } from "../advisory-loopback-v3.mjs";

const origin = Object.freeze({ device_id: "rover-1", boot_id: "boot-1", inspection_session_id: "inspection-1", request_id: "request-1" });
const jpg = () => new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" });
const copy = (value) => structuredClone(value);

class MemoryStationaryStore {
  constructor() {
    this.fields = new Map([["field-a", { id: "field-a", name: "North row", crop: "maize", createdAt: "2026-10-15T00:00:00.000Z" }], ["field-b", { id: "field-b", name: "South row", crop: "wheat", createdAt: "2026-10-15T00:00:00.000Z" }]]);
    this.captures = new Map();
    this.records = new Map([["manual-1", { id: "manual-1", fieldId: "field-a", note: "manual notebook record" }]]);
    this.sequences = new Map();
    this.failCommit = false;
  }
  async beginStationaryCapture({ offerMessage, fieldId, ownerId }) {
    const key = stationaryCaptureKey(offerMessage.payload.origin);
    if (this.captures.has(key)) return { capture: copy(this.captures.get(key)), created: false };
    if (!this.fields.has(fieldId)) throw new Error("missing field");
    const capture = { captureKey: key, origin: copy(offerMessage.payload.origin), fieldId, ownerId, offerMessage: copy(offerMessage), state: "pending", resultMessage: null, transportState: "pending", receiptState: "pending", photoId: null, errorCode: null };
    this.captures.set(key, capture);
    return { capture: copy(capture), created: true };
  }
  async getStationaryCapture(key) { return copy(this.captures.get(key) ?? null); }
  async #terminal({ captureKey, photoBlob = null, verifiedStatus = null, evidenceSource = "adapter", stationaryEvidenceSynthetic = false, receivedMonotonicMs = null, nowMonotonicMs = null, maxStatusAgeMs = 0, rowEvidence = null, phoneSessionId, sentUptimeMs, errorCode = null, signal = null }) {
    if (signal?.aborted) throw new Error("aborted");
    if (this.failCommit && photoBlob) throw new Error("injected IndexedDB failure");
    const capture = this.captures.get(captureKey);
    if (!capture) throw new Error("missing capture");
    if (capture.state !== "pending") return copy(capture);
    if (!this.fields.has(capture.fieldId)) throw new Error("missing field");
    let record = null;
    let evidence = null;
    if (photoBlob) {
      if (photoBlob.type !== "image/jpeg" || !verifiedStatus || nowMonotonicMs - receivedMonotonicMs > maxStatusAgeMs) throw new Error("invalid capture proof");
      const field = this.fields.get(capture.fieldId);
      record = makeInspection({ field, photoBlob, now: "2026-10-15T00:00:00.000Z", id: `photo-${this.records.size}` });
      evidence = { statusSeq: verifiedStatus.payload.status_seq, evidenceId: verifiedStatus.payload.stationary_evidence_id, sampledAtUptimeMs: verifiedStatus.payload.stationary_sampled_at_uptime_ms, statusMessage: copy(verifiedStatus), evidenceSource, synthetic: stationaryEvidenceSynthetic, receivedMonotonicMs, verifiedAtMonotonicMs: nowMonotonicMs };
      record.captureOrigin = copy(capture.origin);
      record.captureStationaryEvidence = copy(evidence);
      if (rowEvidence) record.captureRowEvidence = copy(rowEvidence);
      record.imageQuality = { state: "unassessed" };
    }
    const nextSeq = this.sequences.get(phoneSessionId) ?? 0;
    const resultPayload = record
      ? { origin: copy(capture.origin), status: "captured", photo_id: record.id, stationary_status_seq: evidence.statusSeq }
      : { origin: copy(capture.origin), status: "failed", error_code: errorCode };
    const resultMessage = makeMessage("capture_result", "phone", phoneSessionId, nextSeq, sentUptimeMs, resultPayload);
    this.sequences.set(phoneSessionId, nextSeq + 1);
    if (record) this.records.set(record.id, record);
    Object.assign(capture, { state: record ? "captured" : "failed", photoId: record?.id ?? null, errorCode: record ? null : errorCode, stationaryEvidence: evidence, rowEvidence: rowEvidence ? copy(rowEvidence) : null, resultMessage, transportState: "pending", receiptState: "pending" });
    return copy(capture);
  }
  async commitStationaryCapture(input) { return this.#terminal(input); }
  async failStationaryCapture(input) { return this.#terminal(input); }
  async markStationaryResultDelivered({ captureKey, error = null }) {
    const capture = this.captures.get(captureKey);
    capture.transportState = error === null ? "delivered" : "pending";
    capture.transportError = error;
    return copy(capture);
  }
  async saveStationaryCaptureReceipt({ captureKey, receiptMessage, receivedMonotonicMs, nowMonotonicMs, maxReceiptAgeMs }) {
    const capture = this.captures.get(captureKey);
    const payload = receiptMessage.payload;
    const correlated = JSON.stringify(payload.origin) === JSON.stringify(capture.origin)
      && receiptMessage.session === capture.origin.boot_id
      && payload.phone_result_session === capture.resultMessage.session
      && payload.phone_result_seq === capture.resultMessage.seq;
    const fresh = nowMonotonicMs >= receivedMonotonicMs && nowMonotonicMs - receivedMonotonicMs <= maxReceiptAgeMs;
    if (correlated && fresh && capture.receiptState === "pending") {
      capture.receiptState = payload.status;
      capture.receiptMessage = copy(receiptMessage);
      capture.receiptError = payload.error_code ?? null;
    }
    return { capture: copy(capture), correlated, fresh, saved: correlated && fresh };
  }
  async listPendingStationaryCaptures(fieldId = null) {
    return [...this.captures.values()].filter((c) => c.receiptState === "pending" && ["captured", "failed"].includes(c.state) && (fieldId === null || c.fieldId === fieldId)).map(copy);
  }
  async listUnfinishedStationaryCaptures(ownerId = null) {
    return [...this.captures.values()].filter((c) => c.state === "pending" && (ownerId === null || c.ownerId === ownerId)).map(copy);
  }
}

function setup({
  captureOrigin = origin,
  consent = async () => true,
  camera = { async capture() { return jpg(); } },
  normalize = async (image) => image,
  status = makeSyntheticStationaryStatus({ deviceId: origin.device_id, bootId: origin.boot_id, inspectionSessionId: origin.inspection_session_id, statusSeq: 2, envelopeSeq: 2, sentUptimeMs: 1000, sampledAtUptimeMs: 900 }),
  receiptProvider = async () => null,
  getFreshStatus = null,
  getFieldId = async () => "field-a",
  timeoutMs = 100,
  maxStatusAgeMs = 1000,
} = {}) {
  let mono = 500;
  const adapter = createDevelopmentV3Adapter({ monotonicNowMs: () => mono, initialStatus: status, receiptProvider });
  const service = { ...adapter };
  if (getFreshStatus) service.getFreshStatus = getFreshStatus;
  const store = new MemoryStationaryStore();
  const offer = makeDevelopmentCaptureOffer(captureOrigin, { statusSeq: 1, sentUptimeMs: 800 });
  const coordinator = new StationaryCaptureCoordinatorV3({
    store, camera, service, consent, getFieldId, normalize,
    phoneSessionId: "phone-session-1", ownerId: "owner-1", timeoutMs, maxStatusAgeMs, maxReceiptAgeMs: 5, receiptWaitMs: 10,
  });
  return { store, adapter, service, offer, origin: captureOrigin, key: stationaryCaptureKey(captureOrigin), coordinator, setMono(value) { mono = value; } };
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

const advisoryBinding = Object.freeze({ deviceId: "loopback-rover", bootId: "loopback-boot", inspectionSessionId: "loopback-inspection", visionSession: "vision-boot-7" });
const advisoryOrigin = Object.freeze({ device_id: advisoryBinding.deviceId, boot_id: advisoryBinding.bootId, inspection_session_id: advisoryBinding.inspectionSessionId, request_id: "loopback-request-1" });

function rowHint({ session = advisoryBinding.visionSession, seq = 1, frameId = 1, source = "uno_q" } = {}) {
  return makeV2Message("row_hint", source, session, seq, 9000, { frame_id: frameId, row_found: true, confidence: 0.8, error_norm: -0.1 });
}

function setupAdvisoryFlow({
  now = 500,
  rowReceivedAt = now,
  row = rowHint(),
  maxRowAgeMs = 1000,
  autoAccept = false,
  consent = async () => true,
  camera = { async capture() { return jpg(); } },
  sendCaptureResult = null,
} = {}) {
  let mono = now;
  const base = createAdvisoryLoopbackV3Service({ monotonicNowMs: () => mono, maxRowAgeMs, maxStatusAgeMs: 1000 });
  base.connect(advisoryBinding);
  if (row !== null) base.ingestV2RowLine(encodeV2Line(row), { receivedMonotonicMs: rowReceivedAt });
  const status = makeSyntheticStationaryStatus({
    deviceId: advisoryOrigin.device_id,
    bootId: advisoryOrigin.boot_id,
    inspectionSessionId: advisoryOrigin.inspection_session_id,
    statusSeq: 2,
    envelopeSeq: 2,
    sentUptimeMs: 900,
    sampledAtUptimeMs: 850,
  });
  base.setDeviceStatus(status, { receivedMonotonicMs: mono });
  const service = {
    ...base,
    async sendCaptureResult(message, options) {
      if (sendCaptureResult) return sendCaptureResult(message, options, base);
      return base.sendCaptureResult(message, options);
    },
    async waitForReceipt(args) {
      if (autoAccept) base.acceptDeliveredResult(args.resultMessage);
      return base.waitForReceipt(args);
    },
  };
  const store = new MemoryStationaryStore();
  const offer = makeDevelopmentCaptureOffer(advisoryOrigin, { statusSeq: 1, sentUptimeMs: 700 });
  const coordinator = new StationaryCaptureCoordinatorV3({
    store, camera, service, consent, getFieldId: async () => "field-a", normalize: async (image) => image,
    phoneSessionId: "loopback-phone", ownerId: "loopback-owner", maxStatusAgeMs: 1000, maxRowAgeMs,
    maxReceiptAgeMs: 100, receiptWaitMs: 5,
  });
  return { base, service, store, offer, coordinator, setMono(value) { mono = value; }, status };
}

async function receiptFor(adapter, resultMessage, options = {}) {
  return adapter.makeReceiptFor(resultMessage, options);
}

test("v3 capture commits normalized photo, immutable origin, status evidence, and exact result before send", async () => {
  let ctx;
  ctx = setup({ receiptProvider: ({ resultMessage }) => receiptFor(ctx.adapter, resultMessage) });
  let normalized = 0;
  let inspectedBeforeSend = false;
  const originalNormalize = ctx.coordinator.normalize;
  ctx.coordinator.normalize = async (image) => { normalized++; return originalNormalize(image); };
  const originalSend = ctx.adapter.sendCaptureResult;
  const service = Object.create(Object.getPrototypeOf(ctx.adapter));
  Object.assign(service, ctx.adapter);
  service.sendCaptureResult = async (message, args) => {
    const saved = await ctx.store.getStationaryCapture(ctx.key);
    inspectedBeforeSend = saved.state === "captured" && saved.resultMessage.seq === message.seq && ctx.store.records.has(saved.photoId);
    return originalSend(message, args);
  };
  const coordinator = new StationaryCaptureCoordinatorV3({ store: ctx.store, camera: { async capture() { return jpg(); } }, service, consent: async () => true, getFieldId: async () => "field-a", normalize: async (image) => { normalized++; return image; }, phoneSessionId: "phone-session-2", ownerId: "owner-2" });
  const result = await coordinator.handleOffer(ctx.offer);
  const capture = await ctx.store.getStationaryCapture(ctx.key);
  const record = ctx.store.records.get(capture.photoId);
  assert.equal(result.state, "captured");
  assert.equal(result.deliveryState, "delivered");
  assert.equal(result.receiptState, "accepted");
  assert.equal(normalized, 1);
  assert.equal(inspectedBeforeSend, true);
  assert.deepEqual(capture.origin, ctx.origin);
  assert.equal(capture.resultMessage.type, "capture_result");
  assert.deepEqual(record.captureOrigin, ctx.origin);
  assert.equal(record.captureStationaryEvidence.statusSeq, 2);
  assert.equal(record.captureStationaryEvidence.evidenceId, "synthetic-evidence-2");
  assert.equal(record.captureStationaryEvidence.evidenceSource, "synthetic");
  assert.equal(record.captureStationaryEvidence.synthetic, true);
  assert.deepEqual(record.imageQuality, { state: "unassessed" });
  assert.ok(ctx.store.records.has("manual-1"), "manual records remain present");
  coordinator.close();
});

test("denied consent is durable and never opens the camera", async () => {
  let cameras = 0;
  const order = [];
  const ctx = setup({ consent: async () => { order.push("phone_photo_consent"); return false; }, camera: { async capture() { cameras++; return jpg(); } } });
  const begin = ctx.store.beginStationaryCapture.bind(ctx.store);
  ctx.store.beginStationaryCapture = async (input) => { order.push("storage_begin"); return begin(input); };
  order.push("offer_received");
  const result = await ctx.coordinator.handleOffer(ctx.offer);
  const capture = await ctx.store.getStationaryCapture(ctx.key);
  assert.equal(result.state, "failed");
  assert.equal(capture.resultMessage.payload.error_code, "denied");
  assert.equal(cameras, 0);
  assert.deepEqual(order, ["offer_received", "phone_photo_consent", "storage_begin"]);
});

test("only an explicit boolean consent approval authorizes the photo chooser", async (t) => {
  for (const value of [undefined, 1, "allow", { allowed: true }]) await t.test(String(value), async () => {
    let cameras = 0;
    const ctx = setup({ consent: async () => value, camera: { async capture() { cameras++; return jpg(); } } });
    const result = await ctx.coordinator.handleOffer(ctx.offer);
    assert.equal(result.state, "failed");
    assert.equal(result.capture.resultMessage.payload.error_code, "denied");
    assert.equal(cameras, 0, "non-boolean consent must not reach the photo chooser");
    assert.equal(ctx.store.records.size, 1, "declining must not create an observation or photo");
  });
});

test("post-offer phone consent and a fresh settled status precede storage and camera access", async () => {
  const order = [];
  const ctx = setup({
    consent: async () => { order.push("phone_photo_consent"); return true; },
    camera: { async capture() { order.push("camera"); return jpg(); } },
  });
  const getStatus = ctx.service.getFreshStatus.bind(ctx.service);
  ctx.service.getFreshStatus = async (input) => { order.push("fresh_status"); return getStatus(input); };
  const begin = ctx.store.beginStationaryCapture.bind(ctx.store);
  ctx.store.beginStationaryCapture = async (input) => { order.push("storage_begin"); return begin(input); };
  const commit = ctx.store.commitStationaryCapture.bind(ctx.store);
  ctx.store.commitStationaryCapture = async (input) => { order.push("storage_commit"); return commit(input); };
  order.push("offer_received");
  const result = await ctx.coordinator.handleOffer(ctx.offer);
  assert.equal(result.state, "captured");
  assert.deepEqual(order, ["offer_received", "phone_photo_consent", "fresh_status", "storage_begin", "camera", "storage_commit"]);
  ctx.coordinator.close();
});

test("missing, stale, not-newer, and wrong-origin status fail closed", async (t) => {
  const cases = [
    ["missing", { getStatus: () => null }],
    ["stale", { stale: true }],
    ["not newer", { status: makeSyntheticStationaryStatus({ deviceId: origin.device_id, bootId: origin.boot_id, inspectionSessionId: origin.inspection_session_id, statusSeq: 1, envelopeSeq: 1 }) }],
    ["wrong device", { status: makeSyntheticStationaryStatus({ deviceId: "other-rover", bootId: origin.boot_id, inspectionSessionId: origin.inspection_session_id, statusSeq: 2 }) }],
    ["wrong boot", { status: makeSyntheticStationaryStatus({ deviceId: origin.device_id, bootId: "other-boot", inspectionSessionId: origin.inspection_session_id, statusSeq: 2 }) }],
    ["wrong inspection", { status: makeSyntheticStationaryStatus({ deviceId: origin.device_id, bootId: origin.boot_id, inspectionSessionId: "other-inspection", statusSeq: 2 }) }],
    ["not settled", { status: makeSyntheticStationaryStatus({ deviceId: origin.device_id, bootId: origin.boot_id, inspectionSessionId: origin.inspection_session_id, statusSeq: 2, motionState: "stopping" }) }],
  ];
  for (const [name, options] of cases) await t.test(name, async () => {
    let cameras = 0;
    const ctx = setup({ camera: { async capture() { cameras++; return jpg(); } }, ...(options.status ? { status: options.status } : {}), ...(options.getStatus ? { getFreshStatus: options.getStatus } : {}) });
    if (options.stale) {
      ctx.setMono(0);
      ctx.adapter.setStatus(makeSyntheticStationaryStatus({ deviceId: origin.device_id, bootId: origin.boot_id, inspectionSessionId: origin.inspection_session_id, statusSeq: 2 }));
      ctx.setMono(2000);
    }
    const result = await ctx.coordinator.handleOffer(ctx.offer);
    assert.equal(result.state, "failed");
    assert.equal(cameras, 0);
  });
});

test("settled status that expires while the farmer chooses a photo cannot commit that photo", async () => {
  let ctx;
  let cameras = 0;
  ctx = setup({ camera: { async capture() { cameras++; ctx.setMono(1501); return jpg(); } } });
  const result = await ctx.coordinator.handleOffer(ctx.offer);
  assert.equal(result.state, "failed");
  assert.equal(result.capture.resultMessage.payload.error_code, "status_stale");
  assert.equal(cameras, 1, "photo chooser follows explicit consent and the initial fresh status check");
  assert.equal(ctx.store.records.size, 1, "a stale status at commit time must not save the selected photo");
  assert.equal(result.capture.resultMessage.payload.status, "failed");
});

test("a pause status received through the lifecycle subscription aborts consent", async () => {
  const pendingConsent = deferred();
  const consentStarted = deferred();
  let cameras = 0;
  const ctx = setup({ consent: () => { consentStarted.resolve(); return pendingConsent.promise; }, camera: { async capture() { cameras++; return jpg(); } } });
  const running = ctx.coordinator.handleOffer(ctx.offer);
  await consentStarted.promise;
  ctx.adapter.setStatus(makeSyntheticStationaryStatus({ deviceId: origin.device_id, bootId: origin.boot_id, inspectionSessionId: origin.inspection_session_id, statusSeq: 3, sessionState: "paused", motionState: "unverified" }));
  pendingConsent.resolve(true);
  const result = await running;
  assert.equal(result.state, "failed");
  assert.equal(cameras, 0);
});

test("explicit cancel during consent persists a failed result and opens no camera", async () => {
  const pendingConsent = deferred();
  const consentStarted = deferred();
  let cameras = 0;
  const ctx = setup({ consent: () => { consentStarted.resolve(); return pendingConsent.promise; }, camera: { async capture() { cameras++; return jpg(); } } });
  const running = ctx.coordinator.handleOffer(ctx.offer);
  await consentStarted.promise;
  const cancelled = await ctx.coordinator.cancel(ctx.origin);
  pendingConsent.resolve(true);
  const result = await running;
  assert.equal(cancelled.state, "failed");
  assert.equal(result.state, "failed");
  assert.equal(cameras, 0);
});

test("lifecycle revocations during camera invalidate work and late callbacks cannot commit", async (t) => {
  const transitions = [
    ["pause", { sessionState: "paused", motionState: "unverified" }],
    ["stop", { sessionState: "stopped", motionState: "stopped_settled" }],
    ["reboot", { bootId: "rebooted-boot" }],
    ["inspection session change", { inspectionSessionId: "next-inspection" }],
    ["motion revocation", { motionState: "stopping" }],
  ];
  for (const [name, change] of transitions) await t.test(name, async () => {
    const cameraWait = deferred();
    const cameraStarted = deferred();
    const ctx = setup({ camera: { capture() { cameraStarted.resolve(); return cameraWait.promise; } } });
    const running = ctx.coordinator.handleOffer(ctx.offer);
    await cameraStarted.promise;
    ctx.adapter.setStatus(makeSyntheticStationaryStatus({
      deviceId: origin.device_id,
      bootId: change.bootId ?? origin.boot_id,
      inspectionSessionId: change.inspectionSessionId ?? origin.inspection_session_id,
      statusSeq: 3,
      sessionState: change.sessionState ?? "active",
      motionState: change.motionState ?? "stopped_settled",
    }));
    const result = await running;
    cameraWait.resolve(jpg());
    assert.equal(result.state, "failed");
    assert.equal([...ctx.store.records.keys()].filter((id) => id !== "manual-1").length, 0);
  });
});

test("timeout during consent and image/store failures never return capture success", async (t) => {
  await t.test("timeout", async () => {
    const pendingConsent = deferred();
    const ctx = setup({ consent: () => pendingConsent.promise, timeoutMs: 5 });
    const result = await ctx.coordinator.handleOffer(ctx.offer);
    assert.equal(result.state, "failed");
    assert.equal(result.capture.resultMessage.payload.error_code, "timeout");
  });
  await t.test("normalization", async () => {
    const ctx = setup({ normalize: async () => { throw new Error("bad image"); } });
    const result = await ctx.coordinator.handleOffer(ctx.offer);
    assert.equal(result.state, "failed");
    assert.notEqual(result.capture.resultMessage.payload.status, "captured");
  });
  await t.test("IndexedDB commit", async () => {
    const ctx = setup();
    ctx.store.failCommit = true;
    const result = await ctx.coordinator.handleOffer(ctx.offer);
    assert.equal(result.state, "failed");
    assert.equal(ctx.store.records.has("photo-1"), false);
  });
});

test("concurrent duplicate offers share one camera operation; request id is scoped by session", async () => {
  const consentWait = deferred();
  const consentStarted = deferred();
  let cameras = 0;
  let fields = 0;
  const ctx = setup({ consent: () => { consentStarted.resolve(); return consentWait.promise; }, camera: { async capture() { cameras++; return jpg(); } }, getFieldId: async () => { fields++; return "field-a"; } });
  const first = ctx.coordinator.handleOffer(ctx.offer);
  await consentStarted.promise;
  const second = ctx.coordinator.handleOffer(ctx.offer);
  consentWait.resolve(true);
  const [a, b] = await Promise.all([first, second]);
  assert.equal(cameras, 1);
  assert.equal(fields, 1);
  assert.equal(a.state, "captured");
  assert.equal(b.duplicate, true);
  const otherOrigin = { ...origin, boot_id: "boot-2", inspection_session_id: "inspection-2" };
  const otherOffer = makeDevelopmentCaptureOffer(otherOrigin, { statusSeq: 1 });
  ctx.adapter.setStatus(makeSyntheticStationaryStatus({ deviceId: otherOrigin.device_id, bootId: otherOrigin.boot_id, inspectionSessionId: otherOrigin.inspection_session_id, statusSeq: 2 }));
  const other = await ctx.coordinator.handleOffer(otherOffer);
  assert.equal(other.state, "captured");
  assert.equal(ctx.store.captures.size, 2);
});

test("field choice is bound at request start and terminal recovery never recaptures", async () => {
  let chosenField = "field-a";
  let cameras = 0;
  const consentWait = deferred();
  const consentStarted = deferred();
  const cameraStarted = deferred();
  const photoWait = deferred();
  const ctx = setup({ getFieldId: async () => chosenField, consent: () => { consentStarted.resolve(); return consentWait.promise; }, camera: { capture() { cameras++; cameraStarted.resolve(); return photoWait.promise; } } });
  const pending = ctx.coordinator.handleOffer(ctx.offer);
  await consentStarted.promise;
  consentWait.resolve(true);
  await cameraStarted.promise;
  chosenField = "field-b";
  photoWait.resolve(jpg());
  const result = await pending;
  assert.equal(result.capture.fieldId, "field-a");
  const savedPhoto = ctx.store.records.get(result.capture.photoId);
  assert.equal(savedPhoto.fieldId, "field-a", "a late camera result stays with the offer-time field");
  assert.equal(savedPhoto.id, result.capture.resultMessage.payload.photo_id, "the result message names the exact saved photo");
  assert.deepEqual(savedPhoto.captureOrigin, ctx.offer.payload.origin, "the saved photo retains the immutable offer origin");

  const interruptedOrigin = { ...origin, request_id: "request-reload" };
  const interruptedOffer = makeDevelopmentCaptureOffer(interruptedOrigin, { statusSeq: 1 });
  await ctx.store.beginStationaryCapture({ offerMessage: interruptedOffer, fieldId: "field-b", ownerId: "old-page" });
  const recovered = await ctx.coordinator.recoverInterruptedCaptures();
  const interrupted = recovered.find((item) => item.capture.origin.request_id === "request-reload");
  assert.equal(interrupted.state, "failed");
  assert.equal(interrupted.capture.resultMessage.payload.error_code, "interrupted");
  assert.equal(cameras, 1, "recovery does not reopen the camera");
  assert.ok(ctx.store.records.has("manual-1"), "manual record remains retained");
});

test("delivery retry reuses the persisted terminal result and separates delivery from receipt acceptance", async () => {
  const ctx = setup();
  const attempts = [];
  const service = Object.create(Object.getPrototypeOf(ctx.adapter));
  Object.assign(service, ctx.adapter);
  service.sendCaptureResult = async (message) => {
    attempts.push(copy(message));
    if (attempts.length === 1) throw new Error("delivery lost");
    return { delivered: true };
  };
  const coordinator = new StationaryCaptureCoordinatorV3({ store: ctx.store, camera: { async capture() { return jpg(); } }, service, consent: async () => true, getFieldId: async () => "field-a", normalize: async (image) => image, phoneSessionId: "phone-retry", ownerId: "owner-retry", maxReceiptAgeMs: 5, receiptWaitMs: 5 });
  const first = await coordinator.handleOffer(ctx.offer);
  assert.equal(first.state, "captured");
  assert.equal(first.deliveryState, "pending");
  assert.equal(first.receiptState, "pending");
  const saved = copy(first.capture.resultMessage);
  const retried = await coordinator.retryPendingResults();
  assert.deepEqual(attempts[1], saved);
  assert.equal(retried[0].deliveryState, "delivered");
  assert.equal(retried[0].receiptState, "pending", "transport delivery alone is not rover acceptance");
});

test("terminal duplicate retries the same saved result without needing a current field or recapturing", async () => {
  const ctx = setup();
  const sent = [];
  let cameras = 0;
  const service = Object.create(Object.getPrototypeOf(ctx.adapter));
  Object.assign(service, ctx.adapter);
  service.sendCaptureResult = async (message) => { sent.push(copy(message)); throw new Error("temporarily unavailable"); };
  const coordinator = new StationaryCaptureCoordinatorV3({
    store: ctx.store, camera: { async capture() { cameras++; return jpg(); } }, service,
    consent: async () => true, getFieldId: async () => "field-a", normalize: async (image) => image,
    phoneSessionId: "phone-duplicate", ownerId: "owner-duplicate", receiptWaitMs: 5,
  });
  const first = await coordinator.handleOffer(ctx.offer);
  const persisted = copy(first.capture.resultMessage);
  const duplicateCoordinator = new StationaryCaptureCoordinatorV3({
    store: ctx.store, camera: { async capture() { cameras++; return jpg(); } }, service,
    consent: async () => false, getFieldId: async () => null, normalize: async (image) => image,
    phoneSessionId: "phone-duplicate", ownerId: "new-owner", receiptWaitMs: 5,
  });
  const duplicate = await duplicateCoordinator.handleOffer(ctx.offer);
  assert.equal(duplicate.duplicate, true);
  assert.equal(cameras, 1);
  assert.deepEqual(sent[0], persisted);
  assert.deepEqual(sent[1], persisted);
  duplicateCoordinator.close();
  coordinator.close();
});

test("wrong or stale receipts leave acceptance pending; correlated rejection is recorded", async (t) => {
  await t.test("wrong origin", async () => {
    let ctx;
    ctx = setup({ receiptProvider: async ({ resultMessage }) => {
      const wrong = ctx.adapter.makeReceiptFor(resultMessage);
      wrong.message.payload.origin.request_id = "wrong-request";
      return wrong;
    } });
    const result = await ctx.coordinator.handleOffer(ctx.offer);
    assert.equal(result.receiptState, "pending");
    assert.equal(result.capture.state, "captured");
  });
  await t.test("stale receipt", async () => {
    let ctx;
    ctx = setup({ receiptProvider: ({ resultMessage }) => ctx.adapter.makeReceiptFor(resultMessage, { ageMs: 100 }) });
    const result = await ctx.coordinator.handleOffer(ctx.offer);
    assert.equal(result.receiptState, "pending");
  });
  await t.test("rejected receipt", async () => {
    let ctx;
    ctx = setup({ receiptProvider: ({ resultMessage }) => ctx.adapter.makeReceiptFor(resultMessage, { status: "rejected", errorCode: "capture_not_authorized" }) });
    const result = await ctx.coordinator.handleOffer(ctx.offer);
    assert.equal(result.receiptState, "rejected");
    assert.equal(result.capture.receiptError, "capture_not_authorized");
    assert.equal(result.capture.state, "captured", "local observation survives device rejection");
  });
});

test("v3 origin deduplication uses every immutable tuple field", () => {
  assert.notEqual(stationaryCaptureKey(origin), stationaryCaptureKey({ ...origin, boot_id: "boot-2" }));
  assert.notEqual(stationaryCaptureKey(origin), stationaryCaptureKey({ ...origin, inspection_session_id: "inspection-2" }));
});

test("synthetic loopback row evidence gates a separately constructed v3 offer through consent, save, result, and receipt", async () => {
  const ctx = setupAdvisoryFlow({ autoAccept: true });
  const result = await ctx.coordinator.handleOffer(ctx.offer);
  const capture = await ctx.store.getStationaryCapture(stationaryCaptureKey(advisoryOrigin));
  const record = ctx.store.records.get(capture.photoId);
  assert.equal(result.state, "captured");
  assert.equal(result.deliveryState, "delivered");
  assert.equal(result.receiptState, "accepted");
  assert.equal(ctx.base.developmentOnly, true);
  assert.equal(ctx.base.currentBinding.visionSession, advisoryBinding.visionSession);
  assert.equal(capture.rowEvidence.message.type, "row_hint");
  assert.equal(capture.rowEvidence.message.session, advisoryBinding.visionSession);
  assert.equal(capture.rowEvidence.evidenceSource, "synthetic");
  assert.deepEqual(record.captureRowEvidence, capture.rowEvidence);
  assert.equal(record.captureStationaryEvidence.synthetic, true);
  ctx.coordinator.close();
});

test("synthetic loopback rejects malformed, wrong-session, wrong-source, and stale row input before photo capture", async (t) => {
  const cases = [
    ["malformed line", ({ base }) => assert.throws(() => base.ingestV2RowLine("{bad json}\\n"))],
    ["wrong vision session", ({ base }) => assert.throws(() => base.ingestV2RowLine(encodeV2Line(rowHint({ session: "other-vision" }))))],
    ["wrong source and message type", ({ base }) => assert.throws(() => base.ingestV2RowLine(encodeV2Line(makeV2Message("heartbeat", "phone", advisoryBinding.visionSession, 1, 9000, {}))))],
  ];
  for (const [name, invalidate] of cases) await t.test(name, async () => {
    let cameras = 0;
    const ctx = setupAdvisoryFlow({ camera: { async capture() { cameras++; return jpg(); } } });
    invalidate(ctx);
    const result = await ctx.coordinator.handleOffer(ctx.offer);
    assert.equal(result.state, "failed");
    assert.equal(cameras, 0);
    assert.equal(ctx.store.records.size, 1);
    ctx.coordinator.close();
  });
  await t.test("receiver-monotonic stale row", async () => {
    let cameras = 0;
    const ctx = setupAdvisoryFlow({ rowReceivedAt: 10, now: 1011, maxRowAgeMs: 1000, camera: { async capture() { cameras++; return jpg(); } } });
    // The status was received at the current time; only the earlier row is stale.
    const result = await ctx.coordinator.handleOffer(ctx.offer);
    assert.equal(result.state, "failed");
    assert.equal(cameras, 0);
    ctx.coordinator.close();
  });
  await t.test("same-session reconnect rejects replayed row sequence", async () => {
    const ctx = setupAdvisoryFlow();
    ctx.base.disconnect("link_lost");
    ctx.base.connect(advisoryBinding);
    assert.throws(() => ctx.base.ingestV2RowLine(encodeV2Line(rowHint())));
    await assert.rejects(ctx.base.getFreshRow({ origin: advisoryOrigin }), /No bound v2 row advisory/);
    ctx.coordinator.close();
  });
});

test("synthetic loopback link loss and boot/session change abort an active photo operation", async (t) => {
  for (const [name, transition] of [
    ["link loss", (base) => base.disconnect("link_lost")],
    ["session change", (base) => base.connect({ ...advisoryBinding, bootId: "next-boot" })],
  ]) await t.test(name, async () => {
    const cameraStarted = deferred();
    let cameras = 0;
    const ctx = setupAdvisoryFlow({ camera: { capture() { cameras++; cameraStarted.resolve(); return new Promise(() => {}); } } });
    const running = ctx.coordinator.handleOffer(ctx.offer);
    await cameraStarted.promise;
    transition(ctx.base);
    const result = await running;
    assert.equal(result.state, "failed");
    assert.equal(result.capture.resultMessage.payload.error_code, name === "link loss" ? "link_lost" : "session_changed");
    assert.equal(cameras, 1);
    assert.equal(ctx.store.records.size, 1, "late camera completion cannot commit a photo");
    ctx.coordinator.close();
  });
});

test("synthetic consent denial never opens the camera", async () => {
  let cameras = 0;
  const ctx = setupAdvisoryFlow({ consent: async () => false, camera: { async capture() { cameras++; return jpg(); } } });
  const result = await ctx.coordinator.handleOffer(ctx.offer);
  assert.equal(result.state, "failed");
  assert.equal(result.capture.resultMessage.payload.error_code, "denied");
  assert.equal(cameras, 0);
  ctx.coordinator.close();
});

test("loopback delivery does not imply acceptance and result replay requires identical bytes", async () => {
  const ctx = setupAdvisoryFlow();
  const result = await ctx.coordinator.handleOffer(ctx.offer);
  assert.equal(result.deliveryState, "delivered");
  assert.equal(result.receiptState, "pending");
  const saved = copy(result.capture.resultMessage);
  const duplicate = await ctx.base.sendCaptureResult(saved);
  assert.equal(duplicate.delivered, true);
  assert.equal(duplicate.duplicate, true);
  const changed = copy(saved);
  changed.sent_uptime_ms += 1;
  await assert.rejects(ctx.base.sendCaptureResult(changed), /different content/);
  const newPhoneSequence = copy(saved);
  newPhoneSequence.session = "another-phone-session";
  newPhoneSequence.seq += 1;
  await assert.rejects(ctx.base.sendCaptureResult(newPhoneSequence), /different content/);
  assert.equal(await ctx.base.waitForReceipt({ origin: advisoryOrigin, resultMessage: saved }), null);
  const accepted = ctx.base.acceptDeliveredResult(saved);
  assert.equal(accepted.message.type, "capture_receipt");
  const receipt = await ctx.base.waitForReceipt({ origin: advisoryOrigin, resultMessage: saved });
  assert.equal(receipt.message.payload.status, "accepted");
  ctx.coordinator.close();
});

test("loopback interrupted result delivery retries the saved bytes without recapturing", async () => {
  const attempts = [];
  let deliveryAvailable = false;
  let cameras = 0;
  const ctx = setupAdvisoryFlow({
    camera: { async capture() { cameras++; return jpg(); } },
    sendCaptureResult: async (message, options, base) => {
      attempts.push(copy(message));
      if (!deliveryAvailable) throw new Error("loopback delivery interrupted");
      const delivery = await base.sendCaptureResult(message, options);
      base.acceptDeliveredResult(message);
      return delivery;
    },
  });
  const first = await ctx.coordinator.handleOffer(ctx.offer);
  const savedBytes = copy(first.capture.resultMessage);
  assert.equal(first.deliveryState, "pending");
  assert.equal(first.receiptState, "pending");
  deliveryAvailable = true;
  const retry = await ctx.coordinator.retryPendingResults("field-a");
  assert.deepEqual(attempts[1], savedBytes);
  assert.equal(retry[0].deliveryState, "delivered");
  assert.equal(retry[0].receiptState, "accepted");
  assert.equal(cameras, 1);
  ctx.coordinator.close();
});
