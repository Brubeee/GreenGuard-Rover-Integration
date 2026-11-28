import { defaultInferenceProvider, FIELD_CROPS, LocalPlantClassifierProvider, MODEL_CLASSES, plantForId } from "./model-provider.mjs";

export const CROPS = FIELD_CROPS;
export const REVIEW_STATES = Object.freeze(["unreviewed", "check-plant", "follow-up", "resolved-by-farmer"]);
export const PLANT_PARTS = Object.freeze(["leaf", "stem", "grain_head", "whole_plant", "root", "other", "unsure"]);
export const OBSERVED_SIGNS = Object.freeze(["color_change", "spots", "wilting", "holes", "curling", "stem_damage", "other", "none", "unsure"]);
export const OBSERVATION_CONFIDENCE = Object.freeze(["clear", "somewhat", "uncertain"]);
export const FOLLOW_UP_ACTIONS = Object.freeze(["recheck", "ask_worker", "compare_plants", "decide_later"]);

export function opaqueId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function validateGps(gps) {
  if (gps === null || gps === undefined) return null;
  if (typeof gps !== "object" || Array.isArray(gps)) throw new TypeError("Location must be an optional location object.");
  const { latitude, longitude, accuracy } = gps;
  if (![latitude, longitude, accuracy].every((n) => typeof n === "number" && Number.isFinite(n))) {
    throw new TypeError("Location coordinates and accuracy must be finite numbers.");
  }
  if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180 || accuracy < 0 || accuracy > 100000) {
    throw new RangeError("Location is outside the accepted range.");
  }
  return { latitude, longitude, accuracy };
}

export function validateInspectionPosition({ alleyIndex = null, distanceM = null } = {}) {
  if (alleyIndex !== null && alleyIndex !== undefined
    && (!Number.isSafeInteger(alleyIndex) || alleyIndex < 0 || alleyIndex > 0xffffffff)) {
    throw new RangeError("Alley index must be an optional unsigned 32-bit integer.");
  }
  if (distanceM !== null && distanceM !== undefined
    && (typeof distanceM !== "number" || !Number.isFinite(distanceM) || distanceM < 0)) {
    throw new RangeError("Encoder distance must be an optional finite non-negative number of metres.");
  }
  return {
    alleyIndex: alleyIndex ?? null,
    distanceM: distanceM ?? null,
  };
}

export function validateFarmerReport(report) {
  if (report === null || report === undefined) return null;
  if (typeof report !== "object" || Array.isArray(report)) throw new TypeError("Farmer notes must be a structured observation object.");
  const plantPart = report.plantPart ?? null;
  if (plantPart !== null && !PLANT_PARTS.includes(plantPart)) throw new RangeError("Choose a listed plant part.");
  if (!Array.isArray(report.signs) || report.signs.some((sign) => typeof sign !== "string" || !OBSERVED_SIGNS.includes(sign))) {
    throw new RangeError("Choose only listed visible signs.");
  }
  if (new Set(report.signs).size !== report.signs.length) throw new RangeError("A visible sign can be chosen only once.");
  if ((report.signs.includes("none") || report.signs.includes("unsure")) && report.signs.length > 1) {
    throw new RangeError("‘None noticed’ and ‘not sure’ cannot be combined with another sign.");
  }
  const otherSign = String(report.otherSign ?? "").trim().slice(0, 240);
  if (otherSign && !report.signs.includes("other")) throw new TypeError("Choose ‘Other signs’ before adding its description.");
  const confidence = report.confidence ?? null;
  if (confidence !== null && !OBSERVATION_CONFIDENCE.includes(confidence)) throw new RangeError("Choose a listed confidence level.");
  return { plantPart, signs: [...report.signs], otherSign, confidence };
}

export function validateFollowUp(followUp) {
  if (followUp === null || followUp === undefined) return null;
  if (typeof followUp !== "object" || Array.isArray(followUp)) throw new TypeError("Follow-up must be an optional plan object.");
  let { action = null, dueDate = null } = followUp;
  if (action === "") action = null;
  if (dueDate === "") dueDate = null;
  if (action !== null && !FOLLOW_UP_ACTIONS.includes(action)) throw new RangeError("Choose a listed follow-up action.");
  if (dueDate !== null) {
    if (typeof dueDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) throw new TypeError("Follow-up date must use YYYY-MM-DD.");
    const [year, month, day] = dueDate.split("-").map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) throw new RangeError("Follow-up date is not a valid calendar date.");
  }
  if (action === null && dueDate === null) return null;
  return { action: action ?? "decide_later", dueDate };
}

export function analysisBoundary(crop) {
  if (["maize", "wheat", "paddy"].includes(crop)) return defaultInferenceProvider.describeCrop(crop);
  return new LocalPlantClassifierProvider().describeCrop(crop);
}

