import { validateMessage } from "./protocol-v3.mjs";

/**
 * Binds the explicit BLE offer event to the durable stationary-capture
 * coordinator. Both the offer event and adapter capability must authorize the
 * handoff; with the checked-in adapter capability false, no camera/store call
 * is reachable even if an unexpected offer-shaped event arrives.
 */
export function bindPhoneBleCaptureV3({
  service,
  coordinator,
  onResult = () => {},
  onUnavailable = () => {},
} = {}) {
  if (typeof service?.subscribeOffers !== "function" || typeof coordinator?.handleOffer !== "function") {
    throw new TypeError("BLE capture bridge requires an offer service and stationary capture coordinator.");
  }
  if (typeof onResult !== "function" || typeof onUnavailable !== "function") {
    throw new TypeError("BLE capture bridge callbacks must be functions.");
  }
  let closed = false;
  const unsubscribe = service.subscribeOffers((event) => {
    if (closed) return;
    if (service.captureOffersEnabled !== true || event?.available !== true) {
      onUnavailable({ reason: "capture_disabled_unverified", event });
      return;
    }
    let offer;
    let snapshot;
    try {
      offer = structuredClone(validateMessage(event.message));
      if (offer.type !== "capture_offer") throw new TypeError("A validated v3 capture_offer is required.");
      snapshot = { ...structuredClone(event), message: structuredClone(offer) };
    } catch (error) {
      onUnavailable({ reason: "invalid_capture_offer", event, error });
      return;
    }
    // Defer invocation so synchronous coordinator errors follow the same
    // failure callback path as rejected promises. The cloned message keeps
    // this request's identity stable for the full asynchronous capture.
    const notifyResult = (result) => {
      if (closed) return;
      try { Promise.resolve(onResult(result, snapshot)).catch(() => {}); }
      catch { /* UI reporting cannot change a durable capture result. */ }
    };
    void Promise.resolve()
      .then(() => coordinator.handleOffer(offer))
      .then(notifyResult, (error) => notifyResult({ state: "failed", errorCode: "capture_failed", error }));
  });
  return Object.freeze({
    close() {
      if (closed) return;
      closed = true;
      unsubscribe?.();
      coordinator.invalidate?.("link_lost");
    },
  });
}
