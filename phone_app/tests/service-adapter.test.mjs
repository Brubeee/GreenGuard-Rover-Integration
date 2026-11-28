import test from "node:test";
import assert from "node:assert/strict";
import { createDevelopmentSimulator } from "../service-adapter.mjs";
import { makeMessage, validateMessage } from "../protocol.mjs";

test("development simulator reports readiness and emits only marked example requests", async () => {
  const simulator = createDevelopmentSimulator();
  let delivered;
  simulator.setRequestHandler(async (request) => { delivered = request; return { state: "captured" }; });
  const ready = await simulator.start({ inspectionSessionId: "inspection-1" });
  assert.equal(ready.state, "ready");
  assert.equal(ready.adapterId, "development-simulator");
  assert.equal(ready.deviceId, "sim-device-01");
  assert.equal((await simulator.requestCapture()).state, "captured");
  validateMessage(delivered.message);
  assert.equal(delivered.deviceId, "sim-device-01");
  assert.equal(delivered.inspectionSessionId, "inspection-1");
  assert.equal(delivered.message.type, "capture_request");
  assert.equal(delivered.message.payload.distance_m, 0.3);
  assert.equal(delivered.message.payload.alley_index, 1);
  assert.match(delivered.message.payload.request_id, /^sim-request-/);
});

test("pause, resume, stop, and acknowledgement availability gate simulator traffic", async () => {
  const simulator = createDevelopmentSimulator();
  simulator.setRequestHandler(async () => ({ state: "ok" }));
  const ready = await simulator.start({ inspectionSessionId: "inspection-2" });
  const ack = makeMessage("capture_result", "phone", "phone-test", 0, 1, { request_id: "request-1", status: "failed", error_code: "denied" });
  await simulator.pause();
  await assert.rejects(simulator.requestCapture(), /Start or resume/);
  await assert.rejects(simulator.send(ack), /not ready/);
  await simulator.resume();
  await simulator.send(ack);
  assert.equal(simulator.acknowledgements.length, 1);
  simulator.setAcknowledgementAvailability(false);
  assert.equal(simulator.acknowledgementAvailable, false);
  await assert.rejects(simulator.send(ack), /not ready/);
  simulator.setAcknowledgementAvailability(true);
  await simulator.stop();
  await assert.rejects(simulator.requestCapture(), /Start or resume/);
  assert.equal(simulator.state, "stopped");
  assert.equal(ready.deviceSessionId.length > 0, true);
});
