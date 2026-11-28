import test from "node:test";
import assert from "node:assert/strict";
import { CaptureCoordinator, captureKeyFor } from "../capture-workflow.mjs";
import { makeMessage } from "../protocol.mjs";
import { FakeCamera, FakeLink, FakeStore } from "./capture-fakes.mjs";

const origin = { deviceId: "device-1", inspectionSessionId: "inspection-1" };
const request = (requestId = "capture-1", deviceSessionId = "device-label") => makeMessage("capture_request", "esp32", deviceSessionId, 1, 10, {
  request_id: requestId, distance_m: 0.3, alley_index: 1,
});

function coordinator({ store = new FakeStore(), camera = new FakeCamera(), link = new FakeLink(), consent = async () => true, timeoutMs = 1000 } = {}) {
  return {
    store, camera, link,
    value: new CaptureCoordinator({ store, camera, link, consent, getFieldId: async () => "field-1", timeoutMs, clockMs: () => 20 }),
  };
}

test("capture success acknowledgement follows durable photo and request commit", async () => {
  const store = new FakeStore();
  const camera = new FakeCamera();
  const link = new FakeLink({ onSend: async (message) => {
    const key = captureKeyFor({ deviceId: origin.deviceId, deviceSessionId: "device-label", requestId: message.payload.request_id });
    const capture = store.captures.get(key);
    assert.equal(capture.state, "captured");
    assert.ok(store.records.get(capture.photoId)?.photoBlob instanceof Blob);
  } });
  const flow = coordinator({ store, camera, link }).value;
  const result = await flow.handleRequest(request(), origin);
  assert.equal(result.acknowledgement.payload.status, "captured");
  assert.equal(result.acknowledgementState, "sent");
  assert.equal(store.commitCalls, 1);
  assert.equal(link.messages.length, 1);
});

test("duplicate in-flight and completed requests never capture a second photo", async () => {
  const { value, camera, store, link } = coordinator({ camera: new FakeCamera({ delayed: true }) });
  const first = value.handleRequest(request(), origin);
  await camera.started;
  const duplicatePending = await value.handleRequest(request(), origin);
  assert.equal(duplicatePending.state, "pending");
  assert.equal(camera.calls, 1);
  camera.resolve();
  const saved = await first;
  const duplicateComplete = await value.handleRequest(request(), origin);
  assert.equal(duplicateComplete.state, "captured");
  assert.equal(duplicateComplete.acknowledgement.payload.photo_id, saved.acknowledgement.payload.photo_id);
  assert.equal(camera.calls, 1);
  assert.equal(store.commitCalls, 1);
  assert.equal(link.messages.length, 2);
});

test("deduplication scopes a reused request id to device and device session", async () => {
  const { value, camera, store } = coordinator();
  store.addSession({ id: "inspection-2", fieldId: "field-1", deviceId: "device-2", deviceSessionId: "other-session" });
  const first = await value.handleRequest(request("shared-id", "device-label"), origin);
  const second = await value.handleRequest(request("shared-id", "other-session"), { deviceId: "device-2", inspectionSessionId: "inspection-2" });
  assert.equal(first.state, "captured");
  assert.equal(second.state, "captured");
  assert.equal(store.captures.size, 2);
  assert.equal(store.records.size, 2);
  assert.equal(camera.calls, 2);
});

test("a request cannot cross into another or paused inspection session", async () => {
  const { value, store } = coordinator();
  store.addSession({ id: "wrong-field", fieldId: "field-elsewhere", deviceId: "device-1", deviceSessionId: "device-label" });
  await assert.rejects(value.handleRequest(request("wrong-field"), { ...origin, inspectionSessionId: "wrong-field" }), /ready inspection session/);
  store.sessions.get("inspection-1").state = "paused";
  await assert.rejects(value.handleRequest(request("paused"), origin), /ready inspection session/);
  assert.equal(store.captures.size, 0);
});

