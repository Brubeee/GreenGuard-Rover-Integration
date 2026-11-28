import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const read = (name) => readFile(new URL(name, root), "utf8");

test("every statically selected app control exists once in the page", async () => {
  const [html, app] = await Promise.all([read("index.html"), read("app.js")]);
  const idCounts = new Map();
  for (const [, id] of html.matchAll(/\bid="([^"]+)"/g)) idCounts.set(id, (idCounts.get(id) ?? 0) + 1);
  for (const [, id] of app.matchAll(/\$\("([^"$]+)"\)/g)) {
    assert.equal(idCounts.get(id), 1, `app selector #${id} must exist exactly once`);
  }
  assert.match(html, /<script type="module" src="\.\/app\.js"><\/script>/);
  assert.match(html, /http-equiv="Content-Security-Policy"/);
});

test("manifest has 192px and 512px icons and shell cache lists app modules", async () => {
  const [manifestText, worker] = await Promise.all([read("manifest.webmanifest"), read("sw.js")]);
  const manifest = JSON.parse(manifestText);
  assert.ok(manifest.icons.some((icon) => icon.sizes === "192x192" && icon.type === "image/png"));
  assert.ok(manifest.icons.some((icon) => icon.sizes === "512x512" && icon.type === "image/png"));
  for (const asset of ["./index.html", "./styles.css", "./app.js", "./core.mjs", "./db.mjs", "./protocol.mjs", "./capture-workflow.mjs", "./capture-workflow-v3.mjs", "./capture-demo-v3.mjs", "./service-adapter.mjs", "./service-adapter-v3.mjs", "./service-adapter-web-bluetooth-v3.mjs", "./model-provider.mjs", "./strings.mjs", "./camera-session.mjs"]) assert.ok(worker.includes(`"${asset}"`), `service worker shell includes ${asset}`);
  assert.doesNotMatch(worker, /cache\.put\("\.\/index\.html"/);
});

test("photo and location entry points are permission-led and no remote service is configured", async () => {
  const [html, app, camera] = await Promise.all([read("index.html"), read("app.js"), read("camera-session.mjs")]);
  assert.match(html, /Camera access is requested only when you tap/);
  assert.match(html, /Location is not collected unless you ask for it/);
  assert.match(app, /import \{ CameraSession, mapCameraError \} from "\.\/camera-session\.mjs"/);
  assert.match(app, /\$\("open-camera"\)\.addEventListener\("click", requestCamera\)/);
  assert.match(app, /await state\.cameraSession\.start\(\)/);
  assert.match(camera, /mediaDevices\.getUserMedia\(constraints\)/);
  assert.match(app, /getCurrentPosition/);
  assert.doesNotMatch(app, /sendBeacon|XMLHttpRequest|fetch\s*\(/);
});

test("manual camera streams stop on close, navigation, hidden page, and pagehide; observation commit stays explicit", async () => {
  const [app, camera] = await Promise.all([read("app.js"), read("camera-session.mjs")]);
  assert.match(app, /function switchView\(name\)[\s\S]*?name !== "add" && state\.currentView === "add"\) stopCamera\(\)/);
  assert.match(app, /document\.visibilityState === "hidden"[\s\S]*?stopCamera\(\)[\s\S]*?cameraPaused/);
  assert.match(app, /window\.addEventListener\("pagehide"[\s\S]*?stopCamera\(\)/);
  assert.match(app, /\$\("close-camera"\)\.addEventListener\("click", stopCamera\)/);
  assert.match(camera, /if \(token !== this\.sessionToken\)[\s\S]*?stopStreamTracks\(stream\)/);
  const shutterStart = app.indexOf('$("capture-photo").addEventListener');
  const filePickerStart = app.indexOf('$("photo-file").addEventListener', shutterStart);
  assert.ok(shutterStart >= 0 && filePickerStart > shutterStart, "manual camera shutter handler exists");
  assert.doesNotMatch(app.slice(shutterStart, filePickerStart), /saveInspection|saveStationaryCapture/);
  assert.match(app, /await state\.db\.saveInspection\(/);
});

test("manual crop-inspection flow stores farmer notes, uncertainty, and follow-up without rover or model output", async () => {
  const [html, app, database, worker] = await Promise.all([read("index.html"), read("app.js"), read("db.mjs"), read("sw.js")]);
  for (const crop of ["maize", "wheat", "paddy"]) assert.match(html, new RegExp(`value="${crop}"`));
  for (const control of ["plant-part", "observed-sign", "observation-confidence", "other-sign-detail", "follow-up-action", "follow-up-date"]) assert.ok(html.includes(control), `${control} is part of the manual form`);
  assert.match(html, /MANUAL · NO ROVER/);
  assert.match(html, /not a disease check/);
  assert.match(app, /farmerReport: readFarmerReport\(\)/);
  assert.match(app, /followUp: readFollowUp\(\)/);
  assert.match(app, /observationNeedsContent/);
  assert.match(database, /record\.entryMode = "manual-phone"/);
  assert.match(database, /record\.entryMode = "development-simulator"/);
  assert.match(app, /detailSimulatorSourceCopy/);
  assert.match(app, /detailV3SourceCopy/);
  assert.match(worker, /greenguard-field-notebook-v27/);
  assert.match(worker, /url\.searchParams\.set\("__precache", CACHE_NAME\)/);
  assert.match(worker, /cache\.put\(path, response\)/);
});

test("manual save screen previews its field and the details that will be saved", async () => {
  const [html, app, guide] = await Promise.all([read("index.html"), read("app.js"), read("README.md")]);
  const reviewStart = html.indexOf('class="card save-review-card"');
  const reviewEnd = html.indexOf('id="save-inspection"', reviewStart);
  assert.ok(reviewStart >= 0 && reviewEnd > reviewStart, "review panel appears before the save action");
  for (const id of ["save-review-context", "save-review-photo", "save-review-plant", "save-review-note", "save-review-follow-up", "save-review-location"]) {
    assert.match(html.slice(reviewStart, reviewEnd), new RegExp(`id="${id}"`), `${id} is visible in the review panel`);
  }
  assert.match(app, /function renderSaveReview\(\)/);
  assert.match(app, /function renderDraftFieldNotice\(\)[\s\S]*?renderSaveReview\(\)/, "field changes refresh the crop context preview");
  assert.match(app, /inspection-form"\)\.addEventListener\("input"[\s\S]*?renderSaveReview\(\)/, "typed notes update the review");
  assert.match(app, /inspection-form"\)\.addEventListener\("change"[\s\S]*?renderSaveReview\(\)/, "selected plant notes and follow-up update the review");
  assert.match(guide, /check the review panel near the save button/i);
});

test("BLE diagnostics preserve protocol correlation and late completion names its stored field", async () => {
  const [app, bridge, guide] = await Promise.all([read("app.js"), read("phone-ble-capture-bridge-v3.mjs"), read("README.md")]);
  assert.match(app, /inspection " \+ payload\.inspection_session_id[\s\S]*?status " \+ payload\.status_seq/);
  assert.match(app, /origin\.request_id[\s\S]*?offer\.payload\.status_seq/);
  const resultStart = app.indexOf("onResult: async (result, offerEvent)");
  const resultEnd = app.indexOf("if (!captureCoordinator)", resultStart);
  const resultHandler = app.slice(resultStart, resultEnd);
  assert.match(resultHandler, /result\.capture\?\.fieldId/);
  assert.doesNotMatch(resultHandler, /state\.selectedRecordId\s*=/, "a late callback does not select its photo into the open field");
  assert.match(bridge, /offer = structuredClone\(validateMessage\(event\.message\)\)/);
  assert.match(bridge, /coordinator\.handleOffer\(offer\)/);
  assert.match(guide, /Result and receipt retries keep their original origin and phone session\/sequence/);
  assert.match(guide, /A late completion reports the saved field and refreshes the current screen without selecting or reassigning the photo/);
});
