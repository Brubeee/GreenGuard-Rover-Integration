import { makeField, makeInspection, opaqueId, validateGps, validateInspectionPosition } from "./core.mjs";
import { validateMessage } from "./protocol.mjs";
import { makeMessage as makeV3Message, validateMessage as validateV3Message } from "./protocol-v3.mjs";

export const DB_NAME = "greenguard-field-notebook";
// Version 5 adds a local store for the single in-progress manual observation draft.
const DB_VERSION = 5;

function validRequestId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

const V3_ORIGIN_FIELDS = Object.freeze(["device_id", "boot_id", "inspection_session_id", "request_id"]);

function v3OriginKey(origin) {
  if (!origin || typeof origin !== "object" || Array.isArray(origin) || Object.keys(origin).length !== V3_ORIGIN_FIELDS.length
    || V3_ORIGIN_FIELDS.some((key) => !validRequestId(origin[key]))) {
    throw new TypeError("V3 capture origin must include device, boot, inspection session, and request identities.");
  }
  return JSON.stringify(V3_ORIGIN_FIELDS.map((key) => origin[key]));
}

function sameV3Origin(left, right) {
  return V3_ORIGIN_FIELDS.every((key) => left?.[key] === right?.[key]);
}

function asBigInt(value) {
  try { return typeof value === "bigint" ? value : BigInt(value); }
  catch { return null; }
}

function v3StatusEvidence(status, origin, offerMessage) {
  const checked = validateV3Message(status);
  if (checked.type !== "device_status") throw new TypeError("A validated v3 device_status is required.");
  const payload = checked.payload;
  if (payload.device_id !== origin.device_id || payload.boot_id !== origin.boot_id
    || payload.inspection_session_id !== origin.inspection_session_id
    || payload.session_state !== "active" || payload.motion_state !== "stopped_settled"
    || payload.stationary_evidence_id === null || payload.stationary_sampled_at_uptime_ms === null
    || payload.motion_permission !== false || payload.outputs_enabled !== false
    || asBigInt(payload.status_seq) <= asBigInt(offerMessage.payload.status_seq)) {
    throw new Error("V3 status does not prove a newer settled state for this capture origin.");
  }
  if (asBigInt(payload.stationary_sampled_at_uptime_ms) > asBigInt(checked.sent_uptime_ms)) {
    throw new Error("V3 stationary sample time is newer than its containing device status.");
  }
  return checked;
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Local database request failed."));
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onabort = transaction.onerror = () => reject(transaction.error ?? new Error("Local database change failed."));
  });
}

async function abortTransaction(transaction, done, error) {
  try { transaction.abort(); } catch { /* The transaction may already have completed. */ }
  try { await done; } catch { /* Preserve the validation error below. */ }
  throw error;
}

async function updateCaptureAck(db, captureKey, patch) {
  if (typeof captureKey !== "string" || !captureKey || captureKey.length > 512) throw new TypeError("Scoped capture identity is invalid.");
  const tx = db.transaction(["captureEvents"], "readwrite");
  const done = transactionDone(tx);
  const captures = tx.objectStore("captureEvents");
  const capture = await requestResult(captures.get(captureKey));
  if (!capture || !["captured", "failed"].includes(capture.state)) {
    await abortTransaction(tx, done, new Error("A terminal capture is required before updating its acknowledgement."));
  }
  Object.assign(capture, patch);
  captures.put(capture);
  await done;
  return capture;
}

export function openNotebook(dbName = DB_NAME) {
  return new Promise((resolve, reject) => {
    if (!globalThis.indexedDB) return reject(new Error("This browser does not provide local IndexedDB storage."));
    const request = indexedDB.open(dbName, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains("fields")) db.createObjectStore("fields", { keyPath: "id" });
      if (!db.objectStoreNames.contains("inspections")) {
        const store = db.createObjectStore("inspections", { keyPath: "id" });
        store.createIndex("fieldId", "fieldId", { unique: false });
        store.createIndex("createdAt", "createdAt", { unique: false });
      }
      if (!db.objectStoreNames.contains("captureRequests")) db.createObjectStore("captureRequests", { keyPath: "requestId" });
      if (!db.objectStoreNames.contains("inspectionSessions")) {
        const sessions = db.createObjectStore("inspectionSessions", { keyPath: "id" });
        sessions.createIndex("fieldId", "fieldId", { unique: false });
        sessions.createIndex("startedAt", "startedAt", { unique: false });
      }
      if (!db.objectStoreNames.contains("captureEvents")) {
        const captures = db.createObjectStore("captureEvents", { keyPath: "captureKey" });
        captures.createIndex("inspectionSessionId", "inspectionSessionId", { unique: false });
        captures.createIndex("requestId", "requestId", { unique: false });
        captures.createIndex("ackState", "ackState", { unique: false });
      }
      if (!db.objectStoreNames.contains("stationaryCaptures")) {
        const captures = db.createObjectStore("stationaryCaptures", { keyPath: "captureKey" });
        captures.createIndex("fieldId", "fieldId", { unique: false });
        captures.createIndex("state", "state", { unique: false });
        captures.createIndex("receiptState", "receiptState", { unique: false });
      }
      if (!db.objectStoreNames.contains("v3ResultSequences")) db.createObjectStore("v3ResultSequences", { keyPath: "sessionId" });
      if (!db.objectStoreNames.contains("observationDrafts")) db.createObjectStore("observationDrafts", { keyPath: "id" });
    };
    request.onsuccess = () => resolve(makeNotebookStore(request.result));
    request.onerror = () => reject(request.error ?? new Error("Could not open local notebook storage."));
    request.onblocked = () => reject(new Error("Notebook storage upgrade is blocked by another open tab."));
  });
}

