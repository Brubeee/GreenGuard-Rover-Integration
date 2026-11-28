// Separate strict JSON-Line validator for the GreenGuard v4 contract.
// This module defines a schema and receive guard only; it opens no transport.

export const PROTOCOL_VERSION = 4;
export const MAX_LINE_BYTES = 4096;
export const MAX_TTL_MS = 30000;

const SOURCES = new Set(["phone", "esp32", "uno_q"]);
const MESSAGE_TYPES = new Set([
  "capabilities", "session_request", "session_state", "row_observation",
  "row_unavailable", "stop_request", "stop_state", "capture_offer",
  "write_ack", "capture_result", "capture_receipt", "fault_report",
  "recovery_request", "recovery_state", "analysis_status",
]);
const FEATURES_BY_SOURCE = {
  phone: new Set(["capture_handshake", "advisory_analysis"]),
  esp32: new Set(["session_control", "stop_handshake", "capture_handshake", "fault_recovery"]),
  uno_q: new Set(["row_observation", "fault_recovery"]),
};
const ROW_UNAVAILABLE_REASONS = new Set([
  "camera_unavailable", "frame_unavailable", "model_unavailable", "ambiguous",
  "invalid_estimate", "camera_error", "model_error",
]);
const FAULT_CODES = new Set([
  "sensor_unavailable", "camera_unavailable", "protocol_error", "session_mismatch",
  "internal_error", "operator_stop", "link_loss",
]);
const ACK_ERRORS = new Set(["unsupported", "busy", "invalid", "storage_unavailable"]);
const CAPTURE_ERRORS = new Set([
  "permission_denied", "camera_unavailable", "storage_unavailable", "expired", "capture_failed",
]);
const RECEIPT_ERRORS = new Set(["duplicate", "invalid", "expired", "session_mismatch"]);
const REQUEST_TYPES = new Set(["session_request", "stop_request", "capture_offer", "recovery_request"]);
const ENVELOPE_KEYS = [
  "v", "type", "source", "device_id", "boot_id", "session_id", "seq",
  "correlation_id", "sent_uptime_ms", "expires_in_ms", "payload",
];

export class ProtocolError extends Error {
  constructor(message) { super(message); this.name = "ProtocolError"; }
}

function isRecord(value) { return value !== null && typeof value === "object" && !Array.isArray(value); }

function exactKeys(value, keys, label) {
  if (!isRecord(value)) throw new ProtocolError(`${label} must be an object`);
  const actual = Object.keys(value);
  if (actual.length !== keys.length || !keys.every((key) => Object.hasOwn(value, key))) {
    throw new ProtocolError(`${label} keys differ`);
  }
}

function exactKeysWithOptional(value, required, optional, label) {
  if (!isRecord(value)) throw new ProtocolError(`${label} must be an object`);
  const actual = Object.keys(value);
  if (!required.every((key) => Object.hasOwn(value, key))
      || actual.some((key) => !required.includes(key) && !optional.includes(key))) {
    throw new ProtocolError(`${label} keys differ`);
  }
}

function unsigned(value, bits, name) {
  if (typeof value === "bigint") {
    if (value < 0n || value > (1n << BigInt(bits)) - 1n) {
      throw new ProtocolError(`${name} must be an unsigned ${bits}-bit integer`);
    }
    return value;
  }
  if (!Number.isSafeInteger(value) || value < 0 || (bits < 53 && value > 2 ** bits - 1)) {
    throw new ProtocolError(`${name} must be an unsigned ${bits}-bit integer`);
  }
  return value;
}

function number(value, name) {
  if (typeof value === "bigint") value = Number(value);
  if (typeof value !== "number" || !Number.isFinite(value)) throw new ProtocolError(`${name} must be a finite number`);
  return value;
}

function opaqueId(value, name) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(value)) {
    throw new ProtocolError(`${name} must be an opaque identifier using letters, numbers, _ or -`);
  }
  return value;
}

function requireSession(message, kind) {
  if (message.session_id === null) throw new ProtocolError(`${kind} requires a session_id`);
}

function requireCorrelation(message, kind) {
  if (message.correlation_id === null) throw new ProtocolError(`${kind} requires a correlation_id`);
}

function shortCode(value, allowed, name) {
  if (typeof value !== "string" || !allowed.has(value)) throw new ProtocolError(`unsupported ${name}`);
}

