import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { STRINGS } from "../strings.mjs";

const root = new URL("../", import.meta.url);
const read = (name) => readFile(new URL(name, root), "utf8");

test("manual recording is the home priority and the simulator disclosure starts closed", async () => {
  const html = await read("index.html");
  const recent = html.indexOf("id=\"recent-list\"");
  const developer = html.indexOf("id=\"developer-tools\"");
  assert.ok(recent >= 0 && developer > recent, "developer tools follow manual observations");
  const details = html.match(/<details[^>]*id=\"developer-tools\"[^>]*>/);
  assert.ok(details && !/\bopen\b/.test(details[0]), "developer disclosure starts closed");
  assert.match(html, /Rover not connected/);
  assert.match(html, /<small[^>]*data-i18n=\"addObservation\">Add observation<\/small>/);
  assert.doesNotMatch(html, /<small>Add photo<\/small>/);
});

test("the home visit guide makes the manual notebook sequence clear in every language", async () => {
  const html = await read("index.html");
  const css = await read("styles.css");
  const guideStart = html.indexOf('<section class="visit-guide"');
  const guideEnd = html.indexOf("</section>", guideStart);
  const guide = html.slice(guideStart, guideEnd);
  assert.ok(guideStart >= 0 && guideEnd > guideStart, "home visit guide exists");
  assert.match(guide, /<ol class="visit-steps">[\s\S]*?<\/ol>/);
  assert.deepEqual([...guide.matchAll(/data-i18n="(visitGuide(?:Title|Choose|Notice|Save))"/g)].map((match) => match[1]), ["visitGuideTitle", "visitGuideChoose", "visitGuideNotice", "visitGuideSave"]);
  for (const locale of Object.values(STRINGS)) {
    for (const key of ["visitGuideTitle", "visitGuideChoose", "visitGuideNotice", "visitGuideSave"]) {
      assert.ok(locale.messages[key], `${locale.lang}.${key} exists`);
    }
  }
  assert.match(css, /\.visit-steps \{ display: grid; grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(css, /@media \(max-width: 760px\)[\s\S]*?\.visit-guide/);
  assert.match(html, /Rover not connected/);
  assert.match(html, /cannot count plants or confirm disease/);
});

test("farmer inspection preview is visible, bound to the selected field, and explicitly host-only", async () => {
  const html = await read("index.html");
  const detailsStart = html.indexOf('<details class="developer-tools" id="developer-tools">');
  const detailsEnd = html.indexOf("</details>", detailsStart);
  const tools = html.slice(detailsStart, detailsEnd);
  const previewStart = html.indexOf('<section class="card session-card farmer-inspection-card"');
  const previewEnd = html.indexOf("</section>", previewStart);
  const preview = html.slice(previewStart, previewEnd);
  assert.ok(detailsStart >= 0 && detailsEnd > detailsStart, "developer tools disclosure exists");
  assert.ok(previewStart >= 0 && previewEnd > previewStart && previewStart < detailsStart, "inspection preview appears in the farmer home flow");
  assert.match(preview, /id="simulate-v3-capture"/);
  assert.match(preview, /id="retry-v3-capture-results"/);
  assert.match(preview, /id="farmer-inspection-context"/);
  assert.match(preview, /host simulator/);
  assert.match(preview, /No rover, sensor, or motor is connected/);
  assert.match(preview, /stopped-status sample and receipt are synthetic/);
  assert.doesNotMatch(tools, /id="simulate-v3-capture"|id="retry-v3-capture-results"/);
  assert.match(html, /id="v3-capture-consent-dialog"[\s\S]*?synthetic[\s\S]*?no live rover is connected/i);
  assert.match(html, /id="v3-capture-consent-dialog"[\s\S]*?data-i18n="farmerConsentCopy"/);
  const app = await read("app.js");
  assert.match(app, /createDevelopmentV3CaptureDemo/);
  assert.match(app, /t\("farmerPreviewFieldContext", \{ field: active\.name, crop: cropLabel\(active\.crop\) \}\)/);
  assert.match(app, /applyStaticTranslations\(document, state\.language\)/);
  assert.match(app, /Saved result delivery:/);
  assert.match(app, /Synthetic receipt status:/);
  assert.match(app, /farmerDemoRetried/);
  assert.match(app, /farmerRecoveryDone/);
  assert.match(app, /StationaryCaptureCoordinatorV3/);
  assert.match(app, /bindPhoneBleCaptureV3/);
  assert.match(app, /adapter\.captureOffersEnabled/);
  assert.match(app, /allocateV3PhoneSequence\(sessionId\)/);
  assert.match(app, /getOrCreateV3PhoneSessionId\(\)/);
  assert.match(app, /liveDevice \? "ROVER PHOTO REQUEST"/);
});

test("all static text and accessible-name translation keys exist in all locales", async () => {
  const html = await read("index.html");
  const keys = [
    ...[...html.matchAll(/data-i18n=\"([^\"]+)\"/g)].map((match) => match[1]),
    ...[...html.matchAll(/data-i18n-(?:placeholder|aria-label|alt)=\"([^\"]+)\"/g)].map((match) => match[1]),
  ];
  for (const locale of Object.values(STRINGS)) {
    for (const key of keys) assert.ok(locale.messages[key], locale.lang + "." + key + " must exist");
  }
  assert.match(html, /aria-describedby=\"note-help note-count\"/);
  assert.match(html, /data-i18n-aria-label=\"cameraPreview\"/);
  assert.ok(html.includes('<small data-i18n=\"homeNav\">Home</small>'));
  assert.ok(html.includes('<small data-i18n=\"recordsNav\">Records</small>'));
  assert.match(html, /data-i18n=\"notebookEyebrow\">YOUR NOTEBOOK/);
  assert.ok(html.includes('<option value=\"\" data-i18n=\"createFieldOption\">Create a field to begin</option>'));
  for (const locale of [STRINGS.hi, STRINGS.gu]) {
    for (const key of ["homeNav", "recordsNav", "notebookEyebrow", "createFieldOption"]) {
      assert.ok(locale.messages[key] && locale.messages[key] !== STRINGS.en.messages[key], locale.lang + "." + key + " must be translated");
    }
  }
  const app = await read("app.js");
  assert.match(app, /emptyFieldOption\.textContent = t\("createFieldOption"\)/, "locale changes update the empty field-picker option");
});

test("locale and manual save flows keep the draft through preference failures and commit before clearing", async () => {
  const app = await read("app.js");
  assert.match(app, /document\.documentElement\.lang = language\.lang/);
  assert.match(app, /applyStaticTranslations\(document, state\.language\)/, "runtime static labels use the same translation apply path tested in strings.test");
  assert.match(app, /new Intl\.DateTimeFormat\(localeTag\(\)/);
  assert.match(app, /loadLanguage\(window\.localStorage\)/);
  assert.match(app, /needsFieldSwitchChoice/);
  assert.match(app, /resolveDraftFieldChoice/);
  assert.doesNotMatch(app, /6500/);
  const saveStart = app.indexOf('$("inspection-form")');
  const saveEnd = app.indexOf('$("export-field")', saveStart);
  const saveFlow = app.slice(saveStart, saveEnd);
  assert.ok(saveFlow.indexOf("await state.db.saveInspection") < saveFlow.indexOf("clearDraft()"), "draft clears only after IndexedDB resolves");
  assert.ok(saveFlow.indexOf('t("saveSuccess")') > saveFlow.indexOf("await state.db.saveInspection"), "success follows IndexedDB commit");
  assert.match(saveFlow, /catch \{[\s\S]*controls\.forEach\(\(control, index\) => \{ control\.disabled = priorDisabled\[index\]; \}\);[\s\S]*status\(t\(\"saveFailure\"\), \"error\"\);[\s\S]*return;/);
});

test("unfinished observations are locally recoverable, field-bound, and consumed with the final save", async () => {
  const [html, app, database, guide, worker] = await Promise.all([
    read("index.html"), read("app.js"), read("db.mjs"), read("README.md"), read("sw.js"),
  ]);
  assert.match(html, /id="resume-draft-card"[^>]*hidden/);
  assert.match(html, /id="resume-draft-button"/);
  assert.match(html, /id="discard-draft-button"/);
  assert.match(html, /id="draft-save-help"[^>]*data-i18n="draftAutosave"/);
  assert.match(database, /const DB_VERSION = 5/);
  assert.match(database, /createObjectStore\("observationDrafts", \{ keyPath: "id" \}\)/);
  assert.match(database, /async saveObservationDraft/);
  assert.match(database, /async getObservationDraft/);
  assert.match(database, /consumeObservationDraft/);
  assert.match(app, /scheduleObservationDraftSave/);
  assert.match(app, /restoreSavedObservationDraft/);
  assert.match(app, /state\.db\.getObservationDraft\(\)/);
  assert.match(app, /state\.db\.saveObservationDraft\(snapshot\)/);
  assert.match(app, /persistObservationDraft\(revision\)/);
  assert.match(guide, /in-progress form can be retained as an unfinished local draft/);
  assert.match(guide, /not included in field export until you save it/);
  assert.match(worker, /greenguard-field-notebook-v27/);
  assert.match(worker, /url\.searchParams\.set\("__precache", CACHE_NAME\)/);
});

test("responsive styles wrap content, reserve space for the bottom tab bar, and keep primary targets at least 48px", async () => {
  const css = await read("styles.css");
  assert.match(css, /@media \(max-width: 390px\)/);
  assert.match(css, /\.button \{ min-height: 48px; \}/);
  assert.match(css, /\.text-button \{ min-height: 48px; \}/);
  assert.match(css, /\.nav-button \{ min-height: 48px; \}/);
  assert.match(css, /:focus-visible/);
  assert.match(css, /white-space: normal; overflow-wrap: anywhere/);
  assert.match(css, /\.app-shell \{ margin-bottom: calc\(8\.5rem \+ env\(safe-area-inset-bottom\)\)/);
});

test("the offline shell caches the v3 host transaction modules", async () => {
  const worker = await read("sw.js");
  assert.match(worker, /const CACHE_NAME = "greenguard-field-notebook-v\d+";/);
  assert.ok(worker.includes('"./capture-demo-v3.mjs"'));
  assert.ok(worker.includes('"./phone-ble-capture-bridge-v3.mjs"'));
  assert.match(worker, /\"\.\/draft-workflow\.mjs\"/);
  assert.match(worker, /\"\.\/capture-workflow-v3\.mjs\"/);
  assert.match(worker, /\"\.\/service-adapter-v3\.mjs\"/);
  assert.match(worker, /\"\.\/service-adapter-web-bluetooth-v3\.mjs\"/);
  assert.match(worker, /\"\.\/protocol-v3\.mjs\"/);
  assert.match(worker, /\"\.\/photo-normalize\.mjs\"/);
});