function validatePlantModelResult(result, crop) {
  if (result === null || result === undefined) return null;
  if (!result || typeof result !== "object" || Array.isArray(result)) throw new TypeError("Plant model result must be an optional result object.");
  const plant = plantForId(crop);
  const classIndex = result.classIndex;
  const classInfo = Number.isSafeInteger(classIndex) ? MODEL_CLASSES[classIndex] : null;
  if (!plant || result.version !== 1 || result.task !== "whole-image-classification"
      || result.plantId !== crop || classInfo?.plant !== crop) {
    throw new TypeError("Plant model result must belong to the plant selected for this field.");
  }
  if (typeof result.confidence !== "number" || !Number.isFinite(result.confidence) || result.confidence < 0 || result.confidence > 1
      || typeof result.selectedPlantProbability !== "number" || !Number.isFinite(result.selectedPlantProbability)
      || result.selectedPlantProbability < 0 || result.selectedPlantProbability > 1) {
    throw new RangeError("Plant model scores must be probabilities from 0 to 1.");
  }
  if (typeof result.artifactSha256 !== "string" || !/^[0-9a-f]{64}$/.test(result.artifactSha256)
      || typeof result.createdAt !== "string" || !Number.isFinite(Date.parse(result.createdAt))) {
    throw new TypeError("Plant model provenance is invalid.");
  }
  return {
    version: 1,
    sourceModel: "best.pt",
    artifactSha256: result.artifactSha256,
    task: "whole-image-classification",
    plantId: plant.id,
    plantLabel: plant.label,
    classIndex,
    classLabel: classInfo.label,
    confidence: result.confidence,
    selectedPlantProbability: result.selectedPlantProbability,
    createdAt: result.createdAt,
  };
}

export function makeField({ name, crop, now = new Date().toISOString(), id = opaqueId() }) {
  const cleanName = String(name ?? "").trim();
  if (!cleanName || cleanName.length > 60) throw new TypeError("Enter a field name from 1 to 60 characters.");
  if (!CROPS.includes(crop)) throw new RangeError("Choose a plant listed by the GreenGuard phone app.");
  return { id, name: cleanName, crop, createdAt: now };
}

export function makeInspection({ field, photoBlob = null, note = "", gps = null, alleyIndex = null, distanceM = null, farmerReport = null, followUp = null, plantModelResult = null, now = new Date().toISOString(), id = opaqueId() }) {
  if (!field?.id || !CROPS.includes(field.crop)) throw new TypeError("Choose a valid field first.");
  if (photoBlob !== null && !(photoBlob instanceof Blob)) throw new TypeError("Photo must be a local image blob.");
  const cleanNote = String(note ?? "").trim().slice(0, 1200);
  const cleanFarmerReport = validateFarmerReport(farmerReport);
  const cleanFollowUp = validateFollowUp(followUp);
  const cleanPlantModelResult = validatePlantModelResult(plantModelResult, field.crop);
  if (!cleanNote && !photoBlob && !cleanFarmerReport?.signs.length) throw new TypeError("Add a photo, a note, or a visible sign before saving.");
  const inspectionPosition = validateInspectionPosition({ alleyIndex, distanceM });
  const photoName = photoBlob ? `photo-${id}.jpg` : null;
  const record = {
    id,
    fieldId: field.id,
    fieldName: String(field.name),
    crop: field.crop,
    capturedAt: now,
    createdAt: now,
    photoName,
    photoBlob,
    note: cleanNote,
    gps: validateGps(gps),
    farmerReport: cleanFarmerReport,
    followUp: cleanFollowUp,
    ...inspectionPosition,
    analysis: analysisBoundary(field.crop),
    review: { state: "unreviewed", note: "", updatedAt: null },
  };
  if (cleanPlantModelResult) record.plantModelResult = cleanPlantModelResult;
  return record;
}

export function publicInspection(record) {
  const { photoBlob: _ignored, ...safe } = record;
  safe.alleyIndex ??= null;
  safe.distanceM ??= null;
  safe.farmerReport ??= null;
  safe.followUp ??= null;
  safe.entryMode ??= safe.captureOrigin ? "development-v3-capture" : safe.captureRequestId ? "development-simulator" : "manual-phone";
  return structuredClone(safe);
}

function spreadsheetSafe(value) {
  const s = String(value ?? "");
  return /^[\s\u0000-\u001f]*[=+@-]/.test(s) ? `'${s}` : s;
}

function csvCell(value) {
  const s = spreadsheetSafe(value);
  return `"${s.replaceAll('"', '""')}"`;
}