function optionalCaptureMetadata(payload) {
  if (Object.hasOwn(payload, "alley_index")) unsigned(payload.alley_index, 32, "alley_index");
  if (Object.hasOwn(payload, "distance_m") && number(payload.distance_m, "distance_m") < 0) {
    throw new ProtocolError("distance_m must be non-negative");
  }
}

export function validateMessage(message) {
  exactKeys(message, ENVELOPE_KEYS, "envelope");
  if (typeof message.v !== "number" || !Number.isInteger(message.v) || message.v !== PROTOCOL_VERSION) {
    throw new ProtocolError("unsupported protocol version");
  }
  const { type, source, payload } = message;
  if (typeof type !== "string" || !MESSAGE_TYPES.has(type)) throw new ProtocolError("unsupported message type");
  if (typeof source !== "string" || !SOURCES.has(source)) throw new ProtocolError("unsupported source");
  opaqueId(message.device_id, "device_id");
  opaqueId(message.boot_id, "boot_id");
  if (message.session_id !== null) opaqueId(message.session_id, "session_id");
  if (message.correlation_id !== null) opaqueId(message.correlation_id, "correlation_id");
  unsigned(message.seq, 32, "seq");
  unsigned(message.sent_uptime_ms, 64, "sent_uptime_ms");
  const ttl = unsigned(message.expires_in_ms, 32, "expires_in_ms");
  if (ttl < 1 || ttl > MAX_TTL_MS) throw new ProtocolError(`expires_in_ms must be in [1, ${MAX_TTL_MS}]`);
  if (!isRecord(payload)) throw new ProtocolError("payload must be an object");

  if (type === "capabilities") {
    if (message.session_id !== null || message.correlation_id !== null) {
      throw new ProtocolError("capabilities requires null session_id and correlation_id");
    }
    exactKeys(payload, ["features"], "capabilities payload");
    if (!Array.isArray(payload.features) || payload.features.length > 8) throw new ProtocolError("features must contain at most 8 entries");
    if (payload.features.some((feature) => typeof feature !== "string" || !FEATURES_BY_SOURCE[source].has(feature))) {
      throw new ProtocolError("feature is not allowed for this source");
    }
    if (new Set(payload.features).size !== payload.features.length) throw new ProtocolError("features must be unique");
  } else if (type === "session_request") {
    requireSession(message, type); requireCorrelation(message, type);
    exactKeys(payload, ["action"], "session_request payload");
    if (source !== "phone") throw new ProtocolError("session_request requires phone source");
    shortCode(payload.action, new Set(["start", "pause", "resume"]), "session action");
  } else if (type === "session_state") {
    requireSession(message, type); requireCorrelation(message, type);
    exactKeys(payload, ["request_seq", "state", "state_seq"], "session_state payload");
    if (source !== "esp32") throw new ProtocolError("session_state requires ESP32 source");
    unsigned(payload.request_seq, 32, "request_seq"); unsigned(payload.state_seq, 32, "state_seq");
    shortCode(payload.state, new Set(["stopped", "active", "paused", "ended"]), "session state");
  } else if (type === "row_observation") {
    requireSession(message, type);
    if (source !== "uno_q" || message.correlation_id !== null) throw new ProtocolError("row_observation requires UNO Q source and null correlation_id");
    exactKeys(payload, ["frame_seq", "observed_at_uptime_ms", "row_found", "confidence", "error_norm"], "row_observation payload");
    unsigned(payload.frame_seq, 64, "frame_seq"); unsigned(payload.observed_at_uptime_ms, 64, "observed_at_uptime_ms");
    if (typeof payload.row_found !== "boolean") throw new ProtocolError("row_found must be boolean");
    const confidence = number(payload.confidence, "confidence"); const errorNorm = number(payload.error_norm, "error_norm");
    if (confidence < 0 || confidence > 1 || errorNorm < -1 || errorNorm > 1) {
      throw new ProtocolError("row observation values are outside their allowed range");
    }
  } else if (type === "row_unavailable") {
    requireSession(message, type);
    if (source !== "uno_q" || message.correlation_id !== null) throw new ProtocolError("row_unavailable requires UNO Q source and null correlation_id");
    exactKeys(payload, ["frame_seq", "reason"], "row_unavailable payload");
    unsigned(payload.frame_seq, 64, "frame_seq");
    shortCode(payload.reason, ROW_UNAVAILABLE_REASONS, "row unavailable reason");
  } else if (type === "stop_request") {
    requireSession(message, type); requireCorrelation(message, type);
    exactKeys(payload, ["reason"], "stop_request payload");
    if (source !== "phone") throw new ProtocolError("stop_request requires phone source");
    shortCode(payload.reason, new Set(["operator", "link_loss", "fault"]), "stop reason");
  } else if (type === "stop_state") {
    requireSession(message, type); requireCorrelation(message, type);
    exactKeys(payload, ["request_seq", "state", "state_seq", "motion_permission", "outputs_enabled"], "stop_state payload");
    if (source !== "esp32") throw new ProtocolError("stop_state requires ESP32 source");
    unsigned(payload.request_seq, 32, "request_seq"); unsigned(payload.state_seq, 32, "state_seq");
    shortCode(payload.state, new Set(["stop_latched", "not_confirmed"]), "stop state");
    if (payload.motion_permission !== false || payload.outputs_enabled !== false) {
      throw new ProtocolError("v4 stop_state must keep motion permission false and outputs disabled");
    }
  } else if (type === "capture_offer") {
    requireSession(message, type); requireCorrelation(message, type);
    exactKeysWithOptional(payload, ["capture_id", "reason"], ["alley_index", "distance_m"], "capture_offer payload");
    if (source !== "esp32") throw new ProtocolError("capture_offer requires ESP32 source");
    opaqueId(payload.capture_id, "capture_id");
    shortCode(payload.reason, new Set(["operator_request", "inspection_checkpoint", "fault_review"]), "capture reason");
    optionalCaptureMetadata(payload);
  } else if (type === "write_ack") {
    requireSession(message, type); requireCorrelation(message, type);
    exactKeys(payload, ["acknowledged_type", "acknowledged_seq", "disposition", "error_code"], "write_ack payload");
    const allowedTargets = source === "phone" ? new Set(["capture_offer"])
      : source === "esp32" ? new Set(["session_request", "stop_request", "capture_result", "recovery_request"])
        : new Set();
    if (typeof payload.acknowledged_type !== "string" || !allowedTargets.has(payload.acknowledged_type)) {
      throw new ProtocolError("write_ack source cannot acknowledge this message type");
    }
    unsigned(payload.acknowledged_seq, 32, "acknowledged_seq");
    shortCode(payload.disposition, new Set(["queued", "rejected"]), "write disposition");
    if (payload.disposition === "queued") {
      if (payload.error_code !== null) throw new ProtocolError("queued write_ack cannot include an error");
    } else shortCode(payload.error_code, ACK_ERRORS, "write acknowledgment error");
  } else if (type === "capture_result") {
    requireSession(message, type); requireCorrelation(message, type);
    exactKeysWithOptional(payload, ["offer_seq", "capture_id", "status", "photo_id", "error_code"], ["alley_index", "distance_m"], "capture_result payload");
    if (source !== "phone") throw new ProtocolError("capture_result requires phone source");
    unsigned(payload.offer_seq, 32, "offer_seq"); opaqueId(payload.capture_id, "capture_id");
    optionalCaptureMetadata(payload);
    shortCode(payload.status, new Set(["captured", "unavailable", "failed"]), "capture status");
    if (payload.status === "captured") {
      opaqueId(payload.photo_id, "photo_id");
      if (payload.error_code !== null) throw new ProtocolError("captured result cannot include an error");
    } else {
      if (payload.photo_id !== null) throw new ProtocolError("uncaptured result cannot include a photo_id");
      shortCode(payload.error_code, CAPTURE_ERRORS, "capture error");
    }
  } else if (type === "capture_receipt") {
    requireSession(message, type); requireCorrelation(message, type);
    exactKeys(payload, ["result_seq", "status", "error_code"], "capture_receipt payload");
    if (source !== "esp32") throw new ProtocolError("capture_receipt requires ESP32 source");
    unsigned(payload.result_seq, 32, "result_seq");
    shortCode(payload.status, new Set(["accepted", "rejected"]), "capture receipt status");
    if (payload.status === "accepted") {
      if (payload.error_code !== null) throw new ProtocolError("accepted capture_receipt cannot include an error");
    } else shortCode(payload.error_code, RECEIPT_ERRORS, "capture receipt error");
  } else if (type === "fault_report") {
    requireSession(message, type);
    if (!["esp32", "uno_q"].includes(source) || message.correlation_id !== null) {
      throw new ProtocolError("fault_report requires ESP32 or UNO Q source and null correlation_id");
    }
    exactKeys(payload, ["fault_id", "code", "severity"], "fault_report payload");
    opaqueId(payload.fault_id, "fault_id");
    shortCode(payload.code, FAULT_CODES, "fault code");
    shortCode(payload.severity, new Set(["advisory", "stop_required", "latched"]), "fault severity");
  } else if (type === "recovery_request") {
    requireSession(message, type); requireCorrelation(message, type);
    exactKeys(payload, ["fault_device_id", "fault_boot_id", "fault_id", "action"], "recovery_request payload");
    if (source !== "phone") throw new ProtocolError("recovery_request requires phone source");
    for (const key of ["fault_device_id", "fault_boot_id", "fault_id"]) opaqueId(payload[key], key);
    shortCode(payload.action, new Set(["acknowledge", "request_clear"]), "recovery action");
  } else if (type === "recovery_state") {
    requireSession(message, type); requireCorrelation(message, type);
    exactKeys(payload, ["fault_device_id", "fault_boot_id", "fault_id", "request_seq", "state", "state_seq"], "recovery_state payload");
    if (source !== "esp32") throw new ProtocolError("recovery_state requires ESP32 source");
    for (const key of ["fault_device_id", "fault_boot_id", "fault_id"]) opaqueId(payload[key], key);
    unsigned(payload.request_seq, 32, "request_seq"); unsigned(payload.state_seq, 32, "state_seq");
    shortCode(payload.state, new Set(["unresolved", "acknowledged", "clear_rejected", "cleared"]), "recovery state");
  } else if (type === "analysis_status") {
    requireSession(message, type); requireCorrelation(message, type);
    exactKeys(payload, ["capture_id", "status", "result_id"], "analysis_status payload");
    if (source !== "phone") throw new ProtocolError("analysis_status requires phone source");
    opaqueId(payload.capture_id, "capture_id");
    shortCode(payload.status, new Set(["pending", "review_required", "unavailable", "unsupported", "failed"]), "analysis status");
    if (payload.result_id !== null) opaqueId(payload.result_id, "result_id");
  }
  return message;
}

