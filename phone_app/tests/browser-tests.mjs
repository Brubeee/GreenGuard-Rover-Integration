import { buildFieldExport } from "../core.mjs";
import { CaptureCoordinator, captureKeyFor } from "../capture-workflow.mjs";
import { StationaryCaptureCoordinatorV3, makeDevelopmentCaptureOffer, stationaryCaptureKey } from "../capture-workflow-v3.mjs";
import { deleteNotebookDatabase, openNotebook } from "../db.mjs";
import { encodeLine as encodeV2Line, makeMessage } from "../protocol.mjs";
import { createDevelopmentV3Adapter, makeSyntheticStationaryStatus } from "../service-adapter-v3.mjs";
import { createAdvisoryLoopbackV3Service } from "../advisory-loopback-v3.mjs";
import { normalizeImage } from "../photo-normalize.mjs";

const resultList = document.querySelector("#results");
const summary = document.querySelector("#summary");
const dbName = `greenguard-test-${crypto.randomUUID()}`;
let passed = 0;
let failed = 0;
let store;
let maize;
let paddy;
let first;
let second;
let inspectionSession;
let captureKey;
let persistedAcknowledgement;

function assert(condition, message) { if (!condition) throw new Error(message); }
async function check(name, run) {
  const item = document.createElement("li"); item.textContent = `${name} …`;
  resultList.append(item);
  try { await run(); item.dataset.state = "pass"; item.textContent = `PASS — ${name}`; passed++; }
  catch (error) { item.dataset.state = "fail"; item.textContent = `FAIL — ${name}: ${error?.message ?? error}`; failed++; }
  resultList.append(item);
}

async function makePngSample() {
  const canvas = document.createElement("canvas"); canvas.width = 8; canvas.height = 8;
  const context = canvas.getContext("2d"); context.fillStyle = "#2b7a3d"; context.fillRect(0, 0, 8, 8);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}