function makeNotebookStore(db) {
  async function writeV3Terminal({
    captureKey, phoneSessionId, sentUptimeMs, errorCode = null, photoBlob = null,
    verifiedStatus = null, evidenceSource = "adapter", stationaryEvidenceSynthetic = false,
    receivedMonotonicMs = null, nowMonotonicMs = null,
    maxStatusAgeMs = 0, rowEvidence = null, maxRowAgeMs = 1000,
    now = new Date().toISOString(), signal = null,
  }) {
    if (typeof captureKey !== "string" || !captureKey || captureKey.length > 512) throw new TypeError("V3 capture identity is invalid.");
    if (!validRequestId(phoneSessionId)) throw new TypeError("V3 phone result session is invalid.");
    if (!Number.isSafeInteger(sentUptimeMs) || sentUptimeMs < 0) throw new TypeError("V3 phone monotonic uptime is invalid.");
    const successful = photoBlob instanceof Blob;
    if (successful && (photoBlob.type !== "image/jpeg" || photoBlob.size === 0)) throw new TypeError("V3 capture requires a normalized JPEG photo.");
    if (!successful && (!errorCode || !/^[A-Za-z0-9_]{1,64}$/.test(errorCode))) throw new TypeError("V3 failed capture requires an error code.");
    if (successful && (!verifiedStatus || !Number.isFinite(receivedMonotonicMs) || !Number.isFinite(nowMonotonicMs)
      || !Number.isSafeInteger(maxStatusAgeMs) || maxStatusAgeMs <= 0 || nowMonotonicMs < receivedMonotonicMs
      || nowMonotonicMs - receivedMonotonicMs > maxStatusAgeMs)) {
      throw new Error("V3 stationary status is missing or stale on the receiver-monotonic clock.");
    }
    if (successful && (typeof evidenceSource !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(evidenceSource)
      || typeof stationaryEvidenceSynthetic !== "boolean"
      || (evidenceSource === "synthetic") !== stationaryEvidenceSynthetic)) {
      throw new Error("V3 stationary evidence source is missing or its synthetic status is not explicit.");
    }
    let checkedRowEvidence = null;
    if (successful && rowEvidence !== null && rowEvidence !== undefined) {
      const row = validateMessage(rowEvidence.message);
      const binding = rowEvidence.binding;
      const rowReceivedAt = rowEvidence.receivedMonotonicMs;
      const rowEvidenceSource = rowEvidence.evidenceSource ?? "adapter";
      if (row.type !== "row_hint" || row.source !== "uno_q" || row.payload.row_found !== true
        || !binding || typeof binding.deviceId !== "string"
        || typeof binding.bootId !== "string" || typeof binding.inspectionSessionId !== "string"
        || typeof rowEvidenceSource !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(rowEvidenceSource)
        || binding.visionSession !== row.session || !Number.isFinite(rowReceivedAt)
        || !Number.isFinite(nowMonotonicMs) || nowMonotonicMs < rowReceivedAt
        || !Number.isSafeInteger(maxRowAgeMs) || maxRowAgeMs <= 0
        || nowMonotonicMs - rowReceivedAt > maxRowAgeMs) {
        throw new Error("V3 capture row advisory is missing, mismatched, or stale on the receiver-monotonic clock.");
      }
      checkedRowEvidence = {
        message: row,
        binding: structuredClone(binding),
        receivedMonotonicMs: rowReceivedAt,
        verifiedAtMonotonicMs: nowMonotonicMs,
        evidenceSource: rowEvidenceSource,
        synthetic: rowEvidenceSource === "synthetic",
      };
    }
    const names = successful
      ? ["fields", "inspections", "stationaryCaptures", "v3ResultSequences"]
      : ["stationaryCaptures", "v3ResultSequences"];
    const tx = db.transaction(names, "readwrite");
    const done = transactionDone(tx);
    const abort = () => { try { tx.abort(); } catch { /* The transaction may have completed. */ } };
    if (signal?.aborted) abort();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      const captures = tx.objectStore("stationaryCaptures");
      const capture = await requestResult(captures.get(captureKey));
      if (!capture) await abortTransaction(tx, done, new Error("V3 capture request was not recorded."));
      if (capture.state !== "pending") {
        await done;
        return capture;
      }
      if (v3OriginKey(capture.origin) !== capture.captureKey) {
        await abortTransaction(tx, done, new Error("V3 capture origin changed after request start."));
      }
      if (checkedRowEvidence && (checkedRowEvidence.binding.deviceId !== capture.origin.device_id
        || checkedRowEvidence.binding.bootId !== capture.origin.boot_id
        || checkedRowEvidence.binding.inspectionSessionId !== capture.origin.inspection_session_id)) {
        await abortTransaction(tx, done, new Error("V3 row evidence does not match the durable capture origin."));
      }
      let record = null;
      let stationaryEvidence = null;
      if (successful) {
        const status = v3StatusEvidence(verifiedStatus, capture.origin, capture.offerMessage);
        const payload = status.payload;
        const field = await requestResult(tx.objectStore("fields").get(capture.fieldId));
        if (!field) await abortTransaction(tx, done, new Error("The field bound to this v3 capture is no longer available."));
        stationaryEvidence = {
          statusSeq: payload.status_seq,
          evidenceId: payload.stationary_evidence_id,
          sampledAtUptimeMs: payload.stationary_sampled_at_uptime_ms,
          statusMessage: status,
          evidenceSource,
          synthetic: stationaryEvidenceSynthetic,
          receivedMonotonicMs,
          verifiedAtMonotonicMs: nowMonotonicMs,
        };
        record = makeInspection({ field, photoBlob, now, id: opaqueId() });
        record.entryMode = "development-v3-capture";
        record.captureOrigin = structuredClone(capture.origin);
        record.captureStationaryEvidence = structuredClone(stationaryEvidence);
        if (checkedRowEvidence) record.captureRowEvidence = structuredClone(checkedRowEvidence);
        record.imageQuality = { state: "unassessed" };
      }
      const sequences = tx.objectStore("v3ResultSequences");
      const sequenceState = await requestResult(sequences.get(phoneSessionId)) ?? { sessionId: phoneSessionId, nextSeq: 0 };
      if (!Number.isSafeInteger(sequenceState.nextSeq) || sequenceState.nextSeq < 0 || sequenceState.nextSeq > 0xffffffff) {
        await abortTransaction(tx, done, new RangeError("V3 phone result sequence is exhausted."));
      }
      const seq = sequenceState.nextSeq;
      const payload = successful
        ? { origin: structuredClone(capture.origin), status: "captured", photo_id: record.id, stationary_status_seq: stationaryEvidence.statusSeq }
        : { origin: structuredClone(capture.origin), status: "failed", error_code: errorCode };
      const resultMessage = makeV3Message("capture_result", "phone", phoneSessionId, seq, sentUptimeMs, payload);
      sequenceState.nextSeq = seq + 1;
      sequences.put(sequenceState);
      const terminal = {
        ...capture,
        state: successful ? "captured" : "failed",
        completedAt: now,
        photoId: record?.id ?? null,
        errorCode: successful ? null : errorCode,
        stationaryEvidence,
        rowEvidence: checkedRowEvidence,
        resultMessage,
        transportState: "pending",
        transportError: null,
        receiptState: "pending",
        receiptMessage: null,
        receiptError: null,
      };
      if (signal?.aborted) await abortTransaction(tx, done, new Error("V3 capture was cancelled before its local transaction committed."));
      if (record) tx.objectStore("inspections").add(record);
      captures.put(terminal);
      await done;
      return terminal;
    } catch (error) {
      abort();
      try { await done; } catch { /* Preserve the first transaction error. */ }
      throw error;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
  }

  const store = {
    async createField(input) {
      const field = makeField(input);
      const tx = db.transaction(["fields"], "readwrite");
      tx.objectStore("fields").add(field);
      await transactionDone(tx);
      return field;
    },
    async listFields() {
      const tx = db.transaction(["fields"], "readonly");
      const result = await requestResult(tx.objectStore("fields").getAll());
      await transactionDone(tx);
      return result.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },
    async getField(id) {
      const tx = db.transaction(["fields"], "readonly");
      const result = await requestResult(tx.objectStore("fields").get(id));
      await transactionDone(tx);
      return result ?? null;
    },
    async getObservationDraft() {
      const tx = db.transaction(["observationDrafts"], "readonly");
      const result = await requestResult(tx.objectStore("observationDrafts").get("active"));
      await transactionDone(tx);
      return result ?? null;
    },
    async saveObservationDraft({ fieldId, photoBlob = null, note = "", gps = null, farmerReport = null, followUp = null, updatedAt = new Date().toISOString() } = {}) {
      if (typeof fieldId !== "string" || !fieldId) throw new TypeError("Choose a field before saving an observation draft.");
      if (typeof note !== "string" || note.length > 1200) throw new TypeError("Observation draft note is invalid.");
      if (photoBlob !== null && (!(photoBlob instanceof Blob) || photoBlob.type !== "image/jpeg" || photoBlob.size === 0)) {
        throw new TypeError("Observation draft photo must be a normalized JPEG.");
      }
      if (farmerReport !== null && (typeof farmerReport !== "object" || Array.isArray(farmerReport))) throw new TypeError("Observation draft notes are invalid.");
      if (followUp !== null && (typeof followUp !== "object" || Array.isArray(followUp))) throw new TypeError("Observation draft follow-up is invalid.");
      const validatedGps = validateGps(gps);
      const tx = db.transaction(["fields", "observationDrafts"], "readwrite");
      const done = transactionDone(tx);
      const field = await requestResult(tx.objectStore("fields").get(fieldId));
      if (!field) await abortTransaction(tx, done, new Error("The selected field is no longer available. Choose a field again."));
      const draft = {
        id: "active", fieldId, photoBlob, note, gps: validatedGps,
        farmerReport: farmerReport === null ? null : structuredClone(farmerReport),
        followUp: followUp === null ? null : structuredClone(followUp), updatedAt,
      };
      tx.objectStore("observationDrafts").put(draft);
      await done;
      return draft;
    },
    async deleteObservationDraft() {
      const tx = db.transaction(["observationDrafts"], "readwrite");
      tx.objectStore("observationDrafts").delete("active");
      await transactionDone(tx);
    },
    async createInspectionSession({ fieldId, adapterId, clientId = null, id = opaqueId(), now = new Date().toISOString() }) {
      if (typeof fieldId !== "string" || !fieldId) throw new TypeError("Choose a field before starting an inspection session.");
      if (typeof adapterId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(adapterId)) throw new TypeError("Inspection service id is invalid.");
      if (clientId !== null && !validRequestId(clientId)) throw new TypeError("Inspection client id is invalid.");
      const tx = db.transaction(["fields", "inspectionSessions"], "readwrite");
      const done = transactionDone(tx);
      const field = await requestResult(tx.objectStore("fields").get(fieldId));
      if (!field) {
        await abortTransaction(tx, done, new Error("The selected field is no longer available. Choose a field again."));
      }
      const session = {
        id, fieldId, adapterId, clientId, deviceId: null, deviceSessionId: null,
        state: "starting", startedAt: now, updatedAt: now, pausedAt: null, endedAt: null,
      };
      tx.objectStore("inspectionSessions").add(session);
      await done;
      return session;
    },
    async updateInspectionSession(id, { state: nextState, deviceId, deviceSessionId, now = new Date().toISOString() }) {
      if (!id || !["starting", "ready", "paused", "stopped", "failed", "interrupted"].includes(nextState)) {
        throw new TypeError("Inspection session update is invalid.");
      }
      if (deviceId !== undefined && deviceId !== null && !validRequestId(deviceId)) throw new TypeError("Inspection device id is invalid.");
      if (deviceSessionId !== undefined && deviceSessionId !== null && !validRequestId(deviceSessionId)) throw new TypeError("Device session id is invalid.");
      const tx = db.transaction(["inspectionSessions"], "readwrite");
      const done = transactionDone(tx);
      const sessions = tx.objectStore("inspectionSessions");
      const session = await requestResult(sessions.get(id));
      if (!session) {
        await abortTransaction(tx, done, new Error("Inspection session was not found."));
      }
      session.state = nextState;
      session.updatedAt = now;
      if (deviceId !== undefined) session.deviceId = deviceId;
      if (deviceSessionId !== undefined) session.deviceSessionId = deviceSessionId;
      if (nextState === "paused") session.pausedAt = now;
      if (["stopped", "failed", "interrupted"].includes(nextState)) session.endedAt = now;
      if (nextState === "ready") { session.pausedAt = null; session.endedAt = null; }
      sessions.put(session);
      await done;
      return session;
    },
    async getInspectionSession(id) {
      const tx = db.transaction(["inspectionSessions"], "readonly");
      const result = await requestResult(tx.objectStore("inspectionSessions").get(id));
      await transactionDone(tx);
      return result ?? null;
    },
    async listInspectionSessions(fieldId = null) {
      const tx = db.transaction(["inspectionSessions"], "readonly");
      const sessions = tx.objectStore("inspectionSessions");
      const result = fieldId === null
        ? await requestResult(sessions.getAll())
        : await requestResult(sessions.index("fieldId").getAll(fieldId));
      await transactionDone(tx);
      return result.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    },
    async interruptOpenSessions({ clientId = null, now = new Date().toISOString() } = {}) {
      if (clientId !== null && !validRequestId(clientId)) throw new TypeError("Inspection client id is invalid.");
      const tx = db.transaction(["inspectionSessions"], "readwrite");
      const done = transactionDone(tx);
      const sessions = tx.objectStore("inspectionSessions");
      const all = await requestResult(sessions.getAll());
      const interrupted = [];
      for (const session of all) {
        if (["starting", "ready", "paused"].includes(session.state) && (clientId === null || session.clientId === clientId)) {
          session.state = "interrupted";
          session.updatedAt = now;
          session.endedAt = now;
          sessions.put(session);
          interrupted.push(session);
        }
      }
      await done;
      return interrupted;
    },
    async saveInspection({ fieldId, photoBlob = null, note = "", gps = null, alleyIndex = null, distanceM = null, farmerReport = null, followUp = null, plantModelResult = null, consumeObservationDraft = false, now, id }) {
      const validatedGps = validateGps(gps);
      const position = validateInspectionPosition({ alleyIndex, distanceM });
      const tx = db.transaction(consumeObservationDraft ? ["fields", "inspections", "observationDrafts"] : ["fields", "inspections"], "readwrite");
      const fields = tx.objectStore("fields");
      const records = tx.objectStore("inspections");
      const field = await requestResult(fields.get(fieldId));
      if (!field) {
        tx.abort();
        throw new Error("The selected field is no longer available. Choose a field again.");
      }
      const record = makeInspection({ field, photoBlob, note, gps: validatedGps, ...position, farmerReport, followUp, plantModelResult, now, id });
      record.entryMode = "manual-phone";
      records.add(record);
      if (consumeObservationDraft) tx.objectStore("observationDrafts").delete("active");
      await transactionDone(tx);
      return record;
    },
    async beginCapture({ captureKey, requestId, deviceId, deviceSessionId, inspectionSessionId, fieldId, requestedAt = new Date().toISOString() }) {
      if (typeof captureKey !== "string" || !captureKey || captureKey.length > 512) throw new TypeError("Scoped capture identity is invalid.");
      if (!validRequestId(requestId)) throw new TypeError("Capture request id is invalid.");
      if (!validRequestId(deviceId) || !validRequestId(deviceSessionId) || !validRequestId(inspectionSessionId)) throw new TypeError("Capture origin identity is invalid.");
      if (captureKey !== JSON.stringify([deviceId, deviceSessionId, requestId])) throw new TypeError("Capture key does not match its origin identity.");
      if (typeof fieldId !== "string" || !fieldId) throw new TypeError("Capture field id is invalid.");
      const tx = db.transaction(["fields", "inspectionSessions", "captureEvents"], "readwrite");
      const done = transactionDone(tx);
      const captures = tx.objectStore("captureEvents");
      const existing = await requestResult(captures.get(captureKey));
      if (existing) {
        await done;
        return { capture: existing, created: false };
      }
      const session = await requestResult(tx.objectStore("inspectionSessions").get(inspectionSessionId));
      const field = await requestResult(tx.objectStore("fields").get(fieldId));
      if (!session || session.state !== "ready" || session.fieldId !== fieldId || session.deviceId !== deviceId || session.deviceSessionId !== deviceSessionId || !field) {
        await abortTransaction(tx, done, new Error("Capture request does not match a ready inspection session."));
      }
      const capture = {
        captureKey, requestId, deviceId, deviceSessionId, inspectionSessionId, fieldId,
        state: "pending", requestedAt, completedAt: null, photoId: null, errorCode: null,
        ackState: "pending", ackMessage: null, ackError: null, acknowledgedAt: null,
      };
      captures.add(capture);
      await done;
      return { capture, created: true };
    },
    async getCapture(captureKey) {
      if (typeof captureKey !== "string" || !captureKey || captureKey.length > 512) throw new TypeError("Scoped capture identity is invalid.");
      const tx = db.transaction(["captureEvents"], "readonly");
      const result = await requestResult(tx.objectStore("captureEvents").get(captureKey));
      await transactionDone(tx);
      return result ?? null;
    },
    async commitCapture({ captureKey, photoBlob, note = "", gps = null, alleyIndex = null, distanceM = null, now = new Date().toISOString() }) {
      if (typeof captureKey !== "string" || !captureKey || captureKey.length > 512) throw new TypeError("Scoped capture identity is invalid.");
      if (!(photoBlob instanceof Blob)) throw new TypeError("A captured photo is required.");
      const validatedGps = validateGps(gps);
      const position = validateInspectionPosition({ alleyIndex, distanceM });
      const tx = db.transaction(["fields", "inspections", "captureEvents"], "readwrite");
      const done = transactionDone(tx);
      const captures = tx.objectStore("captureEvents");
      const capture = await requestResult(captures.get(captureKey));
      if (!capture) {
        await abortTransaction(tx, done, new Error("Capture request was not recorded."));
      }
      if (capture.state !== "pending") {
        await done;
        return capture;
      }
      const field = capture.fieldId ? await requestResult(tx.objectStore("fields").get(capture.fieldId)) : null;
      if (!field) {
        await abortTransaction(tx, done, new Error("Choose an active field before saving a requested photo."));
      }
      const record = makeInspection({ field, photoBlob, note, gps: validatedGps, ...position, now, id: opaqueId() });
      record.entryMode = "development-simulator";
      record.captureRequestId = capture.requestId;
      record.captureKey = captureKey;
      record.deviceId = capture.deviceId;
      record.deviceSessionId = capture.deviceSessionId;
      record.inspectionSessionId = capture.inspectionSessionId;
      const completed = { ...capture, state: "captured", completedAt: now, photoId: record.id, errorCode: null };
      tx.objectStore("inspections").add(record);
      captures.put(completed);
      await done;
      return completed;
    },
    async failCapture({ captureKey, errorCode = "capture_failed", now = new Date().toISOString() }) {
      if (typeof captureKey !== "string" || !captureKey || captureKey.length > 512) throw new TypeError("Scoped capture identity is invalid.");
      if (typeof errorCode !== "string" || !/^[A-Za-z0-9_]{1,64}$/.test(errorCode)) throw new TypeError("Capture error code is invalid.");
      const tx = db.transaction(["captureEvents"], "readwrite");
      const done = transactionDone(tx);
      const captures = tx.objectStore("captureEvents");
      const capture = await requestResult(captures.get(captureKey));
      if (!capture) {
        await abortTransaction(tx, done, new Error("Capture request was not recorded."));
      }
      if (capture.state === "pending") {
        Object.assign(capture, { state: "failed", completedAt: now, errorCode });
        captures.put(capture);
      }
      await done;
      return capture;
    },
    async saveCaptureAcknowledgement({ captureKey, message, now = new Date().toISOString() }) {
      validateMessage(message);
      if (message.type !== "capture_result") throw new TypeError("A capture result acknowledgement is required.");
      const tx = db.transaction(["captureEvents"], "readwrite");
      const done = transactionDone(tx);
      const captures = tx.objectStore("captureEvents");
      const capture = await requestResult(captures.get(captureKey));
      if (!capture || !["captured", "failed"].includes(capture.state)) {
        await abortTransaction(tx, done, new Error("A terminal capture is required before saving its acknowledgement."));
      }
      const expectedStatus = capture.state === "captured" ? "captured" : "failed";
      const expectedValue = capture.state === "captured" ? capture.photoId : capture.errorCode;
      const actualValue = message.payload.status === "captured" ? message.payload.photo_id : message.payload.error_code;
      if (message.payload.request_id !== capture.requestId || message.payload.status !== expectedStatus || actualValue !== expectedValue) {
        await abortTransaction(tx, done, new Error("Acknowledgement does not match the saved capture result."));
      }
      capture.ackMessage ??= message;
      capture.ackState = "pending";
      capture.ackUpdatedAt = now;
      captures.put(capture);
      await done;
      return capture;
    },
    async markCaptureAcknowledged({ captureKey, now = new Date().toISOString() }) {
      return updateCaptureAck(db, captureKey, { ackState: "sent", ackError: null, acknowledgedAt: now, ackUpdatedAt: now });
    },
    async markCaptureAcknowledgementPending({ captureKey, error = "acknowledgement_unavailable", now = new Date().toISOString() }) {
      if (typeof error !== "string" || !/^[A-Za-z0-9_]{1,64}$/.test(error)) throw new TypeError("Acknowledgement error code is invalid.");
      return updateCaptureAck(db, captureKey, { ackState: "pending", ackError: error, ackUpdatedAt: now });
    },
    async listPendingAcknowledgements(fieldId = null) {
      const tx = db.transaction(["captureEvents"], "readonly");
      const all = await requestResult(tx.objectStore("captureEvents").getAll());
      await transactionDone(tx);
      return all.filter((capture) => capture.ackState === "pending" && ["captured", "failed"].includes(capture.state) && (fieldId === null || capture.fieldId === fieldId));
    },
    async beginStationaryCapture({ offerMessage, fieldId, ownerId, requestedAt = new Date().toISOString() }) {
      const offer = validateV3Message(offerMessage);
      if (offer.type !== "capture_offer") throw new TypeError("A validated v3 capture_offer is required.");
      if (typeof fieldId !== "string" || !fieldId) throw new TypeError("Choose a field before a stationary capture starts.");
      if (ownerId !== undefined && !validRequestId(ownerId)) throw new TypeError("V3 capture owner identity is invalid.");
      const origin = structuredClone(offer.payload.origin);
      const captureKey = v3OriginKey(origin);
      const tx = db.transaction(["fields", "stationaryCaptures"], "readwrite");
      const done = transactionDone(tx);
      const captures = tx.objectStore("stationaryCaptures");
      const existing = await requestResult(captures.get(captureKey));
      if (existing) {
        if (!sameV3Origin(existing.origin, origin)) await abortTransaction(tx, done, new Error("V3 capture identity collision detected."));
        await done;
        return { capture: existing, created: false };
      }
      const field = await requestResult(tx.objectStore("fields").get(fieldId));
      if (!field) await abortTransaction(tx, done, new Error("The field chosen for this v3 capture is no longer available."));
      const capture = {
        captureKey,
        origin,
        fieldId,
        ownerId: ownerId ?? null,
        offerMessage: structuredClone(offer),
        state: "pending",
        requestedAt,
        completedAt: null,
        photoId: null,
        errorCode: null,
        stationaryEvidence: null,
        resultMessage: null,
        transportState: "pending",
        transportError: null,
        receiptState: "pending",
        receiptMessage: null,
        receiptError: null,
      };
      captures.add(capture);
      await done;
      return { capture, created: true };
    },
    async getStationaryCapture(captureKey) {
      const tx = db.transaction(["stationaryCaptures"], "readonly");
      const capture = await requestResult(tx.objectStore("stationaryCaptures").get(captureKey));
      await transactionDone(tx);
      return capture ?? null;
    },
    async commitStationaryCapture({ captureKey, photoBlob, verifiedStatus, evidenceSource, stationaryEvidenceSynthetic, receivedMonotonicMs, nowMonotonicMs, maxStatusAgeMs, rowEvidence, maxRowAgeMs, phoneSessionId, sentUptimeMs, now, signal }) {
      return writeV3Terminal({ captureKey, phoneSessionId, sentUptimeMs, photoBlob, verifiedStatus, evidenceSource, stationaryEvidenceSynthetic, receivedMonotonicMs, nowMonotonicMs, maxStatusAgeMs, rowEvidence, maxRowAgeMs, now, signal });
    },
    async allocateV3PhoneSequence(phoneSessionId) {
      if (!validRequestId(phoneSessionId)) throw new TypeError("V3 phone session id is invalid.");
      const tx = db.transaction(["v3ResultSequences"], "readwrite");
      const done = transactionDone(tx);
      const sequences = tx.objectStore("v3ResultSequences");
      const state = await requestResult(sequences.get(phoneSessionId)) ?? { sessionId: phoneSessionId, nextSeq: 0 };
      if (!Number.isSafeInteger(state.nextSeq) || state.nextSeq < 0 || state.nextSeq > 0xffffffff) {
        await abortTransaction(tx, done, new RangeError("V3 phone sequence is exhausted."));
      }
      const sequence = state.nextSeq;
      state.nextSeq = sequence + 1;
      sequences.put(state);
      await done;
      return sequence;
    },
    async getOrCreateV3PhoneSessionId() {
      const tx = db.transaction(["v3ResultSequences"], "readwrite");
      const done = transactionDone(tx);
      const sequences = tx.objectStore("v3ResultSequences");
      const key = "__phone_session__";
      let record = await requestResult(sequences.get(key));
      if (!record || !validRequestId(record.phoneSessionId)) {
        record = { sessionId: key, phoneSessionId: `phone-${opaqueId()}` };
        sequences.put(record);
      }
      await done;
      return record.phoneSessionId;
    },
    async failStationaryCapture({ captureKey, errorCode = "capture_failed", phoneSessionId, sentUptimeMs, now }) {
      return writeV3Terminal({ captureKey, phoneSessionId, sentUptimeMs, errorCode, now });
    },
    async markStationaryResultDelivered({ captureKey, error = null, now = new Date().toISOString() }) {
      if (error !== null && (typeof error !== "string" || !/^[A-Za-z0-9_]{1,64}$/.test(error))) throw new TypeError("V3 transport error code is invalid.");
      const tx = db.transaction(["stationaryCaptures"], "readwrite");
      const done = transactionDone(tx);
      const captures = tx.objectStore("stationaryCaptures");
      const capture = await requestResult(captures.get(captureKey));
      if (!capture || !["captured", "failed"].includes(capture.state) || !capture.resultMessage) {
        await abortTransaction(tx, done, new Error("A durable terminal v3 result is required before delivery state can change."));
      }
      capture.transportState = error === null ? "delivered" : "pending";
      capture.transportError = error;
      capture.transportUpdatedAt = now;
      captures.put(capture);
      await done;
      return capture;
    },
    async saveStationaryCaptureReceipt({ captureKey, receiptMessage, receivedMonotonicMs, nowMonotonicMs, maxReceiptAgeMs, now = new Date().toISOString() }) {
      const receipt = validateV3Message(receiptMessage);
      if (receipt.type !== "capture_receipt") throw new TypeError("A validated v3 capture_receipt is required.");
      const tx = db.transaction(["stationaryCaptures"], "readwrite");
      const done = transactionDone(tx);
      const captures = tx.objectStore("stationaryCaptures");
      const capture = await requestResult(captures.get(captureKey));
      if (!capture || !capture.resultMessage) {
        await abortTransaction(tx, done, new Error("A saved v3 capture result is required before its receipt."));
      }
      const payload = receipt.payload;
      const correlated = sameV3Origin(payload.origin, capture.origin)
        && receipt.session === capture.origin.boot_id
        && payload.phone_result_session === capture.resultMessage.session
        && payload.phone_result_seq === capture.resultMessage.seq;
      const fresh = Number.isFinite(receivedMonotonicMs) && Number.isFinite(nowMonotonicMs)
        && Number.isSafeInteger(maxReceiptAgeMs) && maxReceiptAgeMs > 0
        && nowMonotonicMs >= receivedMonotonicMs && nowMonotonicMs - receivedMonotonicMs <= maxReceiptAgeMs;
      if (!correlated || !fresh) {
        await done;
        return { capture, correlated, fresh, saved: false };
      }
      if (!["pending", "accepted", "rejected"].includes(capture.receiptState)) {
        await abortTransaction(tx, done, new Error("V3 receipt state is invalid."));
      }
      if (capture.receiptState === "pending") {
        capture.receiptState = payload.status;
        capture.receiptMessage = structuredClone(receipt);
        capture.receiptError = payload.status === "rejected" ? payload.error_code : null;
        capture.receiptReceivedMonotonicMs = receivedMonotonicMs;
        capture.receiptUpdatedAt = now;
        captures.put(capture);
      }
      await done;
      return { capture, correlated: true, fresh: true, saved: true };
    },
    async listPendingStationaryCaptures(fieldId = null) {
      const tx = db.transaction(["stationaryCaptures"], "readonly");
      const all = await requestResult(tx.objectStore("stationaryCaptures").getAll());
      await transactionDone(tx);
      return all.filter((capture) => capture.receiptState === "pending"
        && ["captured", "failed"].includes(capture.state)
        && (fieldId === null || capture.fieldId === fieldId));
    },
    async listUnfinishedStationaryCaptures(ownerId = null) {
      const tx = db.transaction(["stationaryCaptures"], "readonly");
      const all = await requestResult(tx.objectStore("stationaryCaptures").getAll());
      await transactionDone(tx);
      return all.filter((capture) => capture.state === "pending" && (ownerId === null || capture.ownerId === ownerId));
    },
    async listInspections(fieldId = null) {
      const tx = db.transaction(["inspections"], "readonly");
      const records = tx.objectStore("inspections");
      const result = fieldId === null
        ? await requestResult(records.getAll())
        : await requestResult(records.index("fieldId").getAll(fieldId));
      await transactionDone(tx);
      return result.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
    async getInspection(id) {
      const tx = db.transaction(["inspections"], "readonly");
      const result = await requestResult(tx.objectStore("inspections").get(id));
      await transactionDone(tx);
      return result ?? null;
    },
    async updateReview(id, state, note = "", now = new Date().toISOString()) {
      const allowed = ["unreviewed", "check-plant", "follow-up", "resolved-by-farmer"];
      if (!allowed.includes(state)) throw new RangeError("Choose a listed review status.");
      const tx = db.transaction(["inspections"], "readwrite");
      const records = tx.objectStore("inspections");
      const record = await requestResult(records.get(id));
      if (!record) {
        tx.abort();
        throw new Error("That observation could not be found.");
      }
      record.review = { state, note: String(note).trim().slice(0, 600), updatedAt: now };
      records.put(record);
      await transactionDone(tx);
      return record;
    },
    async deleteInspection(id) {
      const tx = db.transaction(["inspections"], "readwrite");
      const records = tx.objectStore("inspections");
      const record = await requestResult(records.get(id));
      if (!record) { await transactionDone(tx); return false; }
      records.delete(id);
      await transactionDone(tx);
      return true;
    },
    close() { db.close(); },
  };
  return Object.freeze(store);
}

export async function deleteNotebookDatabase(dbName = DB_NAME) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.deleteDatabase(dbName);
    request.onsuccess = () => resolve();
    request.onerror = () => reject(request.error ?? new Error("Could not remove the temporary notebook database."));
    request.onblocked = () => reject(new Error("Close every notebook tab before removing this database."));
  });
}