export function recordsToCsv(records) {
  const rows = [
    ["id", "field", "crop", "captured_at", "created_at", "photo", "note", "plant_part", "observed_signs", "other_sign_note", "observation_confidence", "follow_up_action", "follow_up_date", "entry_mode", "analysis_status", "analysis_detail", "model_task", "model_plant", "model_class", "model_confidence", "model_selected_plant_probability", "latitude", "longitude", "accuracy_m", "alley_index", "distance_m", "review_status", "review_note", "review_updated_at", "capture_origin_device_id", "capture_origin_boot_id", "capture_origin_inspection_session_id", "capture_origin_request_id", "capture_evidence_source", "capture_evidence_synthetic", "capture_evidence_id", "capture_status_seq", "capture_sampled_at_uptime_ms", "capture_delivery_state", "capture_receipt_state"],
    ...records.map((r) => [r.id, r.fieldName, r.crop, r.capturedAt ?? r.createdAt, r.createdAt, r.photoName ?? "", r.note, r.farmerReport?.plantPart ?? "", (r.farmerReport?.signs ?? []).join(";"), r.farmerReport?.otherSign ?? "", r.farmerReport?.confidence ?? "", r.followUp?.action ?? "", r.followUp?.dueDate ?? "", r.entryMode ?? "", r.analysis?.state ?? "unknown", r.analysis?.detail ?? "", r.plantModelResult?.task ?? "", r.plantModelResult?.plantId ?? "", r.plantModelResult?.classLabel ?? "", r.plantModelResult?.confidence ?? "", r.plantModelResult?.selectedPlantProbability ?? "", r.gps?.latitude ?? "", r.gps?.longitude ?? "", r.gps?.accuracy ?? "", r.alleyIndex ?? "", r.distanceM ?? "", r.review?.state ?? "unreviewed", r.review?.note ?? "", r.review?.updatedAt ?? "", r.captureOrigin?.device_id ?? "", r.captureOrigin?.boot_id ?? "", r.captureOrigin?.inspection_session_id ?? "", r.captureOrigin?.request_id ?? "", r.captureStationaryEvidence?.evidenceSource ?? "", r.captureStationaryEvidence ? String(r.captureStationaryEvidence.synthetic === true) : "", r.captureStationaryEvidence?.evidenceId ?? "", r.captureStationaryEvidence?.statusSeq ?? "", r.captureStationaryEvidence?.sampledAtUptimeMs ?? "", r.captureDeliveryState ?? "", r.captureReceiptState ?? ""]),
  ];
  return rows.map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function le16(view, offset, n) { view.setUint16(offset, n, true); }
function le32(view, offset, n) { view.setUint32(offset, n >>> 0, true); }

// Minimal ZIP_STORED writer keeps export dependency-free and works offline.
export async function makeZip(entries) {
  const encoder = new TextEncoder();
  const locals = [];
  const central = [];
  let offset = 0;
  for (const entry of entries) {
    const name = encoder.encode(entry.name);
    if (!/^[A-Za-z0-9._/-]+$/.test(entry.name) || entry.name.includes("..") || entry.name.startsWith("/")) {
      throw new TypeError("Export file name is not safe.");
    }
    const data = entry.data instanceof Blob ? new Uint8Array(await entry.data.arrayBuffer()) : entry.data instanceof Uint8Array ? entry.data : encoder.encode(String(entry.data));
    const crc = crc32(data);
    const local = new Uint8Array(30 + name.length);
    const lv = new DataView(local.buffer);
    le32(lv, 0, 0x04034b50); le16(lv, 4, 20); le16(lv, 6, 0x0800); le16(lv, 8, 0);
    le16(lv, 10, 0); le16(lv, 12, 0); le32(lv, 14, crc); le32(lv, 18, data.length); le32(lv, 22, data.length);
    le16(lv, 26, name.length); le16(lv, 28, 0); local.set(name, 30);
    locals.push(local, data);

    const cd = new Uint8Array(46 + name.length);
    const cv = new DataView(cd.buffer);
    le32(cv, 0, 0x02014b50); le16(cv, 4, 20); le16(cv, 6, 20); le16(cv, 8, 0x0800); le16(cv, 10, 0);
    le16(cv, 12, 0); le16(cv, 14, 0); le32(cv, 16, crc); le32(cv, 20, data.length); le32(cv, 24, data.length);
    le16(cv, 28, name.length); le16(cv, 30, 0); le16(cv, 32, 0); le16(cv, 34, 0); le16(cv, 36, 0); le32(cv, 38, 0); le32(cv, 42, offset);
    cd.set(name, 46); central.push(cd); offset += local.length + data.length;
  }
  const centralBytes = central.reduce((n, a) => n + a.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  le32(ev, 0, 0x06054b50); le16(ev, 4, 0); le16(ev, 6, 0); le16(ev, 8, entries.length); le16(ev, 10, entries.length); le32(ev, 12, centralBytes); le32(ev, 16, offset); le16(ev, 20, 0);
  return new Blob([...locals, ...central, end], { type: "application/zip" });
}

export async function buildFieldExport(field, records) {
  const safeFieldName = `field-${field.id}`;
  const exported = records.map(publicInspection);
  const metadata = {
    format: "GreenGuard field notebook export",
    exportedAt: new Date().toISOString(),
    field: { id: field.id, name: field.name, crop: field.crop, createdAt: field.createdAt },
    analysisBoundary: "The local best.pt-derived classifier is an image classifier for supported plant photos, not a plant detector or counter. Results are restricted to the crop selected for that field and are not a confirmed diagnosis.",
    inspections: exported,
  };
  const entries = [
    { name: `${safeFieldName}/field.json`, data: JSON.stringify(metadata, null, 2) },
    { name: `${safeFieldName}/observations.csv`, data: recordsToCsv(exported) },
  ];
  for (const record of records) if (record.photoBlob && record.photoName) entries.push({ name: `${safeFieldName}/photos/${record.photoName}`, data: record.photoBlob });
  return makeZip(entries);
}