resultList.replaceChildren();
try {
  await check("manual drafts and their JPEG survive an IndexedDB reopen, then clear atomically when saved", async () => {
    const draftDbName = `${dbName}-draft-recovery`;
    let draftStore;
    try {
      draftStore = await openNotebook(draftDbName);
      const draftField = await draftStore.createField({ id: "draft-field", name: "North row", crop: "maize" });
      const jpeg = new Blob(["normalized jpeg bytes"], { type: "image/jpeg" });
      const stored = await draftStore.saveObservationDraft({
        fieldId: draftField.id, photoBlob: jpeg, note: "Check upper leaves",
        farmerReport: { plantPart: "leaf", signs: ["spots"], otherSign: "", confidence: "somewhat" },
        followUp: { action: "recheck", dueDate: "2026-10-20" },
        updatedAt: "2026-10-14T08:00:00.000Z",
      });
      assert(stored.id === "active" && stored.fieldId === draftField.id, "draft should bind to its field and use one active local slot");
      draftStore.close();
      draftStore = await openNotebook(draftDbName);
      const reopened = await draftStore.getObservationDraft();
      assert(reopened?.note === "Check upper leaves", "note should recover after reopening IndexedDB");
      assert(reopened.photoBlob instanceof Blob && reopened.photoBlob.type === "image/jpeg", "normalized photo should recover with the draft");
      assert(reopened.farmerReport.signs[0] === "spots" && reopened.followUp.dueDate === "2026-10-20", "farmer notes and reminder should recover");
      await draftStore.saveInspection({
        fieldId: reopened.fieldId, photoBlob: reopened.photoBlob, note: reopened.note,
        farmerReport: reopened.farmerReport, followUp: reopened.followUp,
        consumeObservationDraft: true, id: "draft-recovered-observation",
      });
      assert(await draftStore.getObservationDraft() === null, "saving the observation should consume its draft in the same transaction");
      await draftStore.saveObservationDraft({ fieldId: draftField.id, note: "Discard this" });
      await draftStore.deleteObservationDraft();
      assert(await draftStore.getObservationDraft() === null, "discard should remove the local draft");
      let rejectedPhoto = false;
      try { await draftStore.saveObservationDraft({ fieldId: draftField.id, photoBlob: new Blob(["x"], { type: "image/png" }) }); }
      catch { rejectedPhoto = true; }
      assert(rejectedPhoto, "draft photos must already be normalized JPEGs");
    } finally {
      draftStore?.close();
      await deleteNotebookDatabase(draftDbName);
    }
  });

  await check("create fields and save with GPS absent", async () => {
    store = await openNotebook(dbName);
    maize = await store.createField({ id: "field-a", name: "North row", crop: "maize", now: "2026-10-14T08:00:00.000Z" });
    paddy = await store.createField({ id: "field-b", name: "Paddy test", crop: "paddy", now: "2026-10-14T08:01:00.000Z" });
    first = await store.saveInspection({
      fieldId: maize.id,
      note: "Look at upper leaves",
      farmerReport: { plantPart: "leaf", signs: ["color_change", "spots"], otherSign: "", confidence: "somewhat" },
      followUp: { action: "recheck", dueDate: "2026-10-20" },
      now: "2026-10-14T08:02:00.000Z",
      id: "inspection-a",
    });
    assert(first.gps === null, "GPS should remain null when not requested");
    assert(first.analysis.state === "unavailable", "maize should report analysis unavailable without adapter");
    assert(first.review.state === "unreviewed", "new record should start unreviewed");
    assert(first.entryMode === "manual-phone", "direct notebook save should keep its manual source label");
    assert(first.farmerReport.signs.includes("spots") && first.farmerReport.confidence === "somewhat", "farmer observation and uncertainty should be stored");
    assert(first.followUp.action === "recheck" && first.followUp.dueDate === "2026-10-20", "personal follow-up should be stored");
  });
  await check("v3 BLE phone identity and outgoing sequence survive an IndexedDB reopen", async () => {
    const phoneSessionId = await store.getOrCreateV3PhoneSessionId();
    assert(/^phone-[A-Fa-f0-9-]{36}$/.test(phoneSessionId), "phone session should be an opaque bounded local id");
    assert(await store.allocateV3PhoneSequence(phoneSessionId) === 0, "the shared outgoing sequence should start at zero");
    assert(await store.allocateV3PhoneSequence(phoneSessionId) === 1, "the shared outgoing sequence should increase");
    store.close();
    store = await openNotebook(dbName);
    assert(await store.getOrCreateV3PhoneSessionId() === phoneSessionId, "the phone session id should remain stable after reopen");
    assert(await store.allocateV3PhoneSequence(phoneSessionId) === 2, "the next sequence should continue after reopen");
  });
  await check("unsupported crop saves as manual record without a class", async () => {
    second = await store.saveInspection({ fieldId: paddy.id, note: "Check again next visit", now: "2026-10-14T08:03:00.000Z", id: "inspection-b" });
    assert(second.analysis.state === "unsupported", "paddy should be unsupported");
    assert(!("className" in second.analysis) && !("disease" in second.analysis), "no class or disease may be fabricated");
  });
  await check("optional capture position persists after IndexedDB is reopened and stays separate from GPS", async () => {
    const positioned = await store.saveInspection({
      fieldId: maize.id,
      note: "Encoder checkpoint",
      gps: null,
      alleyIndex: 4,
      distanceM: 18.625,
      now: "2026-10-14T08:03:30.000Z",
      id: "inspection-positioned",
    });
    assert(positioned.gps === null, "rover position must not populate phone GPS");
    assert(positioned.alleyIndex === 4 && positioned.distanceM === 18.625, "capture position should be stored on the inspection");
    store.close();
    store = await openNotebook(dbName);
    const reopened = await store.getInspection(positioned.id);
    assert(reopened?.alleyIndex === 4 && reopened?.distanceM === 18.625, "optional position values should survive an IndexedDB reopen");
    assert(reopened.gps === null, "phone GPS remains absent after reopen");
  });
  await check("photo is stored as a local blob with an opaque export name", async () => {
    const jpg = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" });
    const withPhoto = await store.saveInspection({ fieldId: maize.id, photoBlob: jpg, note: "Photo note", now: "2026-10-14T08:04:00.000Z", id: "inspection-photo" });
    assert(withPhoto.photoName === "photo-inspection-photo.jpg", "photo should use record-derived opaque name");
    assert(withPhoto.photoBlob instanceof Blob, "photo bytes should be persisted as Blob");
    assert(!("sourcePath" in withPhoto), "source path must not be stored");
  });
  await check("capture identity, observation, and photo commit before success acknowledgement", async () => {
    const capturedPhoto = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" });
    let cameraCalls = 0;
    inspectionSession = await store.createInspectionSession({ fieldId: maize.id, adapterId: "development-simulator", id: "inspection-browser" });
    await store.updateInspectionSession(inspectionSession.id, { state: "ready", deviceId: "sim-device", deviceSessionId: "sim-session" });
    captureKey = captureKeyFor({ deviceId: "sim-device", deviceSessionId: "sim-session", requestId: "browser-capture-1" });
    let failFirstAcknowledgement = true;
    const coordinator = new CaptureCoordinator({
      store,
      camera: { async capture() { cameraCalls++; return capturedPhoto; } },
      consent: async () => true,
      getFieldId: async () => maize.id,
      session: "browser-test-phone",
      clockMs: () => 100,
      link: { async send(message) {
        if (failFirstAcknowledgement) { failFirstAcknowledgement = false; throw new Error("simulated result delivery outage"); }
        const capture = await store.getCapture(captureKey);
        const record = await store.getInspection(capture.photoId);
        assert(message.payload.status === "captured", "success should be acknowledged");
        assert(capture.state === "captured", "capture state must already be committed");
        assert(record.photoBlob instanceof Blob, "photo must be durable before acknowledgement");
      } },
    });
    const request = makeMessage("capture_request", "esp32", "sim-session", 1, 10, {
      request_id: "browser-capture-1", distance_m: 0.3, alley_index: 1,
    });
    const first = await coordinator.handleRequest(request, { deviceId: "sim-device", inspectionSessionId: inspectionSession.id });
    assert(first.state === "captured" && first.acknowledgementState === "pending", "saved capture should retain a pending result when the link fails");
    assert(cameraCalls === 1, "capture should open once");
    const savedRecord = await store.getInspection(first.capture.photoId);
    assert(savedRecord?.inspectionSessionId === inspectionSession.id, "inspection should retain its local session id");
    assert(savedRecord?.deviceId === "sim-device" && savedRecord?.deviceSessionId === "sim-session", "inspection should retain its device origin ids");
    assert(savedRecord?.entryMode === "development-simulator", "simulator capture should never look like a manual or real-rover record");
    assert((await store.listPendingAcknowledgements(maize.id)).length === 1, "failed result should remain retryable");
    persistedAcknowledgement = structuredClone(first.acknowledgement);
  });
  store.close();
  await check("fields, notes, and photos persist after reopening IndexedDB", async () => {
    store = await openNotebook(dbName);
    const fields = await store.listFields();
    assert(fields.length === 2, "both fields should persist");
    const records = await store.listInspections(maize.id);
    assert(records.length === 4, "manual, positioned, photo, and linked capture records should persist");
    assert(records.some((record) => record.note === "Look at upper leaves" && record.gps === null), "manual note and absent GPS should persist");
    const structured = records.find((record) => record.id === "inspection-a");
    assert(structured?.farmerReport?.plantPart === "leaf" && structured.farmerReport.signs.join(",") === "color_change,spots", "structured crop notes should persist after reopen");
    assert(structured?.followUp?.action === "recheck" && structured.followUp.dueDate === "2026-10-20", "follow-up should persist after reopen");
    assert(records.some((record) => record.photoBlob instanceof Blob && record.photoBlob.type === "image/jpeg"), "JPEG blob should persist");
    const capture = await store.getCapture(captureKey);
    assert(capture?.inspectionSessionId === inspectionSession.id, "capture origin should persist");
    assert(JSON.stringify(capture?.ackMessage) === JSON.stringify(persistedAcknowledgement), "acknowledgement payload should persist unchanged");
  });
  await check("saved simulator result can be retried after reopening storage", async () => {
    const sent = [];
    const coordinator = new CaptureCoordinator({
      store,
      camera: { async capture() { throw new Error("retry must not open the camera"); } },
      consent: async () => false,
      getFieldId: async () => maize.id,
      session: "browser-test-phone",
      clockMs: () => 200,
      link: { async send(message) { sent.push(structuredClone(message)); } },
    });
    const results = await coordinator.retryPendingAcknowledgements(maize.id);
    assert(results.length === 1 && results[0].acknowledgementState === "sent", "pending result should be delivered");
    assert(JSON.stringify(sent[0]) === JSON.stringify(persistedAcknowledgement), "retry should reuse the exact saved acknowledgement");
    assert((await store.getCapture(captureKey)).ackState === "sent", "delivery state should persist");
  });
  await check("review state is a farmer choice and stays on the selected record", async () => {
    const updated = await store.updateReview(first.id, "follow-up", "Return after rain", "2026-10-14T08:05:00.000Z");
    assert(updated.review.state === "follow-up", "review choice should update");
    assert(updated.review.note === "Return after rain", "review note should persist");
    assert(updated.analysis.state === "unavailable", "review must not change analysis state");
  });
  await check("selected-field ZIP contains only its records and local photos", async () => {
    const exportRecords = await store.listInspections(maize.id);
    const archive = await buildFieldExport(maize, exportRecords);
    const bytes = new Uint8Array(await archive.arrayBuffer());
    const text = new TextDecoder().decode(bytes);
    assert(text.includes("observations.csv"), "CSV should be included");
    assert(text.includes("observation_confidence") && text.includes("follow_up_date"), "farmer confidence and follow-up are included in field CSV");
    assert(text.includes("field.json"), "JSON should be included");
    assert(text.includes("photos/photo-inspection-photo.jpg"), "photo should be included");
    assert(text.includes("Look at upper leaves"), "selected field note should be included");
    assert(!text.includes("Check again next visit"), "other field records must not leak into export");
    assert(!/C:\\\\|\/Users\/|sourcePath|file:\/\//i.test(text), "absolute source paths must not be exported");
  });
  await check("deletion removes only one observation and leaves its field and neighbors", async () => {
    assert(await store.deleteInspection(first.id), "chosen record should delete");
    assert(!(await store.getInspection(first.id)), "chosen record should be gone");
    assert((await store.getInspection(second.id))?.fieldId === paddy.id, "other field record should remain");
    assert((await store.getField(maize.id))?.name === "North row", "field should remain");
    assert((await store.listInspections(maize.id)).length === 3, "neighbor records should remain");
  });
  await check("v3 IndexedDB commits the normalized image, origin, evidence, and exact result before delivery", async () => {
    const origin = { device_id: "browser-rover", boot_id: "browser-boot", inspection_session_id: "browser-v3-session", request_id: "browser-v3-capture" };
    const captureKey = stationaryCaptureKey(origin);
    const status = makeSyntheticStationaryStatus({ deviceId: origin.device_id, bootId: origin.boot_id, inspectionSessionId: origin.inspection_session_id, statusSeq: 2, envelopeSeq: 2, sentUptimeMs: 900, sampledAtUptimeMs: 850 });
    let service;
    service = createDevelopmentV3Adapter({ monotonicNowMs: () => 1000, initialStatus: status, receiptProvider: ({ resultMessage }) => service.makeReceiptFor(resultMessage) });
    const canvas = document.createElement("canvas"); canvas.width = 8; canvas.height = 8;
    const context = canvas.getContext("2d"); context.fillStyle = "#2b7a3d"; context.fillRect(0, 0, 8, 8);
    const sourceImage = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    let capture;
    const link = {
      ...service,
      async sendCaptureResult(message, options) {
        capture = await store.getStationaryCapture(captureKey);
        const record = await store.getInspection(capture.photoId);
        assert(capture.state === "captured", "terminal capture must already be durable before result delivery");
        assert(JSON.stringify(capture.resultMessage) === JSON.stringify(message), "the exact persisted result must be sent");
        assert(record.photoBlob instanceof Blob && record.captureStationaryEvidence.evidenceId === "synthetic-evidence-2", "photo and evidence must be in the committed transaction");
        return service.sendCaptureResult(message, options);
      },
    };
    const coordinator = new StationaryCaptureCoordinatorV3({
      store, service: link, camera: { async capture() { return sourceImage; } }, consent: async () => true,
      getFieldId: async () => maize.id, normalize: (input) => normalizeImage(input),
      phoneSessionId: "browser-v3-phone", ownerId: "browser-v3-owner", maxStatusAgeMs: 2000,
    });
    const result = await coordinator.handleOffer(makeDevelopmentCaptureOffer(origin, { statusSeq: 1, sentUptimeMs: 800 }));
    assert(result.state === "captured" && result.receiptState === "accepted", "correlated synthetic receipt should be recorded separately from delivery");
    const saved = await store.getStationaryCapture(captureKey);
    const inspection = await store.getInspection(saved.photoId);
    assert(inspection.photoBlob.type === "image/jpeg" && inspection.photoBlob.size > 0, "existing JPEG normalization should be used");
    assert(inspection.fieldId === maize.id, "capture must remain bound to its starting field");
    assert(JSON.stringify(inspection.captureOrigin) === JSON.stringify(origin), "full origin tuple should persist");
    assert(inspection.imageQuality.state === "unassessed", "photo quality must remain unassessed");
    assert(inspection.captureStationaryEvidence.evidenceSource === "synthetic", "development evidence source must persist explicitly");
    assert(inspection.captureStationaryEvidence.synthetic === true, "development status must remain labeled synthetic");
    assert(JSON.stringify(saved.resultMessage) === JSON.stringify(capture.resultMessage), "terminal result must survive as the exact durable message");
    coordinator.close();
    store.close();
    store = await openNotebook(dbName);
    const reopened = await store.getStationaryCapture(captureKey);
    const reopenedInspection = await store.getInspection(saved.photoId);
    assert(JSON.stringify(reopened.resultMessage) === JSON.stringify(saved.resultMessage), "exact result should persist after closing and reopening IndexedDB");
    assert(reopenedInspection.photoBlob instanceof Blob && reopenedInspection.photoBlob.type === "image/jpeg", "normalized image should persist after reopening IndexedDB");
    const nextPhoneSequence = await store.allocateV3PhoneSequence("browser-v3-phone");
    assert(nextPhoneSequence === saved.resultMessage.seq + 1, "inspection commands and saved capture results must share the same durable phone sequence stream");
  });
  await check("v3 delivery retry after IndexedDB reopen resends the identical result and records receipt separately", async () => {
    const origin = { device_id: "browser-rover", boot_id: "browser-boot", inspection_session_id: "browser-v3-session", request_id: "browser-v3-retry" };
    const key = stationaryCaptureKey(origin);
    const status = makeSyntheticStationaryStatus({ deviceId: origin.device_id, bootId: origin.boot_id, inspectionSessionId: origin.inspection_session_id, statusSeq: 4, envelopeSeq: 4, sentUptimeMs: 900, sampledAtUptimeMs: 850 });
    const service = createDevelopmentV3Adapter({ monotonicNowMs: () => 1300, initialStatus: status, deliveryAvailable: false });
    const attempted = [];
    const transport = { ...service, async sendCaptureResult(message, options) { attempted.push(structuredClone(message)); return service.sendCaptureResult(message, options); } };
    const sourceImage = await makePngSample();
    const coordinator = new StationaryCaptureCoordinatorV3({
      store, service: transport, camera: { async capture() { return sourceImage; } }, consent: async () => true,
      getFieldId: async () => maize.id, normalize: (input) => normalizeImage(input),
      phoneSessionId: "browser-v3-retry-phone", ownerId: "browser-v3-retry-owner", maxStatusAgeMs: 2000,
    });
    const offer = makeDevelopmentCaptureOffer(origin, { statusSeq: 3, sentUptimeMs: 800 });
    const first = await coordinator.handleOffer(offer);
    assert(first.state === "captured" && first.deliveryState === "pending" && first.receiptState === "pending", "delivery loss must leave a durable capture awaiting transport and receipt");
    const exact = structuredClone(first.capture.resultMessage);
    assert(attempted.length === 1, "first result should be attempted once");
    coordinator.close();
    store.close();
    store = await openNotebook(dbName);
    service.setDeliveryAvailable(true);
    service.setReceiptProvider(({ resultMessage }) => service.makeReceiptFor(resultMessage));
    const retryCoordinator = new StationaryCaptureCoordinatorV3({
      store, service: transport, camera: { async capture() { throw new Error("retry must never reopen the camera"); } },
      consent: async () => false, getFieldId: async () => null, normalize: async (image) => image,
      phoneSessionId: "browser-v3-retry-phone", ownerId: "browser-v3-retry-reloaded", maxStatusAgeMs: 2000,
    });
    const outcomes = await retryCoordinator.retryPendingResults(maize.id);
    assert(JSON.stringify(attempted[1]) === JSON.stringify(exact), "reopened retry should send the exact saved result");
    assert(outcomes[0].deliveryState === "delivered", "transport delivery should be tracked independently");
    assert(outcomes[0].receiptState === "accepted", "only the correlated receipt should mark rover acceptance");
    const reopened = await store.getStationaryCapture(key);
    assert(JSON.stringify(reopened.resultMessage) === JSON.stringify(exact), "retry must not regenerate its terminal result");
    assert(reopened.receiptMessage.payload.phone_result_seq === exact.seq, "receipt must correlate to the saved result sequence");
    retryCoordinator.close();
  });
  await check("interrupted IndexedDB capture recovers after reopening without recapturing", async () => {
    const origin = { device_id: "browser-rover", boot_id: "browser-boot", inspection_session_id: "browser-v3-session", request_id: "browser-v3-reload" };
    const offer = makeDevelopmentCaptureOffer(origin, { statusSeq: 1, sentUptimeMs: 800 });
    await store.beginStationaryCapture({ offerMessage: offer, fieldId: maize.id, ownerId: "old-browser-page" });
    store.close();
    store = await openNotebook(dbName);
    let cameras = 0;
    const service = createDevelopmentV3Adapter({ monotonicNowMs: () => 1200, initialStatus: makeSyntheticStationaryStatus({ deviceId: origin.device_id, bootId: origin.boot_id, inspectionSessionId: origin.inspection_session_id, statusSeq: 2 }) });
    const coordinator = new StationaryCaptureCoordinatorV3({
      store, service, camera: { async capture() { cameras++; throw new Error("recovery must not reopen the camera"); } },
      consent: async () => false, getFieldId: async () => maize.id, normalize: async (blob) => blob,
      phoneSessionId: "browser-v3-recovery-phone", ownerId: "new-browser-page",
    });
    const recovered = await coordinator.recoverInterruptedCaptures();
    const item = recovered.find((entry) => entry.capture.origin.request_id === origin.request_id);
    assert(item?.state === "failed" && item.capture.resultMessage.payload.error_code === "interrupted", "pending capture should become durable interrupted failure");
    assert(cameras === 0, "reload recovery must not silently recapture");
    const persisted = await store.getStationaryCapture(stationaryCaptureKey(origin));
    assert(persisted?.state === "failed" && persisted.resultMessage?.payload.status === "failed", "interrupted state and exact result should survive IndexedDB");
    assert((await store.getInspection(second.id))?.note === "Check again next visit", "other manual field records must remain unchanged");
    coordinator.close();
  });
  await check("synthetic v2 row evidence gates a separately constructed v3 offer, survives IndexedDB reopen, retries delivery, and rejects wrong durable binding", async () => {
    const binding = { deviceId: "browser-row-rover", bootId: "browser-row-boot", inspectionSessionId: "browser-row-session", visionSession: "browser-vision-boot" };
    const origin = { device_id: binding.deviceId, boot_id: binding.bootId, inspection_session_id: binding.inspectionSessionId, request_id: "browser-row-capture" };
    const row = makeMessage("row_hint", "uno_q", binding.visionSession, 1, 9000, { frame_id: 17, row_found: true, confidence: 0.82, error_norm: -0.12 });
    let receiverNow = 1000;
    const loopback = createAdvisoryLoopbackV3Service({ monotonicNowMs: () => receiverNow, maxRowAgeMs: 1000, maxStatusAgeMs: 2000 });
    loopback.connect(binding);
    loopback.ingestV2RowLine(encodeV2Line(row), { receivedMonotonicMs: receiverNow });
    const status = makeSyntheticStationaryStatus({ deviceId: origin.device_id, bootId: origin.boot_id, inspectionSessionId: origin.inspection_session_id, statusSeq: 2, envelopeSeq: 2, sentUptimeMs: 900, sampledAtUptimeMs: 850 });
    loopback.setDeviceStatus(status, { receivedMonotonicMs: receiverNow });
    let interruptFirstDelivery = true;
    const service = {
      ...loopback,
      async sendCaptureResult(message, options) {
        if (interruptFirstDelivery) { interruptFirstDelivery = false; throw new Error("synthetic loopback interruption before delivery"); }
        const delivery = await loopback.sendCaptureResult(message, options);
        loopback.acceptDeliveredResult(message);
        return delivery;
      },
    };
    const sourceImage = await makePngSample();
    const captureKey = stationaryCaptureKey(origin);
    const coordinator = new StationaryCaptureCoordinatorV3({
      store, service, camera: { async capture() { return sourceImage; } }, consent: async () => true,
      getFieldId: async () => maize.id, normalize: (input) => normalizeImage(input),
      phoneSessionId: "browser-row-phone", ownerId: "browser-row-owner", maxStatusAgeMs: 2000, maxRowAgeMs: 1000,
    });
    const first = await coordinator.handleOffer(makeDevelopmentCaptureOffer(origin, { statusSeq: 1, sentUptimeMs: 700 }));
    assert(first.state === "captured" && first.deliveryState === "pending" && first.receiptState === "pending", "interrupted result send should leave the durable capture retryable");
    const exactResult = structuredClone(first.capture.resultMessage);
    const storedBeforeClose = await store.getStationaryCapture(captureKey);
    assert(storedBeforeClose?.rowEvidence, "terminal capture must durably contain row evidence before delivery");
    assert(storedBeforeClose.rowEvidence?.message, "terminal capture row evidence must contain its validated v2 message");
    assert(storedBeforeClose.rowEvidence.message.session === binding.visionSession, "terminal capture row session must match the bound vision session");
    coordinator.close();
    store.close();
    store = await openNotebook(dbName);
    const reopenedCapture = await store.getStationaryCapture(captureKey);
    assert(reopenedCapture, "terminal capture must survive IndexedDB reopen");
    assert(reopenedCapture.rowEvidence, "terminal capture row evidence must survive IndexedDB reopen");
    assert(reopenedCapture.rowEvidence.message, "reopened terminal capture row evidence must retain its validated v2 message");
    const reopenedInspection = await store.getInspection(reopenedCapture.photoId);
    assert(reopenedInspection, "inspection linked to the capture must survive IndexedDB reopen");
    assert(reopenedInspection.captureRowEvidence, "inspection row evidence must survive IndexedDB reopen");
    assert(reopenedInspection.captureRowEvidence.message, "reopened inspection row evidence must retain its validated v2 message");
    assert(JSON.stringify(reopenedCapture.rowEvidence.message) === JSON.stringify(row), "row evidence should survive IndexedDB reopen");
    assert(JSON.stringify(reopenedInspection.captureRowEvidence.message) === JSON.stringify(row), "inspection row evidence should survive IndexedDB reopen");
    const retryCoordinator = new StationaryCaptureCoordinatorV3({
      store, service, camera: { async capture() { throw new Error("retry must not recapture"); } }, consent: async () => false,
      getFieldId: async () => null, normalize: async (image) => image,
      phoneSessionId: "browser-row-phone", ownerId: "browser-row-retry", maxStatusAgeMs: 2000, maxRowAgeMs: 1000,
    });
    const retries = await retryCoordinator.retryPendingResults(maize.id);
    const retry = retries.find((entry) => entry.capture.captureKey === captureKey);
    assert(JSON.stringify(retry?.capture.resultMessage) === JSON.stringify(exactResult), "retry must send the exact persisted result bytes");
    assert(retry?.deliveryState === "delivered" && retry?.receiptState === "accepted", "transport delivery and correlated acceptance should remain separate");
    retryCoordinator.close();

    const mismatchedOrigin = { ...origin, device_id: "other-browser-rover", request_id: "browser-row-mismatch" };
    const mismatchedOffer = makeDevelopmentCaptureOffer(mismatchedOrigin, { statusSeq: 1, sentUptimeMs: 700 });
    const mismatchedKey = stationaryCaptureKey(mismatchedOrigin);
    await store.beginStationaryCapture({ offerMessage: mismatchedOffer, fieldId: maize.id, ownerId: "browser-row-mismatch" });
    const mismatchedStatus = makeSyntheticStationaryStatus({ deviceId: mismatchedOrigin.device_id, bootId: mismatchedOrigin.boot_id, inspectionSessionId: mismatchedOrigin.inspection_session_id, statusSeq: 2, envelopeSeq: 2, sentUptimeMs: 900, sampledAtUptimeMs: 850 });
    const normalizedJpeg = await normalizeImage(sourceImage);
    let rejectedMismatch = false;
    try { await store.commitStationaryCapture({
      captureKey: mismatchedKey, photoBlob: normalizedJpeg, verifiedStatus: mismatchedStatus,
      evidenceSource: "synthetic", stationaryEvidenceSynthetic: true,
      receivedMonotonicMs: receiverNow, nowMonotonicMs: receiverNow, maxStatusAgeMs: 2000,
      rowEvidence: { message: row, binding, receivedMonotonicMs: receiverNow, evidenceSource: "synthetic" }, maxRowAgeMs: 1000,
      phoneSessionId: "browser-row-mismatch-phone", sentUptimeMs: receiverNow,
    }); } catch (error) { rejectedMismatch = /does not match the durable capture origin/.test(error?.message ?? ""); }
    assert(rejectedMismatch, "IndexedDB transaction must reject a row binding that differs from capture.origin");
    assert((await store.getStationaryCapture(mismatchedKey)).state === "pending", "wrong binding must abort before terminal commit");
  });
} finally {
  store?.close();
  try { await deleteNotebookDatabase(dbName); }
  catch (error) { failed++; const item = document.createElement("li"); item.dataset.state = "fail"; item.textContent = `FAIL — temporary test data cleanup: ${error.message}`; resultList.append(item); }
  summary.textContent = `${passed} passed, ${failed} failed. Temporary test database removed.`;
}