function parseString(text, cursor) {
  const start = cursor.index++;
  while (cursor.index < text.length) {
    const ch = text[cursor.index++];
    if (ch === "\\") {
      if (cursor.index >= text.length) throw new ProtocolError("message is not valid JSON");
      cursor.index++;
    } else if (ch === '"') {
      try { return JSON.parse(text.slice(start, cursor.index)); }
      catch { throw new ProtocolError("message is not valid JSON"); }
    } else if (ch.charCodeAt(0) < 0x20) throw new ProtocolError("message is not valid JSON");
  }
  throw new ProtocolError("message is not valid JSON");
}

function parseUniqueJson(text) {
  const cursor = { index: 0 };
  const whitespace = () => { while (/[\t\n\r ]/.test(text[cursor.index] ?? "")) cursor.index++; };
  function value() {
    whitespace();
    const ch = text[cursor.index];
    if (ch === '"') return parseString(text, cursor);
    if (ch === "{") {
      cursor.index++; whitespace();
      const result = {}; const keys = new Set();
      if (text[cursor.index] === "}") { cursor.index++; return result; }
      while (cursor.index < text.length) {
        whitespace();
        if (text[cursor.index] !== '"') throw new ProtocolError("message is not valid JSON");
        const key = parseString(text, cursor);
        if (keys.has(key)) throw new ProtocolError(`duplicate JSON key: ${key}`);
        keys.add(key); whitespace();
        if (text[cursor.index++] !== ":") throw new ProtocolError("message is not valid JSON");
        Object.defineProperty(result, key, { value: value(), enumerable: true, writable: true, configurable: true });
        whitespace(); const delimiter = text[cursor.index++];
        if (delimiter === "}") return result;
        if (delimiter !== ",") throw new ProtocolError("message is not valid JSON");
      }
      throw new ProtocolError("message is not valid JSON");
    }
    if (ch === "[") {
      cursor.index++; whitespace(); const result = [];
      if (text[cursor.index] === "]") { cursor.index++; return result; }
      while (cursor.index < text.length) {
        result.push(value()); whitespace(); const delimiter = text[cursor.index++];
        if (delimiter === "]") return result;
        if (delimiter !== ",") throw new ProtocolError("message is not valid JSON");
      }
      throw new ProtocolError("message is not valid JSON");
    }
    const start = cursor.index;
    while (cursor.index < text.length && !/[\t\n\r ,\]}]/.test(text[cursor.index])) cursor.index++;
    if (start === cursor.index) throw new ProtocolError("message is not valid JSON");
    const token = text.slice(start, cursor.index);
    let parsed;
    try { parsed = JSON.parse(token); }
    catch { throw new ProtocolError("message is not valid JSON"); }
    if (typeof parsed === "number" && Number.isInteger(parsed) && !Number.isSafeInteger(parsed)) {
      try { return BigInt(token); } catch { return parsed; }
    }
    return parsed;
  }
  const parsed = value(); whitespace();
  if (cursor.index !== text.length) throw new ProtocolError("message is not valid JSON");
  return parsed;
}