test("denial records a failed request and never opens the camera", async () => {
  const { value, camera, store, link } = coordinator({ consent: async () => false });
  const result = await value.handleRequest(request("capture-denied"), origin);
  assert.equal(result.state, "failed");
  assert.equal(result.acknowledgement.payload.error_code, "denied");
  const key = captureKeyFor({ ...origin, deviceSessionId: "device-label", requestId: "capture-denied" });
  assert.equal(store.captures.get(key).state, "failed");
  assert.equal(camera.calls, 0);
  assert.equal(link.messages.length, 1);
});

test("cancelled capture ignores a late camera callback and sends no success", async () => {
  const { value, camera, store, link } = coordinator({ camera: new FakeCamera({ delayed: true }) });
  const pending = value.handleRequest(request("capture-cancel"), origin);
  await camera.started;
  const cancelled = await value.cancel({ ...origin, deviceSessionId: "device-label", requestId: "capture-cancel" });
  await pending;
  camera.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(cancelled.acknowledgement.payload.error_code, "cancelled");
  assert.equal(store.commitCalls, 0);
  assert.equal(link.messages[0].payload.status, "failed");
});

test("timeout and storage failure produce only failed acknowledgements", async () => {
  const timeoutFlow = coordinator({ camera: new FakeCamera({ delayed: true }), timeoutMs: 5 });
  const timedOut = await timeoutFlow.value.handleRequest(request("capture-timeout"), origin);
  timeoutFlow.camera.resolve();
  assert.equal(timedOut.acknowledgement.payload.error_code, "timeout");
  assert.equal(timeoutFlow.store.commitCalls, 0);

  const failedStore = new FakeStore();
  failedStore.failNextCommit = true;
  const storageFlow = coordinator({ store: failedStore });
  const storageFailure = await storageFlow.value.handleRequest(request("capture-storage"), origin);
  assert.equal(storageFailure.acknowledgement.payload.error_code, "storage_failed");
  const key = captureKeyFor({ ...origin, deviceSessionId: "device-label", requestId: "capture-storage" });
  assert.equal(failedStore.captures.get(key).state, "failed");
  assert.equal(storageFlow.link.messages[0].payload.status, "failed");
});

test("acknowledgement failure keeps the photo saved and retries the exact durable result", async () => {
  const link = new FakeLink({ failNext: true });
  const { value, camera, store } = coordinator({ link });
  const first = await value.handleRequest(request("ack-retry"), origin);
  const key = captureKeyFor({ ...origin, deviceSessionId: "device-label", requestId: "ack-retry" });
  const savedCapture = store.captures.get(key);
  const savedPhotoId = savedCapture.photoId;
  const savedMessage = structuredClone(savedCapture.ackMessage);
  assert.equal(first.state, "captured");
  assert.equal(first.acknowledgementState, "pending");
  assert.equal(store.records.size, 1);
  assert.equal(camera.calls, 1);
  assert.equal((await store.listPendingAcknowledgements("field-1")).length, 1);

  const retried = await value.retryPendingAcknowledgements("field-1");
  assert.equal(retried.length, 1);
  assert.equal(retried[0].acknowledgementState, "sent");
  assert.equal(store.captures.get(key).photoId, savedPhotoId);
  assert.deepEqual(link.messages[0], savedMessage);
  assert.equal(store.records.size, 1);
  assert.equal(camera.calls, 1);
});

test("user cancellation while choosing a photo is recorded as a recoverable skip", async () => {
  const camera = new FakeCamera();
  camera.capture = async () => { throw Object.assign(new Error("no photo selected"), { code: "user_cancelled" }); };
  const { value, store } = coordinator({ camera });
  const result = await value.handleRequest(request("photo-skipped"), origin);
  assert.equal(result.state, "failed");
  assert.equal(result.capture.errorCode, "user_cancelled");
  assert.equal(result.acknowledgement.payload.error_code, "user_cancelled");
  assert.equal(store.records.size, 0);
});
