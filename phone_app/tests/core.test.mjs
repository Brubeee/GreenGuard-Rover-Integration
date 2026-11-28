import test from "node:test";
import assert from "node:assert/strict";
import { analysisBoundary, buildFieldExport, makeField, makeInspection, makeZip, publicInspection, recordsToCsv, validateFarmerReport, validateFollowUp, validateGps, validateInspectionPosition } from "../core.mjs";

const field = (crop = "maize") => makeField({ id: "field-opaque-01", name: "East plot", crop, now: "2026-10-14T10:00:00.000Z" });

function readStoredZip(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); crcTable[n] = c >>> 0; }
  const crc32 = (data) => { let c = 0xffffffff; for (const byte of data) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const endOffset = bytes.length - 22;
  assert.equal(view.getUint32(endOffset, true), 0x06054b50, "ZIP end record signature");
  const count = view.getUint16(endOffset + 10, true);
  let centralOffset = view.getUint32(endOffset + 16, true);
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(centralOffset, true), 0x02014b50, "central directory signature");
    const crc = view.getUint32(centralOffset + 16, true);
    const size = view.getUint32(centralOffset + 24, true);
    const nameLength = view.getUint16(centralOffset + 28, true);
    const extraLength = view.getUint16(centralOffset + 30, true);
    const commentLength = view.getUint16(centralOffset + 32, true);
    const localOffset = view.getUint32(centralOffset + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(centralOffset + 46, centralOffset + 46 + nameLength));
    assert.equal(view.getUint32(localOffset, true), 0x04034b50, "local header signature");
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    const data = bytes.slice(dataOffset, dataOffset + size);
    assert.equal(size, view.getUint32(centralOffset + 20, true), "stored size matches");
    assert.equal(crc32(data), crc, `CRC for ${name}`);
    entries.set(name, data);
    centralOffset += 46 + nameLength + extraLength + commentLength;
  }
  assert.equal(centralOffset, endOffset, "central directory ends at end record");
  return entries;
}

function parseCsvRow(row) {
  return [...row.matchAll(/"((?:""|[^"])*)"/g)].map(([, value]) => value.replaceAll('""', '"'));
}

test("manual observation can be saved with no GPS and no photo analysis", () => {
  const record = makeInspection({ id: "inspection-opaque-01", field: field(), note: "Check the upper leaves", now: "2026-10-14T10:01:00.000Z" });
  assert.equal(record.gps, null);
  assert.equal(record.alleyIndex, null);
  assert.equal(record.distanceM, null);
  assert.equal(record.photoBlob, null);
  assert.equal(record.analysis.state, "unavailable");
  assert.match(record.analysis.detail, /No automatic analysis result/);
  assert.equal("sourcePath" in record, false);
  assert.equal("className" in record, false);
  assert.equal(publicInspection(record).photoBlob, undefined);
});

test("farmer crop notes preserve visible observations, uncertainty, and a personal follow-up without a model claim", async () => {
  const farmerReport = {
    plantPart: "grain_head",
    signs: ["spots", "other"],
    otherSign: "A few pale flecks near the edge",
    confidence: "somewhat",
  };
  const followUp = { action: "ask_worker", dueDate: "2026-10-22" };
  const record = makeInspection({ field: field("paddy"), farmerReport, followUp, now: "2026-10-14T10:01:00.000Z" });
  assert.equal(record.crop, "paddy", "crop follows the selected field");
  assert.deepEqual(record.farmerReport, farmerReport);
  assert.deepEqual(record.followUp, followUp);
  assert.equal(record.analysis.state, "unsupported", "manual signs do not trigger unsupported crop inference");
  assert.equal("className" in record.analysis, false);

  const legacy = makeInspection({ field: field(), note: "Old manual record" });
  assert.equal(publicInspection(legacy).farmerReport, null, "older records normalize safely");
  assert.equal(publicInspection(legacy).followUp, null);
  assert.equal(publicInspection(legacy).entryMode, "manual-phone", "older direct records keep an explicit phone-entry source");
  const csv = recordsToCsv([record]).split("\r\n").map(parseCsvRow);
  const header = csv[0];
  assert.equal(csv[1][header.indexOf("plant_part")], "grain_head");
  assert.equal(csv[1][header.indexOf("observed_signs")], "spots;other");
  assert.equal(csv[1][header.indexOf("other_sign_note")], "A few pale flecks near the edge");
  assert.equal(csv[1][header.indexOf("observation_confidence")], "somewhat");
  assert.equal(csv[1][header.indexOf("follow_up_action")], "ask_worker");
  assert.equal(csv[1][header.indexOf("follow_up_date")], "2026-10-22");

  const files = readStoredZip(new Uint8Array(await (await buildFieldExport(field("paddy"), [record])).arrayBuffer()));
  const metadata = JSON.parse(new TextDecoder().decode(files.get("field-field-opaque-01/field.json")));
  assert.deepEqual(metadata.inspections[0].farmerReport, farmerReport);
  assert.deepEqual(metadata.inspections[0].followUp, followUp);
});

