import { opaqueId } from "./core.mjs";
import { makeMessage, validateMessage } from "./protocol.mjs";

/** Local-only adapter for exercising the inspection flow without rover hardware. */
export function createDevelopmentSimulator() {
  let state = "stopped";
  let active = null;
  let requestHandler = null;
  let requestSequence = 0;
  let acknowledgementAvailable = true;
  const acknowledgements = [];

  return {
    id: "development-simulator",
    label: "Development simulator",
    get state() { return state; },
    get acknowledgementAvailable() { return acknowledgementAvailable; },
    get acknowledgements() { return acknowledgements.map((message) => structuredClone(message)); },
    setRequestHandler(handler) {
      if (typeof handler !== "function") throw new TypeError("A capture request handler is required.");
      requestHandler = handler;
    },
    async start({ inspectionSessionId }) {
      if (state !== "stopped") throw new Error("Stop the current simulated session before starting another.");
      if (typeof inspectionSessionId !== "string" || !inspectionSessionId) throw new TypeError("Inspection session identity is required.");
      const deviceSessionId = opaqueId();
      active = { inspectionSessionId, deviceId: "sim-device-01", deviceSessionId };
      requestSequence = 0;
      acknowledgements.length = 0;
      state = "ready";
      return { ...active, state, adapterId: "development-simulator" };
    },
    async pause() {
      if (state !== "ready") throw new Error("Only a ready simulated session can be paused.");
      state = "paused";
      return { ...active, state };
    },
    async resume() {
      if (state !== "paused") throw new Error("Only a paused simulated session can be resumed.");
      state = "ready";
      return { ...active, state };
    },
    async stop() {
      if (state === "stopped") return { state };
      const previous = active;
      state = "stopped";
      active = null;
      return { ...(previous ?? {}), state };
    },
    async send(message) {
      validateMessage(message);
      if (message.type !== "capture_result") throw new TypeError("The simulator accepts capture result acknowledgements only.");
      if (state !== "ready" || !acknowledgementAvailable) throw new Error("The development simulator is not ready to receive results.");
      acknowledgements.push(structuredClone(message));
      return { accepted: true };
    },
    async requestCapture() {
      if (state !== "ready" || !active) throw new Error("Start or resume a simulated inspection session first.");
      if (typeof requestHandler !== "function") throw new Error("The simulated capture handler is not configured.");
      const message = makeMessage("capture_request", "esp32", active.deviceSessionId, requestSequence++, requestSequence * 100, {
        request_id: `sim-request-${requestSequence}`,
        distance_m: 0.3,
        alley_index: 1,
      });
      return requestHandler({
        message,
        deviceId: active.deviceId,
        inspectionSessionId: active.inspectionSessionId,
      });
    },
    setAcknowledgementAvailability(available) {
      acknowledgementAvailable = available === true;
    },
  };
}
