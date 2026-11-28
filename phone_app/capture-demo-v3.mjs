import { opaqueId } from "./core.mjs";
import { StationaryCaptureCoordinatorV3, makeDevelopmentCaptureOffer } from "./capture-workflow-v3.mjs";
import { createDevelopmentV3Adapter, makeSyntheticStationaryStatus } from "./service-adapter-v3.mjs";

const nowMonotonic = () => globalThis.performance?.now?.() ?? 0;

/**
 * Create a local-only v3 walkthrough. The post-consent status and receipt are
 * deliberately synthetic; this factory has no live device or transport path.
 */
export function createDevelopmentV3CaptureDemo({
  store,
  camera,
  consent,
  getFieldId,
  normalize,
  monotonicNowMs = nowMonotonic,
  phoneSessionId = opaqueId(),
  ownerId = opaqueId(),
} = {}) {
  if (typeof consent !== "function") throw new TypeError("A user consent callback is required for the v3 development demo.");
  let service;
  service = createDevelopmentV3Adapter({
    monotonicNowMs,
    initialStatus: makeSyntheticStationaryStatus(),
    receiptProvider: ({ resultMessage }) => service.makeReceiptFor(resultMessage),
  });

  const coordinator = new StationaryCaptureCoordinatorV3({
    store,
    camera,
    service,
    consent: async (request) => {
      const allowed = await consent(request);
      if (allowed !== true) return false;

      // The fake emits a fresh status only after the person permits this one
      // photo. This satisfies the transaction ordering without representing a
      // measurement from a physical rover.
      const sentUptimeMs = Math.max(0, Math.floor(monotonicNowMs()));
      service.setStatus(makeSyntheticStationaryStatus({
        deviceId: request.origin.device_id,
        bootId: request.origin.boot_id,
        inspectionSessionId: request.origin.inspection_session_id,
        statusSeq: Number(request.offer.payload.status_seq) + 1,
        envelopeSeq: 2,
        sentUptimeMs,
        sampledAtUptimeMs: Math.max(0, sentUptimeMs - 1),
        evidenceId: `synthetic-evidence-${request.origin.request_id.slice(0, 24)}`,
      }));
      return true;
    },
    getFieldId,
    normalize,
    phoneSessionId,
    ownerId,
  });

  let requestSequence = 0;
  return Object.freeze({
    service,
    async requestPhoto() {
      requestSequence++;
      const origin = {
        device_id: "dev-rover",
        // Each example starts a new synthetic boot so the demo offer uses a
        // fresh per-boot message sequence.
        boot_id: opaqueId(),
        inspection_session_id: opaqueId(),
        request_id: opaqueId(),
      };
      const offer = makeDevelopmentCaptureOffer(origin, {
        statusSeq: Math.max(1, requestSequence * 2 - 1),
        sentUptimeMs: Math.max(0, Math.floor(monotonicNowMs())),
      });
      return coordinator.handleOffer(offer);
    },
    retryPendingResults(fieldId = null) {
      return coordinator.retryPendingResults(fieldId);
    },
    recoverInterruptedCaptures() {
      return coordinator.recoverInterruptedCaptures();
    },
    async pendingResultCount(fieldId = null) {
      return (await store.listPendingStationaryCaptures(fieldId)).length;
    },
    setDeliveryAvailable(available) {
      service.setDeliveryAvailable(available === true);
    },
    close() {
      coordinator.close();
    },
  });
}