test("farmer report and follow-up validation rejects conflicting or invented values", () => {
  assert.deepEqual(validateFarmerReport({ plantPart: "leaf", signs: ["none"], confidence: "uncertain" }), {
    plantPart: "leaf", signs: ["none"], otherSign: "", confidence: "uncertain",
  });
  assert.throws(() => validateFarmerReport({ plantPart: "leaf", signs: ["none", "spots"] }), /cannot be combined/);
  assert.throws(() => validateFarmerReport({ plantPart: "leaf", signs: ["disease-x"] }), /listed visible signs/);
  assert.throws(() => validateFarmerReport({ plantPart: "leaf", signs: ["other"], otherSign: "text", confidence: "model-99%" }), /confidence level/);
  assert.throws(() => validateFollowUp({ action: "spray", dueDate: "2026-10-22" }), /follow-up action/);
  assert.throws(() => validateFollowUp({ action: "recheck", dueDate: "2026-02-30" }), /valid calendar date/);
  assert.deepEqual(validateFollowUp({ dueDate: "2026-10-22" }), { action: "decide_later", dueDate: "2026-10-22" });
  assert.throws(() => makeInspection({ field: field(), farmerReport: { plantPart: "leaf", signs: [], confidence: null } }), /visible sign/);
});

test("unsupported wheat and paddy analysis remain unavailable without invented results", () => {
  for (const crop of ["wheat", "paddy"]) {
    const record = makeInspection({ field: field(crop), note: "Observe again" });
    assert.equal(record.analysis.state, "unsupported");
    assert.match(record.analysis.detail, new RegExp(crop, "i"));
    assert.deepEqual(Object.keys(record.analysis).sort(), ["detail", "label", "state"]);
  }
  assert.deepEqual(analysisBoundary("maize").state, "unavailable");
  assert.throws(() => analysisBoundary("soy"), /Choose maize/);
});

test("optional GPS accepts valid measured coordinates and rejects invalid values", () => {
  assert.equal(validateGps(undefined), null);
  assert.deepEqual(validateGps({ latitude: 23.04, longitude: 72.51, accuracy: 8 }), { latitude: 23.04, longitude: 72.51, accuracy: 8 });
  for (const gps of [
    { latitude: NaN, longitude: 0, accuracy: 1 },
    { latitude: 91, longitude: 0, accuracy: 1 },
    { latitude: 0, longitude: -181, accuracy: 1 },
    { latitude: 0, longitude: 0, accuracy: -1 },
    { latitude: 0, longitude: 0, accuracy: Infinity },
  ]) assert.throws(() => validateGps(gps));
});

test("optional capture position validates independently from GPS and remains exportable", async () => {
  const positioned = makeInspection({
    id: "positioned-record",
    field: field(),
    note: "Checkpoint observation",
    alleyIndex: 3,
    distanceM: 12.375,
  });
  assert.equal(positioned.gps, null, "capture position must not fill phone GPS");
  assert.equal(positioned.alleyIndex, 3);
  assert.equal(positioned.distanceM, 12.375);
  assert.deepEqual(validateInspectionPosition({ alleyIndex: 0, distanceM: 0 }), { alleyIndex: 0, distanceM: 0 });
  for (const position of [
    { alleyIndex: -1, distanceM: 0 },
    { alleyIndex: 1.5, distanceM: 0 },
    { alleyIndex: 0x1_0000_0000, distanceM: 0 },
    { alleyIndex: 1, distanceM: -0.1 },
    { alleyIndex: 1, distanceM: Infinity },
  ]) assert.throws(() => validateInspectionPosition(position));

  const legacy = makeInspection({ id: "legacy-position-record", field: field(), note: "Older stored shape" });
  delete legacy.alleyIndex;
  delete legacy.distanceM;
  const rows = recordsToCsv([positioned, legacy]).trimEnd().split("\r\n").map(parseCsvRow);
  const alleyColumn = rows[0].indexOf("alley_index");
  const distanceColumn = rows[0].indexOf("distance_m");
  assert.ok(alleyColumn >= 0 && distanceColumn >= 0);
  assert.equal(rows[1][alleyColumn], "3");
  assert.equal(rows[1][distanceColumn], "12.375");
  assert.equal(rows[2][alleyColumn], "", "a legacy record without position exports an empty cell");
  assert.equal(rows[2][distanceColumn], "", "a legacy record without distance exports an empty cell");

  const files = readStoredZip(new Uint8Array(await (await buildFieldExport(field(), [positioned, legacy])).arrayBuffer()));
  const metadata = JSON.parse(new TextDecoder().decode(files.get("field-field-opaque-01/field.json")));
  assert.equal(metadata.inspections[0].alleyIndex, 3);
  assert.equal(metadata.inspections[0].distanceM, 12.375);
  assert.equal(metadata.inspections[1].alleyIndex, null, "legacy JSON export normalizes missing optional metadata");
  assert.equal(metadata.inspections[1].distanceM, null);
});