function serializeJson(value) {
  if (typeof value === "bigint") return value.toString(10);
  if (value === null || typeof value !== "object") {
    const encoded = JSON.stringify(value);
    if (encoded === undefined) throw new ProtocolError("message contains a value that JSON cannot encode");
    return encoded;
  }
  if (Array.isArray(value)) return `[${value.map(serializeJson).join(",")}]`;
  return `{${Object.keys(value).map((key) => `${JSON.stringify(key)}:${serializeJson(value[key])}`).join(",")}}`;
}

export function encodeLine(message) {
  const line = `${serializeJson(validateMessage(message))}\n`;
  if (new TextEncoder().encode(line).byteLength > MAX_LINE_BYTES) throw new ProtocolError("encoded message exceeds maximum line size");
  return line;
}

export function decodeLine(raw) {
  let text;
  if (typeof raw === "string") text = raw;
  else if (raw instanceof Uint8Array) {
    if (raw.byteLength > MAX_LINE_BYTES) throw new ProtocolError("input must be bytes within maximum line size");
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(raw); }
    catch { throw new ProtocolError("message is not valid UTF-8 JSON"); }
  } else throw new ProtocolError("input must be UTF-8 text or bytes within maximum line size");
  if (new TextEncoder().encode(text).byteLength > MAX_LINE_BYTES) throw new ProtocolError("input must be bytes within maximum line size");
  return validateMessage(parseUniqueJson(text.trim()));
}

