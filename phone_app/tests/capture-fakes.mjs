export class FakeStore {
  constructor() {
    this.captures = new Map();
    this.sessions = new Map();
    this.records = new Map();
    this.commitCalls = 0;
    this.failNextCommit = false;
    this.addSession({ id: "inspection-1", fieldId: "field-1", deviceId: "device-1", deviceSessionId: "device-label" });
  }

  addSession({ id, fieldId, deviceId, deviceSessionId, state = "ready" }) {
    this.sessions.set(id, { id, fieldId, deviceId, deviceSessionId, state });
  }

  async beginCapture({ captureKey, requestId, deviceId, deviceSessionId, inspectionSessionId, fieldId }) {
    const existing = this.captures.get(captureKey);
    if (existing) return { capture: structuredClone(existing), created: false };
    const session = this.sessions.get(inspectionSessionId);
    if (!session || session.state !== "ready" || session.fieldId !== fieldId || session.deviceId !== deviceId || session.deviceSessionId !== deviceSessionId) {
      throw new Error("request does not match a ready inspection session");
    }
    const capture = {
      captureKey, requestId, deviceId, deviceSessionId, inspectionSessionId, fieldId,
      state: "pending", photoId: null, errorCode: null, ackState: "pending", ackMessage: null,
    };
    this.captures.set(captureKey, capture);
    return { capture: structuredClone(capture), created: true };
  }

  async commitCapture({ captureKey, photoBlob }) {
    this.commitCalls++;
    if (this.failNextCommit) {
      this.failNextCommit = false;
      throw new Error("simulated storage failure");
    }
    const capture = this.captures.get(captureKey);
    if (!capture) throw new Error("missing capture");
    if (capture.state !== "pending") return structuredClone(capture);
    const id = `record-${this.records.size + 1}`;
    this.records.set(id, { id, fieldId: capture.fieldId, photoBlob, captureRequestId: capture.requestId, inspectionSessionId: capture.inspectionSessionId });
    Object.assign(capture, { state: "captured", photoId: id, errorCode: null });
    return structuredClone(capture);
  }

  async failCapture({ captureKey, errorCode }) {
    const capture = this.captures.get(captureKey);
    if (!capture) throw new Error("missing capture");
    if (capture.state === "pending") Object.assign(capture, { state: "failed", errorCode });
    return structuredClone(capture);
  }

  async saveCaptureAcknowledgement({ captureKey, message }) {
    const capture = this.captures.get(captureKey);
    if (!capture) throw new Error("missing capture");
    capture.ackMessage ??= structuredClone(message);
    capture.ackState = "pending";
    return structuredClone(capture);
  }

  async markCaptureAcknowledged({ captureKey }) {
    const capture = this.captures.get(captureKey);
    Object.assign(capture, { ackState: "sent", ackError: null });
    return structuredClone(capture);
  }

  async markCaptureAcknowledgementPending({ captureKey, error = "acknowledgement_unavailable" }) {
    const capture = this.captures.get(captureKey);
    Object.assign(capture, { ackState: "pending", ackError: error });
    return structuredClone(capture);
  }

  async listPendingAcknowledgements(fieldId = null) {
    return [...this.captures.values()]
      .filter((capture) => capture.ackState === "pending" && ["captured", "failed"].includes(capture.state) && (fieldId === null || capture.fieldId === fieldId))
      .map((capture) => structuredClone(capture));
  }
}

export class FakeCamera {
  constructor({ delayed = false, blob = new Blob(["jpeg"], { type: "image/jpeg" }) } = {}) {
    this.delayed = delayed;
    this.blob = blob;
    this.calls = 0;
    this.started = Promise.resolve();
    if (delayed) {
      this.started = new Promise((resolve) => { this.resolveStarted = resolve; });
      this.result = new Promise((resolve, reject) => { this.resolveResult = resolve; this.rejectResult = reject; });
    }
  }

  capture() {
    this.calls++;
    this.resolveStarted?.();
    return this.delayed ? this.result : Promise.resolve(this.blob);
  }

  resolve(blob = this.blob) { this.resolveResult?.(blob); }
  reject(error = new Error("camera failed")) { this.rejectResult?.(error); }
}

export class FakeLink {
  constructor({ onSend = null, failNext = false } = {}) { this.messages = []; this.onSend = onSend; this.failNext = failNext; }

  async send(message) {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("simulated acknowledgement failure");
    }
    this.messages.push(structuredClone(message));
    if (this.onSend) await this.onSend(message);
  }
}