test("CSV quotes cells and neutralizes spreadsheet formulas", () => {
  const row = makeInspection({ field: field(), note: '=HYPERLINK("x","bad")', now: "2026-10-14T10:00:00.000Z" });
  const csv = recordsToCsv([row]);
  assert.match(csv, /"'=HYPERLINK\(""x"",""bad""\)"/);
  assert.match(csv, /"id","field","crop"/);
});

test("field export keeps v3 synthetic provenance and separates saved delivery from receipt state", async () => {
  const record = makeInspection({ id: "demo-record-01", field: field(), photoBlob: new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" }), note: "Demo photo" });
  record.captureOrigin = { device_id: "dev-rover", boot_id: "dev-boot", inspection_session_id: "dev-session", request_id: "dev-request" };
  record.captureStationaryEvidence = { evidenceId: "synthetic-evidence-1", statusSeq: 2, sampledAtUptimeMs: 90, evidenceSource: "synthetic", synthetic: true };
  record.captureDeliveryState = "delivered";
  record.captureReceiptState = "accepted";
  const csv = recordsToCsv([record]);
  assert.match(csv, /capture_origin_device_id/);
  assert.match(csv, /dev-rover/);
  assert.match(csv, /synthetic-evidence-1/);
  assert.match(csv, /"true","synthetic-evidence-1","2","90","delivered","accepted"/);

  const files = readStoredZip(new Uint8Array(await (await buildFieldExport(field(), [record])).arrayBuffer()));
  const metadata = JSON.parse(new TextDecoder().decode(files.get("field-field-opaque-01/field.json")));
  const exported = metadata.inspections[0];
  assert.equal(exported.captureOrigin.request_id, "dev-request");
  assert.equal(exported.entryMode, "development-v3-capture", "synthetic v3 records retain a development-flow source label");
  assert.equal(exported.captureStationaryEvidence.evidenceSource, "synthetic");
  assert.equal(exported.captureDeliveryState, "delivered");
  assert.equal(exported.captureReceiptState, "accepted");
});

test("field export contains selected-field JSON, CSV, and opaque photo names without source paths", async () => {
  const photoBlob = new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" });
  const record = makeInspection({ id: "opaque-record-77", field: field(), photoBlob, note: "Leaf note", now: "2026-10-14T10:01:00.000Z" });
  const zip = await buildFieldExport(field(), [record]);
  assert.equal(zip.type, "application/zip");
  const bytes = new Uint8Array(await zip.arrayBuffer());
  const archiveText = new TextDecoder().decode(bytes);
  const files = readStoredZip(bytes);
  assert.deepEqual([...files.keys()].sort(), [
    "field-field-opaque-01/field.json",
    "field-field-opaque-01/observations.csv",
    "field-field-opaque-01/photos/photo-opaque-record-77.jpg",
  ]);
  assert.equal(new TextDecoder().decode(files.get("field-field-opaque-01/observations.csv")).includes("East plot"), true);
  assert.match(archiveText, /field-field-opaque-01\/field\.json/);
  assert.match(archiveText, /field-field-opaque-01\/observations\.csv/);
  assert.match(archiveText, /photos\/photo-opaque-record-77\.jpg/);
  assert.match(archiveText, /Leaf note/);
  assert.doesNotMatch(archiveText, /C:\\Users\\|\/home\/|sourcePath|file:\/\//i);
  assert.doesNotMatch(archiveText, /"photoBlob"/);
});

test("ZIP builder rejects unsafe names and allows only opaque export paths", async () => {
  await assert.rejects(makeZip([{ name: "../outside.txt", data: "x" }]), /not safe/);
  await assert.rejects(makeZip([{ name: "/absolute.txt", data: "x" }]), /not safe/);
});
