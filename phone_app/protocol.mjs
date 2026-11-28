export const PROTOCOL_VERSION = 2;
export const MAX_LINE_BYTES = 4096;

const SOURCES = new Set(["esp32", "uno_q", "phone"]);
const MESSAGE_TYPES = new Set([
  "hello", "heartbeat", "row_hint", "row_unavailable", "capture_request", "capture_result", "image_analysis",
]);

export class ProtocolError extends Error {
  constructor(message) { super(message); this.name = "ProtocolError"; }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value, keys) {
  const actual = Object.keys(value);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function hasOnlyKeys(value, keys) {
  return Object.keys(value).every((key) => keys.includes(key));
}

function unsigned(value, bits) {
  if (typeof value === "bigint") {
    return value >= 0n && value <= (1n << BigInt(bits)) - 1n;
  }
  if (!Number.isSafeInteger(value) || value < 0) return false;
  if (bits < 53) return value <= 2 ** bits - 1;
  return true;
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

function parseString(text, cursor) {
  const start = cursor.index;
  cursor.index++;
  while (cursor.index < text.length) {
    const ch = text[cursor.index++];
    if (ch === "\\") {
      if (cursor.index >= text.length) throw new ProtocolError("message is not valid JSON");
      cursor.index++;
    } else if (ch === '"') {
      try { return JSON.parse(text.slice(start, cursor.index)); }
      catch { throw new ProtocolError("message is not valid JSON"); }
    } else if (ch.charCodeAt(0) < 0x20) {
      throw new ProtocolError("message is not valid JSON");
    }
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
      try { return BigInt(token); }
      catch { return parsed; }
    }
    return parsed;
  }

  const result = value();
  whitespace();
  if (cursor.index !== text.length) throw new ProtocolError("message is not valid JSON");
  return result;
}

export function validateMessage(message) {
  if (!isRecord(message)) throw new ProtocolError("message must be a JSON object");
  const envelope = ["v", "type", "source", "session", "seq", "sent_uptime_ms", "payload"];
  if (!exactKeys(message, envelope)) throw new ProtocolError("envelope keys differ");
  if (typeof message.v !== "number" || !Number.isInteger(message.v) || message.v !== PROTOCOL_VERSION) {
    throw new ProtocolError("unsupported protocol version");
  }
  if (typeof message.type !== "string") throw new ProtocolError("type must be a string");
  if (typeof message.source !== "string") throw new ProtocolError("source must be a string");
  if (!MESSAGE_TYPES.has(message.type)) throw new ProtocolError("unsupported message type");
  if (!SOURCES.has(message.source)) throw new ProtocolError("unsupported source");
  if (typeof message.session !== "string" || [...message.session].length < 1 || [...message.session].length > 64) {
    throw new ProtocolError("session must be a non-empty string of at most 64 characters");
  }
  if (!unsigned(message.seq, 32)) throw new ProtocolError("seq must be an unsigned 32-bit integer");
  if (!unsigned(message.sent_uptime_ms, 64)) throw new ProtocolError("sent_uptime_ms must be a non-negative integer within 64-bit range");
  const payload = message.payload;
  if (!isRecord(payload)) throw new ProtocolError("payload must be an object");

  const { type, source } = message;
  if (type === "heartbeat") {
    if (!["uno_q", "phone"].includes(source) || Object.keys(payload).length !== 0) {
      throw new ProtocolError("heartbeat requires UNO Q or phone source and an empty payload");
    }
  } else if (type === "hello") {
    if (!exactKeys(payload, ["capabilities"]) || !Array.isArray(payload.capabilities) || !payload.capabilities.every((item) => typeof item === "string")) {
      throw new ProtocolError("hello payload requires a capabilities list of strings");
    }
  } else if (type === "row_hint") {
    if (source !== "uno_q" || !exactKeys(payload, ["frame_id", "row_found", "confidence", "error_norm"])) {
      throw new ProtocolError("row_hint requires UNO Q and frame_id/row_found/confidence/error_norm");
    }
    if (!unsigned(payload.frame_id, 64)) throw new ProtocolError("frame_id must be a non-negative integer within 64-bit range");
    if (typeof payload.row_found !== "boolean") throw new ProtocolError("row_found must be boolean");
    const confidence = number(payload.confidence, "confidence");
    const error = number(payload.error_norm, "error_norm");
    if (confidence < 0 || confidence > 1) throw new ProtocolError("confidence must be in [0, 1]");
    if (error < -1 || error > 1) throw new ProtocolError("error_norm must be in [-1, 1]");
  } else if (type === "row_unavailable") {
    if (source !== "uno_q" || !exactKeys(payload, ["frame_id", "reason"])) {
      throw new ProtocolError("row_unavailable requires UNO Q and frame_id/reason");
    }
    if (!unsigned(payload.frame_id, 64)) throw new ProtocolError("frame_id must be a non-negative integer within 64-bit range");
    if (typeof payload.reason !== "string" || !["camera_unavailable", "frame_unavailable", "model_unavailable", "ambiguous", "invalid_estimate", "camera_error", "model_error"].includes(payload.reason)) {
      throw new ProtocolError("unsupported row guidance unavailable reason");
    }
  } else if (type === "capture_request") {
    if (source !== "esp32" || !exactKeys(payload, ["request_id", "distance_m", "alley_index"])) {
      throw new ProtocolError("capture_request requires ESP32 and request_id/distance_m/alley_index");
    }
    opaqueId(payload.request_id, "request_id");
    if (number(payload.distance_m, "distance_m") < 0) throw new ProtocolError("distance_m must be non-negative");
    if (!unsigned(payload.alley_index, 32)) throw new ProtocolError("alley_index must be an unsigned 32-bit integer");
  } else if (type === "capture_result") {
    if (source !== "phone" || !hasOnlyKeys(payload, ["request_id", "status", "photo_id", "gps", "error_code"])) {
      throw new ProtocolError("capture_result requires phone source and recognized fields");
    }
    if (!(Object.hasOwn(payload, "request_id") && Object.hasOwn(payload, "status"))) {
      throw new ProtocolError("capture_result requires request_id/status");
    }
    opaqueId(payload.request_id, "request_id");
    if (typeof payload.status !== "string" || !["captured", "failed"].includes(payload.status)) {
      throw new ProtocolError("capture status must be captured or failed");
    }
    if (payload.status === "captured") {
      if (!Object.hasOwn(payload, "photo_id")) throw new ProtocolError("captured result requires a saved photo_id");
      opaqueId(payload.photo_id, "photo_id");
      if (Object.hasOwn(payload, "error_code")) throw new ProtocolError("captured result cannot include an error_code");
    } else {
      if (Object.hasOwn(payload, "photo_id") || Object.hasOwn(payload, "gps")) throw new ProtocolError("failed capture cannot include photo_id or GPS");
      if (Object.hasOwn(payload, "error_code") && (typeof payload.error_code !== "string" || !/^[A-Za-z0-9_]{1,64}$/.test(payload.error_code))) {
        throw new ProtocolError("error_code must be a short opaque code");
      }
    }
    if (Object.hasOwn(payload, "gps")) {
      const gps = payload.gps;
      if (!isRecord(gps) || !exactKeys(gps, ["lat_deg", "lon_deg", "accuracy_m"])) throw new ProtocolError("gps requires lat_deg/lon_deg/accuracy_m");
      const lat = number(gps.lat_deg, "lat_deg");
      const lon = number(gps.lon_deg, "lon_deg");
      const accuracy = number(gps.accuracy_m, "accuracy_m");
      if (lat < -90 || lat > 90 || lon < -180 || lon > 180 || accuracy < 0) throw new ProtocolError("GPS values are outside valid bounds");
    }
  } else if (type === "image_analysis") {
    if (source !== "phone" || !hasOnlyKeys(payload, ["request_id", "status", "suggestions", "model_sha256"])) {
      throw new ProtocolError("image_analysis requires phone source and recognized fields");
    }
    if (!(Object.hasOwn(payload, "request_id") && Object.hasOwn(payload, "status") && Object.hasOwn(payload, "suggestions"))) {
      throw new ProtocolError("image_analysis requires request_id/status/suggestions");
    }
    opaqueId(payload.request_id, "request_id");
    if (typeof payload.status !== "string" || !["suggestion", "unsupported_crop", "unavailable", "failed"].includes(payload.status)) {
      throw new ProtocolError("unsupported image analysis status");
    }
    const suggestions = payload.suggestions;
    if (!Array.isArray(suggestions) || suggestions.length > 8) throw new ProtocolError("suggestions must be a list of at most 8 whole-image class scores");
    if (payload.status === "suggestion" && suggestions.length === 0) throw new ProtocolError("suggestion status requires at least one whole-image class score");
    if (payload.status !== "suggestion" && suggestions.length !== 0) throw new ProtocolError("unavailable analysis statuses must not include class scores");
    for (let i = 0; i < suggestions.length; i++) {
      const suggestion = suggestions[i];
      if (!isRecord(suggestion) || !exactKeys(suggestion, ["label", "score"])) throw new ProtocolError(`suggestion ${i} requires label/score; boxes are not supported`);
      if (typeof suggestion.label !== "string" || suggestion.label.length < 1 || suggestion.label.length > 128 || /[\u0000-\u001f\u007f-\u009f]/.test(suggestion.label)) {
        throw new ProtocolError(`suggestion ${i} label must be printable and bounded`);
      }
      const score = number(suggestion.score, `suggestion ${i} score`);
      if (score < 0 || score > 1) throw new ProtocolError(`suggestion ${i} score must be in [0, 1]`);
    }
    if (Object.hasOwn(payload, "model_sha256") && (typeof payload.model_sha256 !== "string" || !/^[0-9a-fA-F]{64}$/.test(payload.model_sha256))) {
      throw new ProtocolError("model_sha256 must be a 64-character hexadecimal SHA-256");
    }
  }
  return message;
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
  const validated = validateMessage(message);
  const line = `${serializeJson(validated)}\n`;
  if (new TextEncoder().encode(line).byteLength > MAX_LINE_BYTES) throw new ProtocolError("encoded message exceeds maximum line size");
  return line;
}

export function makeMessage(type, source, session, seq, sent_uptime_ms, payload) {
  return validateMessage({ v: PROTOCOL_VERSION, type, source, session, seq, sent_uptime_ms, payload });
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
  text = text.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "");
  let message;
  try { message = parseUniqueJson(text); }
  catch (error) {
    if (error instanceof ProtocolError) throw error;
    throw new ProtocolError("message is not valid UTF-8 JSON");
  }
  return validateMessage(message);
}