export function makeMessage(type, source, device_id, boot_id, session_id, seq, correlation_id, sent_uptime_ms, expires_in_ms, payload) {
  return validateMessage({
    v: PROTOCOL_VERSION, type, source, device_id, boot_id, session_id, seq,
    correlation_id, sent_uptime_ms, expires_in_ms, payload,
  });
}

export class ProtocolGuard {
  #lastSeq = new Map();
  #seenRequests = new Set();

  accept(message, { age_ms = 0, expected_correlation_id = null, expected_session_id = null } = {}) {
    const checked = validateMessage(message);
    if (!Number.isSafeInteger(age_ms) || age_ms < 0) throw new ProtocolError("age_ms must be a non-negative integer from the receiver monotonic clock");
    if (age_ms > checked.expires_in_ms) throw new ProtocolError("message is stale at the receiver");
    if (expected_correlation_id !== null) {
      opaqueId(expected_correlation_id, "expected_correlation_id");
      if (checked.correlation_id !== expected_correlation_id) throw new ProtocolError("message correlation does not match the pending operation");
    }
    if (expected_session_id !== null) {
      opaqueId(expected_session_id, "expected_session_id");
      if (checked.session_id !== expected_session_id) throw new ProtocolError("message session does not match the pending operation");
    }
    const sender = `${checked.source}\u001f${checked.device_id}\u001f${checked.boot_id}`;
    const previous = this.#lastSeq.get(sender);
    if (previous !== undefined && checked.seq <= previous) throw new ProtocolError("message sequence is replayed or out of order");
    const requestKey = `${sender}\u001f${checked.session_id ?? ""}\u001f${checked.correlation_id ?? ""}`;
    if (REQUEST_TYPES.has(checked.type) && this.#seenRequests.has(requestKey)) {
      throw new ProtocolError("request correlation_id has already been used");
    }
    this.#lastSeq.set(sender, checked.seq);
    if (REQUEST_TYPES.has(checked.type)) this.#seenRequests.add(requestKey);
    return checked;
  }
}
