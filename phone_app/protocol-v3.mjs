// Additive strict JSON-Line validator for the GreenGuard v3 inspection contract.
// V2 remains in protocol.mjs and its shared fixtures are unchanged.

export const PROTOCOL_VERSION = 3;
export const MAX_LINE_BYTES = 4096;

const SOURCES = new Set(["esp32", "uno_q", "phone"]);
const MESSAGE_TYPES = new Set([
  "inspection_command", "device_status", "row_hint", "row_unavailable",
  "capture_offer", "capture_result", "capture_receipt", "image_analysis",
]);
const COMMANDS = new Set(["start", "pause", "resume", "stop"]);
const SESSION_STATES = new Set(["stopped", "active", "paused"]);
const MOTION_STATES = new Set(["unverified", "stopping", "stopped_settled"]);
const ANALYSIS_STATES = new Set(["suggestion", "unsupported_crop", "unavailable", "failed"]);
const ENVELOPE_KEYS = ["v", "type", "source", "session", "seq", "sent_uptime_ms", "payload"];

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

function onlyKeys(value, keys, label) {
  if (!isRecord(value) || Object.keys(value).some((key) => !keys.includes(key))) {
    throw new ProtocolError(`${label} has unrecognized fields`);
  }
}

function unsigned(value, bits, name) {
  if (typeof value === "bigint") {
    if (value < 0n || value > (1n << BigInt(bits)) - 1n) throw new ProtocolError(`${name} must be an unsigned ${bits}-bit integer`);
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
}

function optionalId(value, name) { if (value !== null) opaqueId(value, name); }

function origin(value) {
  exactKeys(value, ["device_id", "boot_id", "inspection_session_id", "request_id"], "capture origin");
  for (const key of ["device_id", "boot_id", "inspection_session_id", "request_id"]) opaqueId(value[key], key);
  return value;
}

export function validateMessage(message) {
  exactKeys(message, ENVELOPE_KEYS, "envelope");
  if (typeof message.v !== "number" || !Number.isInteger(message.v) || message.v !== PROTOCOL_VERSION) {
    throw new ProtocolError("unsupported protocol version");
  }
  if (typeof message.type !== "string" || !MESSAGE_TYPES.has(message.type)) throw new ProtocolError("unsupported message type");
  if (typeof message.source !== "string" || !SOURCES.has(message.source)) throw new ProtocolError("unsupported source");
  opaqueId(message.session, "session");
  unsigned(message.seq, 32, "seq");
  unsigned(message.sent_uptime_ms, 64, "sent_uptime_ms");
  if (!isRecord(message.payload)) throw new ProtocolError("payload must be an object");
  const payload = message.payload;
  const { type, source } = message;

  if (type === "inspection_command") {
    exactKeys(payload, ["command_id", "inspection_session_id", "command"], "inspection_command payload");
    if (source !== "phone") throw new ProtocolError("inspection_command requires phone source");
    opaqueId(payload.command_id, "command_id");
    opaqueId(payload.inspection_session_id, "inspection_session_id");
    if (typeof payload.command !== "string" || !COMMANDS.has(payload.command)) throw new ProtocolError("unsupported inspection command");
  } else if (type === "device_status") {
    const keys = [
      "device_id", "boot_id", "inspection_session_id", "last_command_id", "last_command_result",
      "last_command_error", "session_state", "motion_state", "status_seq", "stationary_evidence_id",
      "stationary_sampled_at_uptime_ms", "vision_device_id", "vision_boot_id", "motion_permission", "outputs_enabled",
    ];
    exactKeys(payload, keys, "device_status payload");
    if (source !== "esp32") throw new ProtocolError("device_status requires ESP32 source");
    opaqueId(payload.device_id, "device_id");
    opaqueId(payload.boot_id, "boot_id");
    if (message.session !== payload.boot_id) throw new ProtocolError("device_status session must equal boot_id");
    optionalId(payload.inspection_session_id, "inspection_session_id");
    optionalId(payload.last_command_id, "last_command_id");
    if (payload.last_command_id === null) {
      if (payload.last_command_result !== null || payload.last_command_error !== null) throw new ProtocolError("command result requires last_command_id");
    } else if (payload.last_command_result === "accepted") {
      if (payload.last_command_error !== null) throw new ProtocolError("accepted command cannot have an error");
    } else if (payload.last_command_result === "rejected") {
      if (typeof payload.last_command_error !== "string" || !["invalid_state", "session_mismatch"].includes(payload.last_command_error)) {
        throw new ProtocolError("rejected command requires a recognized error");
      }
    } else throw new ProtocolError("last_command_result must be accepted or rejected");
    if (typeof payload.session_state !== "string" || !SESSION_STATES.has(payload.session_state)) throw new ProtocolError("unsupported session_state");
    if (typeof payload.motion_state !== "string" || !MOTION_STATES.has(payload.motion_state)) throw new ProtocolError("unsupported motion_state");
    unsigned(payload.status_seq, 64, "status_seq");
    optionalId(payload.stationary_evidence_id, "stationary_evidence_id");
    if (payload.motion_state === "stopped_settled") {
      if (payload.stationary_evidence_id === null || payload.stationary_sampled_at_uptime_ms === null) {
        throw new ProtocolError("stopped_settled status requires fresh evidence identity and sample time");
      }
      unsigned(payload.stationary_sampled_at_uptime_ms, 64, "stationary_sampled_at_uptime_ms");
    } else if (payload.stationary_evidence_id !== null || payload.stationary_sampled_at_uptime_ms !== null) {
      throw new ProtocolError("stationary evidence is allowed only for stopped_settled status");
    }
    optionalId(payload.vision_device_id, "vision_device_id");
    optionalId(payload.vision_boot_id, "vision_boot_id");
    if ((payload.vision_device_id === null) !== (payload.vision_boot_id === null)) throw new ProtocolError("vision device and boot identity must be provided together");
    if (payload.motion_permission !== false || payload.outputs_enabled !== false) {
      throw new ProtocolError("v3 device status must keep motion permission false and outputs disabled");
    }
  } else if (type === "row_hint" || type === "row_unavailable") {
    if (source !== "uno_q") throw new ProtocolError(`${type} requires UNO Q source`);
    const base = ["device_id", "boot_id", "inspection_session_id", "frame_id"];
    exactKeys(payload, type === "row_hint" ? [...base, "row_found", "confidence", "error_norm"] : [...base, "reason"], `${type} payload`);
    for (const key of ["device_id", "boot_id", "inspection_session_id"]) opaqueId(payload[key], key);
    if (message.session !== payload.boot_id) throw new ProtocolError(`${type} session must equal boot_id`);
    unsigned(payload.frame_id, 64, "frame_id");
    if (type === "row_hint") {
      if (typeof payload.row_found !== "boolean") throw new ProtocolError("row_found must be boolean");
      const confidence = number(payload.confidence, "confidence");
      const error = number(payload.error_norm, "error_norm");
      if (confidence < 0 || confidence > 1 || error < -1 || error > 1) throw new ProtocolError("row guidance values are outside their allowed range");
    } else if (typeof payload.reason !== "string" || ![
      "camera_unavailable", "frame_unavailable", "model_unavailable", "ambiguous",
      "invalid_estimate", "camera_error", "model_error",
    ].includes(payload.reason)) throw new ProtocolError("unsupported row guidance unavailable reason");
  } else if (type === "capture_offer") {
    exactKeys(payload, ["origin", "status_seq", "stationary_evidence_id"], "capture_offer payload");
    if (source !== "esp32") throw new ProtocolError("capture_offer requires ESP32 source");
    const checkedOrigin = origin(payload.origin);
    if (message.session !== checkedOrigin.boot_id) throw new ProtocolError("capture_offer session must equal origin boot_id");
    unsigned(payload.status_seq, 64, "status_seq");
    opaqueId(payload.stationary_evidence_id, "stationary_evidence_id");
  } else if (type === "capture_result") {
    onlyKeys(payload, ["origin", "status", "photo_id", "error_code", "stationary_status_seq"], "capture_result payload");
    if (source !== "phone" || !(Object.hasOwn(payload, "origin") && Object.hasOwn(payload, "status"))) {
      throw new ProtocolError("capture_result requires phone source and recognized fields");
    }
    origin(payload.origin);
    if (payload.status === "captured") {
      if (!Object.hasOwn(payload, "photo_id") || !Object.hasOwn(payload, "stationary_status_seq") || Object.hasOwn(payload, "error_code")) {
        throw new ProtocolError("captured result requires saved photo and settled-status reference");
      }
      opaqueId(payload.photo_id, "photo_id");
      unsigned(payload.stationary_status_seq, 64, "stationary_status_seq");
    } else if (payload.status === "failed") {
      if (Object.hasOwn(payload, "photo_id") || Object.hasOwn(payload, "stationary_status_seq") || !Object.hasOwn(payload, "error_code")) {
        throw new ProtocolError("failed result requires error_code and cannot include photo or stationary evidence");
      }
      if (typeof payload.error_code !== "string" || !/^[A-Za-z0-9_]{1,64}$/.test(payload.error_code)) throw new ProtocolError("error_code must be a short opaque code");
    } else throw new ProtocolError("capture status must be captured or failed");
  } else if (type === "capture_receipt") {
    onlyKeys(payload, ["origin", "phone_result_session", "phone_result_seq", "status", "error_code"], "capture_receipt payload");
    if (source !== "esp32" || !["origin", "phone_result_session", "phone_result_seq", "status"].every((key) => Object.hasOwn(payload, key))) {
      throw new ProtocolError("capture_receipt requires ESP32 source and recognized fields");
    }
    const checkedOrigin = origin(payload.origin);
    if (message.session !== checkedOrigin.boot_id) throw new ProtocolError("capture_receipt session must equal origin boot_id");
    opaqueId(payload.phone_result_session, "phone_result_session");
    unsigned(payload.phone_result_seq, 32, "phone_result_seq");
    if (payload.status === "accepted") {
      if (Object.hasOwn(payload, "error_code")) throw new ProtocolError("accepted receipt cannot have an error");
    } else if (payload.status === "rejected") {
      if (typeof payload.error_code !== "string" || !/^[A-Za-z0-9_]{1,64}$/.test(payload.error_code)) throw new ProtocolError("rejected receipt requires a short opaque error code");
    } else throw new ProtocolError("receipt status must be accepted or rejected");
  } else if (type === "image_analysis") {
    onlyKeys(payload, ["origin", "status", "suggestions", "model_sha256"], "image_analysis payload");
    if (source !== "phone" || !["origin", "status", "suggestions"].every((key) => Object.hasOwn(payload, key))) {
      throw new ProtocolError("image_analysis requires phone source and recognized fields");
    }
    origin(payload.origin);
    if (typeof payload.status !== "string" || !ANALYSIS_STATES.has(payload.status)) throw new ProtocolError("unsupported image analysis status");
    if (!Array.isArray(payload.suggestions) || payload.suggestions.length > 8) throw new ProtocolError("suggestions must contain at most 8 whole-image scores");
    if ((payload.status === "suggestion") !== (payload.suggestions.length > 0)) throw new ProtocolError("only suggestion status may contain class scores");
    for (let index = 0; index < payload.suggestions.length; index++) {
      const item = payload.suggestions[index];
      exactKeys(item, ["label", "score"], `suggestion ${index}`);
      if (typeof item.label !== "string" || !/^[\x20-\x7E]{1,128}$/.test(item.label)) {
        throw new ProtocolError(`suggestion ${index} label must be bounded printable ASCII`);
      }
      const score = number(item.score, `suggestion ${index} score`);
      if (score < 0 || score > 1) throw new ProtocolError(`suggestion ${index} score must be in [0, 1]`);
    }
    if (Object.hasOwn(payload, "model_sha256") && (typeof payload.model_sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(payload.model_sha256))) {
      throw new ProtocolError("model_sha256 must be a 64-character hexadecimal SHA-256");
    }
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
      cursor.index++;
      whitespace();
      const result = {};
      const keys = new Set();
      if (text[cursor.index] === "}") { cursor.index++; return result; }
      while (cursor.index < text.length) {
        whitespace();
        if (text[cursor.index] !== '"') throw new ProtocolError("message is not valid JSON");
        const key = parseString(text, cursor);
        if (keys.has(key)) throw new ProtocolError(`duplicate JSON key: ${key}`);
        keys.add(key);
        whitespace();
        if (text[cursor.index++] !== ":") throw new ProtocolError("message is not valid JSON");
        Object.defineProperty(result, key, { value: value(), enumerable: true, writable: true, configurable: true });
        whitespace();
        const delimiter = text[cursor.index++];
        if (delimiter === "}") return result;
        if (delimiter !== ",") throw new ProtocolError("message is not valid JSON");
      }
      throw new ProtocolError("message is not valid JSON");
    }
    if (ch === "[") {
      cursor.index++;
      whitespace();
      const result = [];
      if (text[cursor.index] === "]") { cursor.index++; return result; }
      while (cursor.index < text.length) {
        result.push(value());
        whitespace();
        const delimiter = text[cursor.index++];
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
  const parsed = value();
  whitespace();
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
  const message = parseUniqueJson(text.trim());
  return validateMessage(message);
}

export function makeMessage(type, source, session, seq, sent_uptime_ms, payload) {
  return validateMessage({ v: PROTOCOL_VERSION, type, source, session, seq, sent_uptime_ms, payload });
}
