import { buildFieldExport, opaqueId } from "./core.mjs";
import { openNotebook } from "./db.mjs";
import { CaptureCoordinator } from "./capture-workflow.mjs";
import { StationaryCaptureCoordinatorV3, stationaryCaptureKey } from "./capture-workflow-v3.mjs";
import { createDevelopmentV3CaptureDemo } from "./capture-demo-v3.mjs";
import { createWebBluetoothV3Adapter } from "./service-adapter-web-bluetooth-v3.mjs";
import { bindPhoneBleCaptureV3 } from "./phone-ble-capture-bridge-v3.mjs";
import { createDevelopmentSimulator } from "./service-adapter.mjs";
import { normalizeImage } from "./photo-normalize.mjs";
import { CameraSession, mapCameraError } from "./camera-session.mjs";
import { activeLanguage, applyStaticTranslations, translate, loadLanguage, saveLanguage } from "./strings.mjs";
import { draftHasChanges, needsFieldSwitchChoice, resolveDraftFieldChoice } from "./draft-workflow.mjs";
import { cropLabel as plantCropLabel, plantForId } from "./model-provider.mjs";
import { classifySelectedPlant } from "./plant-model.mjs";

const $ = (id) => document.getElementById(id);
const state = {
  db: null,
  fields: [],
  fieldId: null,
  selectedRecordId: null,
  pendingDeleteId: null,
  photoBlob: null,
  photoUrl: null,
  plantModelResult: null,
  plantModelMessage: null,
  plantModelMessagePlantId: null,
  plantModelBusy: false,
  detailUrl: null,
  cameraSession: null,
  gps: null,
  service: null,
  captureCoordinator: null,
  v3Demo: null,
  phoneBleV3: null,
  phoneBleV3Unsubscribe: null,
  phoneBleV3CaptureCoordinator: null,
  phoneBleV3CaptureBridge: null,
  inspectionSession: null,
  lastInspectionSession: null,
  pendingAcknowledgements: 0,
  captureInProgress: false,
  v3CaptureInProgress: false,
  resolveCaptureConsent: null,
  resolveV3CaptureConsent: null,
  v3ConsentAbort: null,
  clientId: null,
  language: "en",
  currentView: "home",
  draftFieldId: null,
  pendingFieldId: null,
  savedDraft: null,
  draftSaveTimer: null,
  draftWriteQueue: Promise.resolve(),
  draftRevision: 0,
  manualSaveInProgress: false,
};

const t = (key, values) => translate(state.language, key, values);
const localeTag = () => activeLanguage(state.language).lang === "hi" ? "hi-IN" : activeLanguage(state.language).lang === "gu" ? "gu-IN" : "en-US";
const numberFormat = () => new Intl.NumberFormat(localeTag());
state.cameraSession = new CameraSession({
  videoElement: () => $("camera-video"),
  onActive: () => {
    $("camera-panel").hidden = false;
    $("photo-placeholder").hidden = true;
  },
  onInactive: () => {
    $("camera-panel").hidden = true;
    $("photo-placeholder").hidden = Boolean(state.photoBlob);
  },
});

function reviewLabel(value) {
  const key = ({ "check-plant": "reviewCheck", "follow-up": "reviewFollow", "resolved-by-farmer": "reviewResolved" })[value] ?? "reviewUnreviewed";
  return t(key);
}

function applyLocale() {
  const language = applyStaticTranslations(document, state.language);
  document.documentElement.lang = language.lang;
  $("language-select").value = state.language;
  $("translation-note").textContent = language.note;
  $("translation-note").hidden = !language.preview;
  const emptyFieldOption = [...$("field-picker").options].find((option) => option.value === "");
  if (emptyFieldOption) emptyFieldOption.textContent = t("createFieldOption");
  $("note-count").textContent = t("noteCounter", { count: numberFormat().format($("observation-note").value.length) });
  if (state.photoBlob) $("photo-name").textContent = t("normalizedPhotoReady");
  renderDraftFieldNotice();
  renderResumeDraftCard();
  setLocationButton(state.gps ? "refreshPhoneLocation" : "addPhoneLocation");
  if (state.gps) {
    const accuracy = numberFormat().format(Math.round(state.gps.accuracy));
    $("location-result").textContent = t("locationAdded", { accuracy });
  }
  if ($("draft-switch-dialog").open) {
    const original = state.fields.find((item) => item.id === state.draftFieldId);
    $("draft-switch-copy").textContent = t("draftSwitchBody", { field: original?.name ?? t("noFieldSelected") });
  }
  renderPlantModelCard();
  if (state.db) {
    refreshScreen().catch((error) => status(error.message || t("storageOpenFailure"), "error"));
    refreshSessionPanel().catch(() => {});
    refreshV3DemoPanel().catch(() => {});
  }
}

function preference(key) {
  try { return window.localStorage.getItem(key); } catch { return null; }
}

function setPreference(key, value) {
  try { window.localStorage.setItem(key, value); return true; } catch { return false; }
}

function status(message, kind = "info") {
  const el = $("app-status");
  $("app-status-message").textContent = message;
  el.dataset.kind = kind;
  el.hidden = !message;
  $("status-dismiss").hidden = !message;
  el.setAttribute("aria-live", kind === "error" ? "assertive" : "polite");
}

function field() { return state.fields.find((item) => item.id === state.fieldId) ?? null; }
function cropLabel(crop) {
  const key = ({ maize: "maize", wheat: "wheat", paddy: "paddy" })[crop];
  return key ? t(key) : plantCropLabel(crop);
}

function renderPlantModelCard() {
  const draftField = state.fields.find((item) => item.id === state.draftFieldId) ?? field();
  const plant = plantForId(draftField?.crop);
  if (state.plantModelResult && state.plantModelResult.plantId !== plant?.id) state.plantModelResult = null;
  if (state.plantModelMessage && state.plantModelMessagePlantId !== plant?.id) state.plantModelMessage = null;
  const button = $("run-plant-analysis");
  button.disabled = !plant || !state.photoBlob || state.plantModelBusy;
  button.textContent = plant ? `Check ${plant.label} photo` : "Choose a supported plant";
  const output = $("plant-model-output");
  if (!plant) {
    output.textContent = draftField ? `${cropLabel(draftField.crop)} is an older field type with no classes in best.pt. Choose one of the 14 listed plants to use the photo model.` : "Choose a field and add a photo of one plant or leaf.";
  } else if (state.plantModelBusy) {
    output.textContent = `Loading the model and checking this ${plant.label} photo on the phone…`;
  } else if (state.plantModelResult) {
    const result = state.plantModelResult;
    output.textContent = `Selected plant: ${plant.label}. Best-matching class: ${result.classLabel} · class score ${Math.round(result.confidence * 100)}%. Combined score for ${plant.label} classes: ${Math.round(result.selectedPlantProbability * 100)}%. The model's top class matches this crop, but that does not confirm the plant or diagnose disease.`;
  } else if (state.plantModelMessage) {
    output.textContent = state.plantModelMessage;
  } else if (!state.photoBlob) {
    output.textContent = `Choose a photo first. The model classifies the whole photo; only ${plant.label} classes will be shown.`;
  } else {
    output.textContent = `Ready to classify the whole photo; only ${plant.label} classes will be shown.`;
  }
}

async function analyzeSelectedPlantPhoto() {
  const draftField = state.fields.find((item) => item.id === state.draftFieldId) ?? field();
  const plant = plantForId(draftField?.crop);
  if (!plant || !state.photoBlob || state.plantModelBusy) return;
  const photoBlob = state.photoBlob;
  state.plantModelMessage = null;
  state.plantModelBusy = true;
  renderPlantModelCard();
  try {
    const result = await classifySelectedPlant({ photoBlob, plantId: plant.id });
    const currentField = state.fields.find((item) => item.id === state.draftFieldId) ?? field();
    if (state.photoBlob !== photoBlob || currentField?.crop !== plant.id) return;
    state.plantModelResult = result;
    renderPlantModelCard();
    renderSaveReview();
  } catch (error) {
    const currentField = state.fields.find((item) => item.id === state.draftFieldId) ?? field();
    if (state.photoBlob !== photoBlob || currentField?.crop !== plant.id) return;
    const message = error instanceof Error ? error.message : "The photo model could not run.";
    state.plantModelMessage = message;
    state.plantModelMessagePlantId = plant.id;
    $("plant-model-output").textContent = message;
  } finally {
    state.plantModelBusy = false;
    renderPlantModelCard();
  }
}
function plantPartLabel(value) {
  const key = ({ leaf: "partLeaf", stem: "partStem", grain_head: "partGrainHead", whole_plant: "partWhole", root: "partRoot", other: "partOther", unsure: "partUnsure" })[value];
  return key ? t(key) : String(value ?? "");
}
function signLabel(value) {
  const key = ({ color_change: "signColor", spots: "signSpots", wilting: "signWilting", holes: "signHoles", curling: "signCurling", stem_damage: "signStemDamage", other: "signOther", none: "signNone", unsure: "signUnsure" })[value];
  return key ? t(key) : String(value ?? "");
}
function confidenceLabel(value) {
  const key = ({ clear: "confidenceSure", somewhat: "confidenceSomewhat", uncertain: "confidenceUnsure" })[value];
  return key ? t(key) : "";
}
function followUpLabel(value) {
  const key = ({ recheck: "followUpRecheck", ask_worker: "followUpAskWorker", compare_plants: "followUpCompare", decide_later: "followUpDecideLater" })[value];
  return key ? t(key) : "";
}
function prettyDateOnly(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return t("dateUnavailable");
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(year, month - 1, day);
  return Number.isNaN(date.valueOf()) ? t("dateUnavailable") : new Intl.DateTimeFormat(localeTag(), { dateStyle: "medium" }).format(date);
}
function readFarmerReport() {
  return {
    plantPart: $("plant-part").value || null,
    signs: [...document.querySelectorAll('input[name="observed-sign"]:checked')].map((input) => input.value),
    otherSign: $("other-sign-detail").value,
    confidence: document.querySelector('input[name="observation-confidence"]:checked')?.value ?? null,
  };
}
function readFollowUp() {
  const selectedAction = $("follow-up-action").value || null;
  const dueDate = $("follow-up-date").value || null;
  if (!selectedAction && !dueDate) return null;
  return { action: selectedAction ?? "decide_later", dueDate };
}
function prettyDate(iso) {
  const date = new Date(iso);
  return Number.isNaN(date.valueOf()) ? t("dateUnavailable") : new Intl.DateTimeFormat(localeTag(), { dateStyle: "medium", timeStyle: "short" }).format(date);
}
async function refreshFields(preferredId = state.fieldId) {
  state.fields = await state.db.listFields();
  const picker = $("field-picker");
  picker.replaceChildren();
  if (state.fields.length === 0) {
    const option = new Option(t("createFieldOption"), "");
    picker.add(option);
    picker.disabled = true;
    state.fieldId = null;
    try { window.localStorage.removeItem("greenguard-active-field"); } catch { /* Local preference is optional. */ }
  } else {
    state.fieldId = state.fields.some((f) => f.id === preferredId) ? preferredId : state.fields.at(-1).id;
    for (const item of state.fields) picker.add(new Option(`${item.name} · ${cropLabel(item.crop)}`, item.id));
    picker.value = state.fieldId;
    picker.disabled = false;
    setPreference("greenguard-active-field", state.fieldId);
  }
  renderDraftFieldNotice();
  await refreshScreen();
  if (state.db) await refreshSessionPanel();
  if (state.db) await refreshV3DemoPanel();
}

function renderDraftFieldNotice() {
  const draftField = state.fields.find((item) => item.id === state.draftFieldId);
  $("draft-field-name").textContent = t("draftFieldLabel", { field: draftField?.name ?? t("noFieldSelected") });
  $("draft-crop-name").textContent = draftField ? t("draftContext", { crop: cropLabel(draftField.crop) }) : t("createFieldHome");
  $("draft-field-notice").dataset.empty = String(!draftField);
  renderPlantModelCard();
  renderSaveReview();
}

function renderSaveReview() {
  const draftField = state.fields.find((item) => item.id === state.draftFieldId) ?? field();
  $("save-review-context").textContent = draftField
    ? t("saveReviewContext", { field: draftField.name, crop: cropLabel(draftField.crop) })
    : t("saveReviewNoField");
  $("save-review-photo").textContent = state.photoBlob ? t("saveReviewPhotoAdded") : t("saveReviewPhotoMissing");
  const modelResult = state.plantModelResult;
  $("save-review-model").textContent = modelResult
    ? `${modelResult.plantLabel} · ${modelResult.classLabel} · ${Math.round(modelResult.confidence * 100)}% score`
    : "Not run";

  const report = readFarmerReport();
  const plantNotes = [];
  if (report.plantPart) plantNotes.push(plantPartLabel(report.plantPart));
  if (report.signs.length) plantNotes.push(report.signs.map(signLabel).join(", "));
  if (report.otherSign.trim()) plantNotes.push(report.otherSign.trim());
  if (report.confidence) plantNotes.push(t("saveReviewConfidence", { confidence: confidenceLabel(report.confidence) }));
  $("save-review-plant").textContent = plantNotes.length ? plantNotes.join(" · ") : t("saveReviewNotAdded");

  const note = $("observation-note").value.trim();
  $("save-review-note").textContent = note || t("saveReviewNotAdded");

  const followUp = readFollowUp();
  const followUpText = followUp?.action
    ? followUp.dueDate
      ? t("saveReviewFollowUpWithDate", { action: followUpLabel(followUp.action), date: prettyDateOnly(followUp.dueDate) })
      : followUpLabel(followUp.action)
    : t("saveReviewNoPlan");
  $("save-review-follow-up").textContent = followUpText;

  if (state.gps) {
    const coordinateFormat = new Intl.NumberFormat(localeTag(), { minimumFractionDigits: 5, maximumFractionDigits: 5 });
    const coordinates = `${coordinateFormat.format(state.gps.latitude)}, ${coordinateFormat.format(state.gps.longitude)}`;
    $("save-review-location").textContent = t("saveReviewLocationAdded", {
      coordinates,
      accuracy: numberFormat().format(Math.round(state.gps.accuracy)),
    });
  } else {
    $("save-review-location").textContent = t("saveReviewNoLocation");
  }
}

function renderResumeDraftCard() {
  const draft = state.savedDraft;
  const draftField = state.fields.find((item) => item.id === draft?.fieldId);
  const card = $("resume-draft-card");
  card.hidden = !draft || !draftField;
  if (draftField) $("resume-draft-description").textContent = t("resumeDraftBody", { field: draftField.name });
  const homeAction = $("home-add-button").querySelector("[data-i18n]");
  if (homeAction) homeAction.textContent = t(draft ? "resumeDraftButton" : "addObservation");
}

function renderSessionPanel() {
  const active = field();
  const current = state.inspectionSession;
  const stateLabel = $("inspection-session-state");
  const detail = $("inspection-session-detail");
  if (current?.state === "ready") {
    stateLabel.textContent = "Ready · development simulator";
    detail.textContent = "The local simulator can issue an example photo request for this field.";
  } else if (current?.state === "paused") {
    stateLabel.textContent = "Paused";
    detail.textContent = "Simulated photo requests are stopped until you resume this session.";
  } else if (current?.state === "starting") {
    stateLabel.textContent = "Starting";
    detail.textContent = "Preparing a local simulated session.";
  } else if (state.lastInspectionSession?.state === "interrupted") {
    stateLabel.textContent = "Previous session interrupted";
    detail.textContent = "The last session ended when this page closed. Start a new simulated session when ready.";
  } else if (state.lastInspectionSession?.state === "failed") {
    stateLabel.textContent = "Last session did not start";
    detail.textContent = "The saved session record is available. You can try starting another local session.";
  } else if (state.lastInspectionSession?.state === "stopped") {
    stateLabel.textContent = "Stopped";
    detail.textContent = "The previous local session is saved. Start another when ready.";
  } else {
    stateLabel.textContent = "Not ready";
    detail.textContent = active ? "Start a local simulated session for the selected field." : "Choose a field before starting a session.";
  }

  const isReady = current?.state === "ready";
  const isPaused = current?.state === "paused";
  $("session-start").disabled = !active || Boolean(current) || state.v3CaptureInProgress;
  $("session-pause-resume").disabled = !(isReady || isPaused) || state.captureInProgress;
  $("session-pause-resume").textContent = isPaused ? "Resume session" : "Pause session";
  $("session-stop").disabled = !current || state.captureInProgress;
  $("simulate-capture-request").disabled = !isReady || state.captureInProgress;
  $("field-picker").disabled = state.fields.length === 0 || Boolean(current) || state.v3CaptureInProgress;
  $("open-field-dialog").disabled = Boolean(current) || state.v3CaptureInProgress;
  $("simulate-result-outage").disabled = !current;
  const retry = $("retry-capture-results");
  retry.hidden = state.pendingAcknowledgements === 0;
  retry.disabled = !isReady || state.captureInProgress;
  if (current?.state === "ready") $("simulate-result-outage").checked = !state.service?.acknowledgementAvailable;
}

async function refreshV3DemoPanel() {
  if (!state.db || !state.v3Demo) return;
  const pending = state.fieldId ? await state.v3Demo.pendingResultCount(state.fieldId) : 0;
  const active = field();
  $("farmer-inspection-context").textContent = state.inspectionSession
    ? t("farmerPreviewSessionBusy")
    : active
      ? t("farmerPreviewFieldContext", { field: active.name, crop: cropLabel(active.crop) })
      : t("farmerPreviewNoField");
  $("simulate-v3-capture").disabled = !active || Boolean(state.inspectionSession) || state.captureInProgress || state.v3CaptureInProgress;
  $("retry-v3-capture-results").hidden = pending === 0;
  $("retry-v3-capture-results").disabled = pending === 0 || state.v3CaptureInProgress;
  $("simulate-v3-result-outage").disabled = !state.v3Demo || state.v3CaptureInProgress;
}

async function refreshSessionPanel() {
  if (!state.db) return;
  const sessions = state.fieldId ? await state.db.listInspectionSessions(state.fieldId) : [];
  state.lastInspectionSession = sessions.find((item) => item.id !== state.inspectionSession?.id) ?? null;
  state.pendingAcknowledgements = state.fieldId ? (await state.db.listPendingAcknowledgements(state.fieldId)).length : 0;
  renderSessionPanel();
  await refreshV3DemoPanel();
}

async function refreshScreen() {
  const active = field();
  $("current-field-name").textContent = active?.name ?? t("noFieldSelected");
  $("current-field-crop").textContent = active ? t("cropFieldHint", { crop: cropLabel(active.crop) }) : t("createFieldHome");
  $("field-analysis-state").textContent = active ? (plantForId(active.crop) ? "Local photo model ready" : t("analysisUnavailableShort")) : t("notConnected");
  const records = active ? await state.db.listInspections(active.id) : [];
  $("inspection-count").textContent = numberFormat().format(records.length);
  $("export-field").disabled = !active;
  renderRecent(records.slice(0, 3));
  renderRecordList(records);
  if (state.selectedRecordId && !records.some((r) => r.id === state.selectedRecordId)) state.selectedRecordId = null;
  if (state.selectedRecordId) await renderDetail(state.selectedRecordId);
  else showEmptyDetail();
  await refreshV3DemoPanel();
}

function renderRecent(records) {
  const list = $("recent-list");
  revokeImages(list);
  list.replaceChildren();
  $("home-empty").hidden = records.length !== 0;
  for (const record of records) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "mini-record";
    button.setAttribute("aria-label", record.fieldName + ", " + prettyDate(record.createdAt) + ", " + reviewLabel(record.review?.state));
    if (record.photoBlob) {
      const img = document.createElement("img");
      img.alt = "";
      img.src = URL.createObjectURL(record.photoBlob);
      button.append(img);
    } else {
      const blank = document.createElement("div"); blank.className = "mini-photo-empty"; blank.setAttribute("aria-hidden", "true"); button.append(blank);
    }
    const body = document.createElement("div"); body.className = "mini-record-body";
    const title = document.createElement("strong"); title.textContent = record.note || (record.farmerReport?.signs?.length ? record.farmerReport.signs.map(signLabel).join(", ") : record.fieldName);
    const small = document.createElement("small"); small.textContent = prettyDate(record.createdAt) + " · " + reviewLabel(record.review?.state);
    body.append(title, small); button.append(body);
    button.addEventListener("click", () => openRecord(record.id));
    list.append(button);
  }
}

function renderRecordList(records) {
  const count = numberFormat().format(records.length);
  $("records-count").textContent = records.length === 1 ? t("countOne", { count }) : t("countOther", { count });
  $("records-empty").hidden = records.length !== 0;
  const list = $("record-list");
  revokeImages(list);
  list.replaceChildren();
  for (const record of records) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "record-row";
    button.setAttribute("aria-current", String(record.id === state.selectedRecordId));
    const recordTitle = record.note || (record.farmerReport?.signs?.length ? record.farmerReport.signs.map(signLabel).join(", ") : record.photoBlob ? t("photoObservation") : record.fieldName);
    button.setAttribute("aria-label", recordTitle + ", " + prettyDate(record.createdAt) + ", " + reviewLabel(record.review?.state));
    if (record.photoBlob) {
      const img = document.createElement("img"); img.className = "record-thumb"; img.src = URL.createObjectURL(record.photoBlob); img.alt = ""; button.append(img);
    } else {
      const placeholder = document.createElement("span"); placeholder.className = "record-thumb"; placeholder.setAttribute("aria-hidden", "true"); placeholder.textContent = "▱"; button.append(placeholder);
    }
    const copy = document.createElement("span"); copy.className = "record-row-copy";
    const title = document.createElement("strong"); title.textContent = recordTitle;
    const date = document.createElement("small"); date.textContent = prettyDate(record.createdAt);
    const review = document.createElement("small"); review.className = "record-row-state"; review.textContent = reviewLabel(record.review?.state);
    copy.append(title, date);
    if (record.farmerReport?.plantPart) {
      const part = document.createElement("small"); part.className = "record-row-context"; part.textContent = plantPartLabel(record.farmerReport.plantPart); copy.append(part);
    }
    copy.append(review); button.append(copy);
    button.addEventListener("click", () => openRecord(record.id));
    list.append(button);
  }
}

function revokeImages(container) {
  for (const image of container.querySelectorAll("img")) if (image.src.startsWith("blob:")) URL.revokeObjectURL(image.src);
}

function showEmptyDetail() {
  if (state.detailUrl) URL.revokeObjectURL(state.detailUrl);
  state.detailUrl = null;
  $("detail-empty").hidden = false;
  $("detail-card").hidden = true;
  $("detail-card").replaceChildren();
}

async function refreshScreenWithoutDetail() {
  const active = field();
  const records = active ? await state.db.listInspections(active.id) : [];
  renderRecordList(records);
}

async function renderDetail(id) {
  const record = await state.db.getInspection(id);
  if (!record || record.fieldId !== state.fieldId) { state.selectedRecordId = null; showEmptyDetail(); return; }
  let v3Capture = null;
  if (record.captureOrigin) {
    try { v3Capture = await state.db.getStationaryCapture(stationaryCaptureKey(record.captureOrigin)); }
    catch { /* The observation remains available if its demo status cannot be read. */ }
  }
  const card = $("detail-card");
  card.replaceChildren();
  if (state.detailUrl) URL.revokeObjectURL(state.detailUrl);
  state.detailUrl = record.photoBlob ? URL.createObjectURL(record.photoBlob) : null;
  if (state.detailUrl) {
    const img = document.createElement("img"); img.className = "detail-photo"; img.src = state.detailUrl; img.alt = t("photoObservation") + " · " + cropLabel(record.crop); card.append(img);
  }
  const body = document.createElement("div"); body.className = "detail-body";
  const titleLine = document.createElement("div"); titleLine.className = "detail-title-line";
  const titleWrap = document.createElement("div");
  const eyebrow = document.createElement("p"); eyebrow.className = "eyebrow"; eyebrow.textContent = record.fieldName + " · " + cropLabel(record.crop);
  const heading = document.createElement("h2"); heading.textContent = record.note || !record.photoBlob ? t("yourObservation") : t("photoObservation");
  titleWrap.append(eyebrow, heading);
  const date = document.createElement("span"); date.className = "detail-date"; date.textContent = prettyDate(record.createdAt);
  titleLine.append(titleWrap, date); body.append(titleLine);

  const attention = document.createElement("div"); attention.className = "attention-box";
  const attentionTitle = document.createElement("strong"); attentionTitle.textContent = reviewLabel(record.review?.state);
  const attentionCopy = document.createElement("p");
  attentionCopy.textContent = record.review?.state === "resolved-by-farmer"
    ? t("attentionResolvedCopy")
    : t("attentionNextCopy");
  attention.append(attentionTitle, attentionCopy); body.append(attention);

  if (record.entryMode === "manual-phone" || (!record.entryMode && !record.captureOrigin && !record.captureRequestId)) {
    const provenance = document.createElement("aside"); provenance.className = "detail-provenance";
    const provenanceTitle = document.createElement("strong"); provenanceTitle.textContent = t("detailManualSource");
    const provenanceCopy = document.createElement("p"); provenanceCopy.textContent = t("detailManualSourceCopy");
    provenance.append(provenanceTitle, provenanceCopy); body.append(provenance);
  } else if (record.entryMode === "development-simulator" || record.captureRequestId) {
    const provenance = document.createElement("aside"); provenance.className = "detail-provenance demo";
    const provenanceTitle = document.createElement("strong"); provenanceTitle.textContent = t("detailSimulatorSource");
    const provenanceCopy = document.createElement("p"); provenanceCopy.textContent = t("detailSimulatorSourceCopy");
    provenance.append(provenanceTitle, provenanceCopy); body.append(provenance);
  }

  const modelLine = document.createElement("p"); modelLine.className = "muted";
  const modelResult = record.plantModelResult;
  modelLine.textContent = modelResult && modelResult.plantId === record.crop && plantForId(record.crop)
    ? `Selected-plant photo model · ${modelResult.plantLabel} · ${modelResult.classLabel} · ${Math.round(modelResult.confidence * 100)}% class score; ${Math.round(modelResult.selectedPlantProbability * 100)}% combined score for selected-plant classes. Not a confirmed diagnosis and does not count plants.`
    : record.analysis?.state === "unsupported"
      ? t("analysisUnsupported", { crop: cropLabel(record.crop) })
      : t("analysisNoResult");
  body.append(modelLine);
  const report = record.farmerReport;
  const followUp = record.followUp;
  if ((report && (report.plantPart || report.signs?.length || report.confidence)) || followUp) {
    const recorded = document.createElement("section"); recorded.className = "recorded-observation";
    const recordedTitle = document.createElement("h3"); recordedTitle.textContent = t("recordedDetailsTitle"); recorded.append(recordedTitle);
    if (report?.plantPart) {
      const part = document.createElement("p"); part.textContent = t("recordPlantPart", { part: plantPartLabel(report.plantPart) }); recorded.append(part);
    }
    if (report?.signs?.length) {
      const signsTitle = document.createElement("p"); signsTitle.textContent = t("recordSigns"); recorded.append(signsTitle);
      const signs = document.createElement("div"); signs.className = "recorded-sign-list";
      for (const value of report.signs) { const chip = document.createElement("span"); chip.className = "recorded-sign"; chip.textContent = signLabel(value); signs.append(chip); }
      recorded.append(signs);
      if (report.otherSign) { const other = document.createElement("p"); other.textContent = report.otherSign; recorded.append(other); }
    }
    if (report?.confidence) {
      const confidence = document.createElement("p"); confidence.textContent = t("recordConfidence", { confidence: confidenceLabel(report.confidence) }); recorded.append(confidence);
    }
    if (followUp?.action) {
      const next = document.createElement("p"); next.textContent = t("recordFollowUp", { action: followUpLabel(followUp.action) }); recorded.append(next);
      if (followUp.dueDate) { const dateLine = document.createElement("p"); dateLine.textContent = t("recordFollowUpDate", { date: prettyDateOnly(followUp.dueDate) }); recorded.append(dateLine); }
    }
    body.append(recorded);
  }
  if (record.note) { const note = document.createElement("div"); note.className = "detail-note"; note.textContent = record.note; body.append(note); }
  const meta = document.createElement("div"); meta.className = "detail-meta";
  const coordinateFormat = new Intl.NumberFormat(localeTag(), { minimumFractionDigits: 5, maximumFractionDigits: 5 });
  const coordinates = record.gps ? coordinateFormat.format(record.gps.latitude) + ", " + coordinateFormat.format(record.gps.longitude) : "";
  const location = record.gps
    ? t("locationSaved", { coordinates, accuracy: numberFormat().format(Math.round(record.gps.accuracy)) })
    : t("noLocation");
  const photo = record.photoName ? t("photoSaved") : t("noPhotoAttached");
  meta.append(document.createTextNode(photo + " · " + location)); body.append(meta);

  if (record.captureOrigin && record.captureStationaryEvidence) {
    const provenance = document.createElement("aside"); provenance.className = "capture-provenance";
    const provenanceTitle = document.createElement("strong");
    provenanceTitle.textContent = t("detailV3Source");
    const provenanceCopy = document.createElement("p");
    provenanceCopy.textContent = t("detailV3SourceCopy");
    const provenanceIds = document.createElement("small");
    provenanceIds.textContent = `Device ${record.captureOrigin.device_id} · boot ${record.captureOrigin.boot_id} · session ${record.captureOrigin.inspection_session_id} · request ${record.captureOrigin.request_id}`;
    const evidence = document.createElement("small");
    evidence.textContent = `Evidence source: ${record.captureStationaryEvidence.evidenceSource}${record.captureStationaryEvidence.synthetic ? " (synthetic)" : ""} · evidence id ${record.captureStationaryEvidence.evidenceId}`;
    const delivery = document.createElement("p");
    delivery.textContent = `Saved result delivery: ${v3Capture?.transportState ?? "pending"}`;
    const receipt = document.createElement("p");
    receipt.textContent = `Synthetic receipt status: ${v3Capture?.receiptState ?? "pending"}`;
    provenance.append(provenanceTitle, provenanceCopy, provenanceIds, evidence, delivery, receipt);
    body.append(provenance);
  }

  const review = document.createElement("div"); review.className = "review-actions";
  const label = document.createElement("label"); label.htmlFor = "review-state"; label.textContent = t("yourNextStep");
  const select = document.createElement("select"); select.id = "review-state";
  const options = [
    ["unreviewed", t("reviewUnreviewed")],
    ["check-plant", t("reviewCheck")],
    ["follow-up", t("reviewFollow")],
    ["resolved-by-farmer", t("reviewMarkResolved")],
  ];
  for (const [value, text] of options) select.add(new Option(text, value));
  select.value = record.review?.state ?? "unreviewed";
  const noteWrap = document.createElement("div"); noteWrap.className = "review-note-wrap";
  const noteLabel = document.createElement("label"); noteLabel.htmlFor = "review-note"; noteLabel.textContent = t("reviewNote");
  const noteInput = document.createElement("textarea"); noteInput.id = "review-note"; noteInput.rows = 2; noteInput.maxLength = 600; noteInput.placeholder = t("reviewPlaceholder"); noteInput.value = record.review?.note ?? "";
  const saveReview = document.createElement("button"); saveReview.type = "button"; saveReview.className = "button button-primary button-full review-save-button"; saveReview.textContent = t("saveReview");
  saveReview.addEventListener("click", async () => {
    try { await state.db.updateReview(id, select.value, noteInput.value); status(t("reviewSaved")); await refreshScreen(); }
    catch { status(t("reviewSaveFailure"), "error"); }
  });
  noteWrap.append(noteLabel, noteInput); review.append(label, select, noteWrap, saveReview); body.append(review);
  const dangerRow = document.createElement("div"); dangerRow.className = "detail-danger-row";
  const deleteButton = document.createElement("button"); deleteButton.type = "button"; deleteButton.className = "text-button text-button-danger"; deleteButton.textContent = t("deleteObservation");
  deleteButton.addEventListener("click", () => askDelete(id)); dangerRow.append(deleteButton); body.append(dangerRow);
  card.append(body);
  $("detail-empty").hidden = true;
  card.hidden = false;
}

function switchView(name) {
  if (name === "add" && !field()) { openFieldDialog(); return; }
  if (name === "add" && !state.draftFieldId) state.draftFieldId = state.fieldId;
  if (name === "add") renderDraftFieldNotice();
  if (name !== "add" && state.currentView === "add") stopCamera();
  state.currentView = name;
  document.querySelectorAll(".view").forEach((view) => { const active = view.id === `view-${name}`; view.hidden = !active; view.classList.toggle("active", active); });
  document.querySelectorAll(".nav-button").forEach((button) => {
    const active = button.dataset.view === name;
    button.classList.toggle("active", active);
    if (active) button.setAttribute("aria-current", "page"); else button.removeAttribute("aria-current");
  });
  const heading = $(`${name === "home" ? "home" : name}-title`);
  heading?.focus({ preventScroll: true });
  window.scrollTo({ top: 0, behavior: "smooth" });
}

function openRecord(id) {
  state.selectedRecordId = id;
  renderDetail(id).then(() => refreshScreenWithoutDetail()).catch((error) => status(error.message, "error"));
  switchView("records");
}

function openFieldDialog() {
  $("field-name").value = "";
  $("field-dialog").showModal();
  window.setTimeout(() => $("field-name").focus(), 0);
}

function hasUnsavedDraft() {
  return draftHasChanges({ photoBlob: state.photoBlob, note: $("observation-note").value, gps: state.gps, farmerReport: readFarmerReport(), followUp: readFollowUp() });
}

function cancelPendingDraftSave() {
  state.draftRevision++;
  if (state.draftSaveTimer !== null) window.clearTimeout(state.draftSaveTimer);
  state.draftSaveTimer = null;
}

function currentObservationDraft() {
  if (!state.draftFieldId) return null;
  return {
    fieldId: state.draftFieldId,
    photoBlob: state.photoBlob,
    note: $("observation-note").value,
    gps: state.gps,
    farmerReport: readFarmerReport(),
    followUp: readFollowUp(),
  };
}

function persistObservationDraft(revision = state.draftRevision) {
  const snapshot = currentObservationDraft();
  const changed = Boolean(snapshot && draftHasChanges(snapshot));
  const task = state.draftWriteQueue.catch(() => {}).then(async () => {
    if (revision !== state.draftRevision || !state.db) return;
    if (!changed) {
      if (state.savedDraft?.fieldId === snapshot?.fieldId) {
        await state.db.deleteObservationDraft();
        if (revision === state.draftRevision) state.savedDraft = null;
      }
    } else {
      const saved = await state.db.saveObservationDraft(snapshot);
      if (revision === state.draftRevision) state.savedDraft = saved;
    }
    if (revision === state.draftRevision) renderResumeDraftCard();
  });
  state.draftWriteQueue = task;
  task.catch(() => {
    if (revision === state.draftRevision) status(t("draftSaveFailure"), "error");
  });
  return task;
}

function scheduleObservationDraftSave() {
  if (!state.db || !state.draftFieldId) return;
  const revision = ++state.draftRevision;
  if (state.draftSaveTimer !== null) window.clearTimeout(state.draftSaveTimer);
  state.draftSaveTimer = window.setTimeout(() => {
    state.draftSaveTimer = null;
    void persistObservationDraft(revision);
  }, 400);
}

async function deleteSavedObservationDraft() {
  cancelPendingDraftSave();
  await state.draftWriteQueue.catch(() => {});
  if (state.db) await state.db.deleteObservationDraft();
  state.savedDraft = null;
  renderResumeDraftCard();
}

function clearDraft() {
  setPhoto(null);
  $("observation-note").value = "";
  $("note-count").textContent = t("noteCounter", { count: numberFormat().format(0) });
  $("plant-part").value = "";
  document.querySelectorAll('input[name="observed-sign"]').forEach((input) => { input.checked = false; });
  document.querySelectorAll('input[name="observation-confidence"]').forEach((input) => { input.checked = false; });
  $("other-sign-detail").value = "";
  $("other-sign-wrap").hidden = true;
  $("follow-up-action").value = "";
  $("follow-up-date").value = "";
  clearLocation();
  stopCamera();
  cancelPendingDraftSave();
  renderSaveReview();
}

async function restoreSavedObservationDraft() {
  const draft = state.savedDraft ?? await state.db.getObservationDraft();
  if (!draft) return false;
  const draftField = state.fields.find((item) => item.id === draft.fieldId);
  if (!draftField) {
    await deleteSavedObservationDraft();
    return false;
  }
  if (state.draftFieldId === draft.fieldId && hasUnsavedDraft()) {
    switchView("add");
    return true;
  }
  clearDraft();
  state.savedDraft = draft;
  state.fieldId = draft.fieldId;
  state.draftFieldId = draft.fieldId;
  await refreshFields(draft.fieldId);
  setPhoto(draft.photoBlob ?? null);
  $("observation-note").value = draft.note ?? "";
  $("note-count").textContent = t("noteCounter", { count: numberFormat().format($("observation-note").value.length) });
  const report = draft.farmerReport ?? {};
  $("plant-part").value = report.plantPart ?? "";
  for (const input of document.querySelectorAll('input[name="observed-sign"]')) input.checked = Array.isArray(report.signs) && report.signs.includes(input.value);
  $("other-sign-detail").value = report.otherSign ?? "";
  $("other-sign-wrap").hidden = ![...document.querySelectorAll('input[name="observed-sign"]')].some((input) => input.checked && input.value === "other");
  for (const input of document.querySelectorAll('input[name="observation-confidence"]')) input.checked = input.value === report.confidence;
  $("follow-up-action").value = draft.followUp?.action ?? "";
  $("follow-up-date").value = draft.followUp?.dueDate ?? "";
  state.gps = draft.gps ?? null;
  if (state.gps) {
    const accuracy = numberFormat().format(Math.round(state.gps.accuracy));
    $("location-result").textContent = t("locationAdded", { accuracy });
    $("location-result").hidden = false;
    $("clear-location").hidden = false;
    setLocationButton("refreshPhoneLocation");
  } else clearLocation();
  renderDraftFieldNotice();
  renderSaveReview();
  switchView("add");
  status(t("draftRestored"));
  return true;
}

async function discardSavedObservationDraft() {
  if (!state.savedDraft || !window.confirm(t("discardDraftConfirm"))) return;
  try {
    const savedFieldId = state.savedDraft.fieldId;
    await deleteSavedObservationDraft();
    if (state.draftFieldId === savedFieldId) {
      clearDraft();
      state.draftFieldId = null;
      renderDraftFieldNotice();
    }
    status(t("draftDiscarded"));
  } catch { status(t("draftSaveFailure"), "error"); }
}

function requestFieldSwitch(targetId) {
  if (!targetId || targetId === state.fieldId) return;
  if (needsFieldSwitchChoice({ draftFieldId: state.draftFieldId, targetFieldId: targetId, dirty: hasUnsavedDraft() })) {
    state.pendingFieldId = targetId;
    const original = state.fields.find((item) => item.id === state.draftFieldId);
    $("draft-switch-copy").textContent = t("draftSwitchBody", { field: original?.name ?? t("noFieldSelected") });
    $("field-picker").value = state.fieldId ?? "";
    $("draft-switch-dialog").showModal();
    $("keep-original-field").focus();
    return;
  }
  state.fieldId = targetId;
  state.selectedRecordId = null;
  state.draftFieldId = state.currentView === "add" ? targetId : null;
  refreshFields(targetId).catch((error) => status(error.message || t("storageOpenFailure"), "error"));
}

function keepDraftField() {
  const resolution = resolveDraftFieldChoice({ draftFieldId: state.draftFieldId, targetFieldId: state.pendingFieldId, currentView: state.currentView, choice: "keep" });
  const originalId = resolution.fieldId;
  state.pendingFieldId = null;
  $("draft-switch-dialog").close();
  state.fieldId = originalId;
  state.selectedRecordId = null;
  refreshFields(originalId).then(() => {
    const original = state.fields.find((item) => item.id === originalId);
    status(t("draftKept", { field: original?.name ?? "" }));
  }).catch((error) => status(error.message || t("storageOpenFailure"), "error"));
}

async function discardDraftAndSwitch() {
  const resolution = resolveDraftFieldChoice({ draftFieldId: state.draftFieldId, targetFieldId: state.pendingFieldId, currentView: state.currentView, choice: "discard" });
  const targetId = resolution.fieldId;
  state.pendingFieldId = null;
  $("draft-switch-dialog").close();
  if (resolution.discardDraft) {
    try { await deleteSavedObservationDraft(); }
    catch { status(t("draftSaveFailure"), "error"); return; }
    clearDraft();
  }
  state.fieldId = resolution.fieldId;
  state.selectedRecordId = null;
  state.draftFieldId = resolution.draftFieldId;
  refreshFields(resolution.fieldId).then(() => status(t("draftDiscarded"))).catch((error) => status(error.message || t("storageOpenFailure"), "error"));
}

function setPhoto(blob) {
  state.photoBlob = blob;
  state.plantModelResult = null;
  state.plantModelMessage = null;
  state.plantModelMessagePlantId = null;
  if (state.photoUrl) URL.revokeObjectURL(state.photoUrl);
  state.photoUrl = blob ? URL.createObjectURL(blob) : null;
  $("photo-preview-wrap").hidden = !blob;
  $("photo-placeholder").hidden = Boolean(blob);
  $("photo-preview").removeAttribute("src");
  if (blob) {
    $("photo-preview").src = state.photoUrl;
    $("photo-name").textContent = t("normalizedPhotoReady");
  }
  renderPlantModelCard();
  renderSaveReview();
}

function stopCamera() {
  state.cameraSession?.stop();
}

async function requestCamera() {
  try {
    await state.cameraSession.start();
    $("capture-photo").focus();
  } catch (error) {
    if (error?.cancelled) return;
    status(t(mapCameraError(error)), "error");
  }
}

async function requestLocation() {
  if (!navigator.geolocation) { status(t("locationUnavailable"), "error"); return; }
  $("add-location").disabled = true;
  setLocationButton("findingLocation");
  navigator.geolocation.getCurrentPosition((position) => {
    state.gps = { latitude: position.coords.latitude, longitude: position.coords.longitude, accuracy: position.coords.accuracy };
    const accuracy = numberFormat().format(Math.round(position.coords.accuracy));
    const display = t("locationAdded", { accuracy });
    $("location-result").textContent = display;
    $("location-result").hidden = false;
    $("clear-location").hidden = false;
    $("add-location").disabled = false;
    setLocationButton("refreshPhoneLocation");
    renderSaveReview();
    scheduleObservationDraftSave();
  }, (error) => {
    $("add-location").disabled = false;
    setLocationButton("addPhoneLocation");
    const message = error.code === error.PERMISSION_DENIED
      ? t("locationPermissionDenied")
      : error.code === error.POSITION_UNAVAILABLE
        ? t("locationFixUnavailable")
        : t("locationTimeout");
    status(message, "error");
  }, { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 });
}

function setLocationButton(key) {
  const label = $("add-location").querySelector("[data-i18n]");
  if (label) label.textContent = t(key);
}

function captureError(message, code) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function chooseSessionPhoto({ signal, prepare = (file) => normalizeImage(file) } = {}) {
  return new Promise((resolve, reject) => {
    const input = $("session-photo-file");
    let settled = false;
    const cleanup = () => {
      input.removeEventListener("change", onChange);
      input.removeEventListener("cancel", onCancel);
      signal?.removeEventListener("abort", onAbort);
      input.value = "";
    };
    const finish = (callback, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      callback(value);
    };
    const onChange = async () => {
      const [file] = input.files ?? [];
      if (!file) { finish(reject, captureError("No photo was chosen.", "user_cancelled")); return; }
      try { finish(resolve, await prepare(file)); }
      catch (error) { finish(reject, captureError(error.message || "The selected photo could not be prepared.", "photo_unavailable")); }
    };
    const onCancel = () => finish(reject, captureError("No photo was chosen.", "user_cancelled"));
    const onAbort = () => finish(reject, captureError("Photo selection was cancelled.", "cancelled"));
    input.addEventListener("change", onChange, { once: true });
    input.addEventListener("cancel", onCancel, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
    input.click();
  });
}

function requestCaptureConsent() {
  return new Promise((resolve) => {
    state.resolveCaptureConsent = resolve;
    $("capture-consent-dialog").showModal();
    $("capture-consent-allow").focus();
  });
}

function resolveCaptureConsent(allowed) {
  const resolve = state.resolveCaptureConsent;
  state.resolveCaptureConsent = null;
  if ($("capture-consent-dialog").open) $("capture-consent-dialog").close();
  resolve?.(allowed === true);
}

function requestV3CaptureConsent({ fieldId, signal, liveDevice = false }) {
  return new Promise((resolve) => {
    const finish = (allowed) => {
      if (state.resolveV3CaptureConsent !== finish) return;
      state.resolveV3CaptureConsent = null;
      if (state.v3ConsentAbort) signal?.removeEventListener("abort", state.v3ConsentAbort);
      state.v3ConsentAbort = null;
      if ($("v3-capture-consent-dialog").open) $("v3-capture-consent-dialog").close();
      resolve(allowed === true);
    };
    const onAbort = () => finish(false);
    state.resolveV3CaptureConsent = finish;
    state.v3ConsentAbort = onAbort;
    const fieldName = state.fields.find((item) => item.id === fieldId)?.name ?? "this field";
    $("v3-consent-eyebrow").textContent = liveDevice ? "ROVER PHOTO REQUEST" : t("farmerConsentEyebrow");
    $("v3-capture-consent-title").textContent = liveDevice ? "Allow one rover photo?" : t("farmerConsentTitle");
    $("v3-consent-copy").textContent = liveDevice
      ? `A connected rover requested one photo for ${fieldName}. If you allow it, the phone will open its camera or photo picker and save the chosen image on this phone. This photo is a record for you; GreenGuard will not diagnose the plant. The current Bluetooth preview cannot prove a physical stop, so capture will be refused unless the firmware provides a fresh, matching settled-status record.`
      : t("farmerConsentCopy", { field: fieldName });
    $("v3-capture-consent-deny").textContent = liveDevice ? "Decline photo" : t("farmerConsentDecline");
    $("v3-capture-consent-allow").textContent = liveDevice ? "Allow and take photo" : t("farmerConsentAllow");
    $("session-photo-file").setAttribute("aria-label", liveDevice
      ? "Choose a photo for the rover request" : "Choose a photo for the simulated inspection request");
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) { onAbort(); return; }
    $("v3-capture-consent-dialog").showModal();
    $("v3-capture-consent-allow").focus();
  });
}

function resolveV3CaptureConsent(allowed) {
  state.resolveV3CaptureConsent?.(allowed === true);
}

function configureCaptureService() {
  state.service = createDevelopmentSimulator();
  state.captureCoordinator = new CaptureCoordinator({
    store: state.db,
    camera: { capture: chooseSessionPhoto },
    consent: requestCaptureConsent,
    link: state.service,
    getFieldId: async () => state.inspectionSession?.fieldId ?? null,
    session: opaqueId(),
    timeoutMs: 120000,
  });
  state.service.setRequestHandler(({ message, deviceId, inspectionSessionId }) =>
    state.captureCoordinator.handleRequest(message, { deviceId, inspectionSessionId }));
  state.v3Demo = createDevelopmentV3CaptureDemo({
    store: state.db,
    camera: { capture: ({ signal }) => chooseSessionPhoto({ signal, prepare: async (file) => file }) },
    consent: requestV3CaptureConsent,
    getFieldId: async () => state.fieldId,
    normalize: (image) => normalizeImage(image, { message: t }),
  });
}

function updatePhoneBleV3Status(message) {
  if (message?.type === "device_status") {
    const payload = message.payload;
    $("phone-ble-v3-status").textContent = "GATT status received for device " + payload.device_id
      + ", boot " + payload.boot_id + ", inspection " + payload.inspection_session_id
      + ", status " + payload.status_seq + ": motion " + payload.motion_state
      + "; outputs disabled. Capture offers remain unavailable.";
    return;
  }
  const event = message?.event ?? "transport";
  const offer = message?.message?.type === "capture_offer" ? message.message : null;
  if (offer) {
    const { origin } = offer.payload;
    const outcome = event === "capture_unavailable"
      ? "did not match fresh status and was ignored"
      : "was received but not sent to camera or storage because independent stop evidence is unavailable";
    $("phone-ble-v3-status").textContent = "Capture request " + origin.request_id + " for device "
      + origin.device_id + ", inspection " + origin.inspection_session_id + ", status " + offer.payload.status_seq
      + " " + outcome + ". Manual notebook remains available.";
    return;
  }
  const labels = {
    connected: "Bluetooth GATT connected; waiting for a bounded v3 status. Device identity and physical link are unverified.",
    link_lost: "Bluetooth link disconnected. Manual notebook remains available.",
    reboot: "Device boot identity changed. Pending transport state was invalidated.",
    session_changed: "Inspection session changed. Pending transport state was invalidated.",
    capture_disabled_unverified: "A v3 capture offer was not forwarded to camera or storage because independent stop evidence is unavailable.",
    capture_unavailable: "A v3 capture offer did not match a fresh same-device status and was ignored.",
    malformed_or_replayed_message: "A malformed, oversized, or replayed Bluetooth message was ignored.",
    sequence_replay: "A repeated or decreasing status sequence was ignored.",
    status_replay: "A repeated or decreasing device status sequence was ignored.",
    receipt_unavailable: "An unbound or replayed capture receipt was ignored.",
  };
  $("phone-ble-v3-status").textContent = labels[event] ?? ("Bluetooth status: " + event + ". Manual notebook remains available.");
}

async function connectPhoneBleV3() {
  if (state.phoneBleV3?.connected) return;
  let phoneSessionId = null;
  try {
    if (state.db) phoneSessionId = await state.db.getOrCreateV3PhoneSessionId();
  } catch {
    updatePhoneBleV3Status({ event: "sequence_storage_unavailable" });
    status("Bluetooth preview is unavailable because local sequence storage could not be opened.", "error");
    return;
  }
  const adapter = createWebBluetoothV3Adapter({
    phoneSessionId,
    sequenceAllocator: state.db
      ? (sessionId) => state.db.allocateV3PhoneSequence(sessionId)
      : null,
  });
  state.phoneBleV3 = adapter;
  state.phoneBleV3Unsubscribe = adapter.subscribeLifecycle((message) => updatePhoneBleV3Status(message));
  const captureCoordinator = state.db ? new StationaryCaptureCoordinatorV3({
    store: state.db,
    camera: { capture: ({ signal }) => chooseSessionPhoto({ signal, prepare: async (file) => file }) },
    service: adapter,
    consent: (request) => requestV3CaptureConsent({ ...request, liveDevice: true }),
    getFieldId: async () => state.fieldId,
    normalize: (image) => normalizeImage(image, { message: t }),
    phoneSessionId: adapter.phoneSessionId,
  }) : null;
  state.phoneBleV3CaptureCoordinator = captureCoordinator;
  if (captureCoordinator) {
    state.phoneBleV3CaptureBridge = bindPhoneBleCaptureV3({
      service: adapter,
      coordinator: captureCoordinator,
      onUnavailable: (unavailable) => updatePhoneBleV3Status({
        event: unavailable.reason,
        message: unavailable.event?.message ?? null,
      }),
      onResult: async (result, offerEvent) => {
        const saved = result.state === "captured";
        const delivery = result.deliveryState ?? result.capture?.transportState ?? "pending";
        const receipt = result.receiptState ?? result.capture?.receiptState ?? "pending";
        const savedField = state.fields.find((item) => item.id === result.capture?.fieldId)?.name ?? "the original field";
        const requestId = offerEvent?.message?.payload?.origin?.request_id;
        const message = saved
          ? `Rover photo request${requestId ? ` ${requestId}` : ""} saved to ${savedField} on this phone. Result delivery: ${delivery}; rover receipt: ${receipt}.`
          : result.errorCode === "denied" ? "Photo request declined; nothing was captured."
            : `Rover photo request ${result.state}. No successful photo is claimed.`;
        $("phone-ble-v3-status").textContent = message;
        status(message, saved && !["sent", "delivered"].includes(delivery) ? "error" : "info");
        // The persisted capture keeps its offer-time field. A late callback
        // refreshes the active view but never selects or reassigns its photo.
        if (saved) await refreshScreen();
      },
    });
  }
  if (!captureCoordinator) {
    updatePhoneBleV3Status({ event: "capture_disabled_unverified" });
  } else if (!adapter.captureOffersEnabled) {
    // The bridge is prepared for a reviewed physical adapter, but this
    // checked-in BLE adapter hard-disables offers and will never open the
    // coordinator, camera, or storage through a GATT offer.
    updatePhoneBleV3Status({ event: "capture_disabled_unverified" });
  }
  try {
    const result = await adapter.connect();
    $("phone-ble-v3-connect").hidden = true;
    $("phone-ble-v3-disconnect").hidden = false;
    $("phone-ble-v3-status").textContent = "Bluetooth GATT connected to " + result.deviceName
      + ". Waiting for status; capture remains unavailable and outputs are disabled.";
  } catch (error) {
    state.phoneBleV3CaptureBridge?.close();
    state.phoneBleV3CaptureCoordinator?.close();
    state.phoneBleV3CaptureBridge = null;
    state.phoneBleV3CaptureCoordinator = null;
    state.phoneBleV3Unsubscribe?.();
    state.phoneBleV3Unsubscribe = null;
    state.phoneBleV3 = null;
    $("phone-ble-v3-status").textContent = (error.message || "Bluetooth connection was not available.")
      + " Manual notebook remains available.";
  }
}

async function disconnectPhoneBleV3() {
  state.phoneBleV3CaptureBridge?.close();
  state.phoneBleV3CaptureCoordinator?.close();
  state.phoneBleV3CaptureBridge = null;
  state.phoneBleV3CaptureCoordinator = null;
  try { await state.phoneBleV3?.close(); } catch { /* A lost link is already fail-closed. */ }
  state.phoneBleV3Unsubscribe?.();
  state.phoneBleV3Unsubscribe = null;
  state.phoneBleV3 = null;
  $("phone-ble-v3-connect").hidden = false;
  $("phone-ble-v3-disconnect").hidden = true;
  $("phone-ble-v3-status").textContent = "Disconnected. Manual notebook remains available.";
}

function displayV3CaptureResult(result, { retried = false } = {}) {
  const delivery = result.deliveryState ?? result.capture?.transportState ?? "pending";
  const receipt = result.receiptState ?? result.capture?.receiptState ?? "pending";
  const deliveryLabel = t(delivery === "delivered" ? "farmerDeliveryComplete" : "farmerDeliveryPending");
  const receiptLabel = receipt === "accepted" ? t("farmerReceiptAccepted") : receipt === "rejected" ? t("farmerReceiptRejected") : t("farmerReceiptPending");
  $("v3-delivery-state").textContent = deliveryLabel;
  $("v3-receipt-state").textContent = receiptLabel;
  if (result.state === "captured") {
    const captureField = state.fields.find((item) => item.id === result.capture?.fieldId)?.name ?? "the selected field";
    $("v3-demo-state").textContent = retried
      ? t("farmerDemoRetried")
      : t("farmerDemoSaved", { field: captureField });
  } else if (result.capture?.errorCode === "denied") {
    $("v3-demo-state").textContent = t("farmerDemoDenied");
  } else if (result.capture?.errorCode === "user_cancelled") {
    $("v3-demo-state").textContent = t("farmerDemoCancelled");
  } else {
    $("v3-demo-state").textContent = t("farmerDemoFailed");
  }
  return { delivery, receipt };
}

async function simulateV3CaptureRequest() {
  if (!state.v3Demo || !field() || state.v3CaptureInProgress || state.inspectionSession) return;
  state.v3CaptureInProgress = true;
  $("v3-demo-state").textContent = t("farmerDemoWaiting");
  $("v3-delivery-state").textContent = "—";
  $("v3-receipt-state").textContent = "—";
  renderSessionPanel();
  await refreshV3DemoPanel();
  try {
    const result = await state.v3Demo.requestPhoto();
    const states = displayV3CaptureResult(result);
    const message = $("v3-demo-state").textContent;
    $("v3-demo-message").textContent = message;
    await refreshScreen();
    await refreshSessionPanel();
    if (result.state === "captured" && result.capture?.photoId) {
      state.selectedRecordId = result.capture.photoId;
      await refreshScreen();
      switchView("records");
    }
    await refreshV3DemoPanel();
    status(message, states.delivery === "pending" || states.receipt === "pending" ? "error" : "info");
  } catch (error) {
    const message = t("farmerDemoFailed");
    $("v3-demo-state").textContent = message;
    $("v3-demo-message").textContent = t("farmerManualStillAvailable");
    status(message, "error");
  } finally {
    state.v3CaptureInProgress = false;
    renderSessionPanel();
    await refreshV3DemoPanel();
  }
}

async function retryV3CaptureResults() {
  if (!state.v3Demo || state.v3CaptureInProgress) return;
  state.v3CaptureInProgress = true;
  renderSessionPanel();
  await refreshV3DemoPanel();
  try {
    const outcomes = await state.v3Demo.retryPendingResults(state.fieldId);
    const last = outcomes.at(-1);
    if (last) displayV3CaptureResult(last, { retried: true });
    else $("v3-demo-state").textContent = t("farmerRetryNone");
    const pending = await state.v3Demo.pendingResultCount(state.fieldId);
    const message = outcomes.length
      ? t("farmerRetrySummary", { checked: outcomes.length, pending })
      : t("farmerRetryNone");
    $("v3-demo-message").textContent = message;
    await refreshScreen();
    await refreshSessionPanel();
    await refreshV3DemoPanel();
    status(message, pending ? "error" : "info");
  } catch (error) {
    const message = t("farmerRetryFailed");
    $("v3-demo-message").textContent = message;
    status(message, "error");
  } finally {
    state.v3CaptureInProgress = false;
    renderSessionPanel();
    await refreshV3DemoPanel();
  }
}

async function startInspectionSession() {
  const active = field();
  if (!active || !state.service) return;
  let savedSession;
  try {
    savedSession = await state.db.createInspectionSession({ fieldId: active.id, adapterId: state.service.id, clientId: state.clientId });
    state.inspectionSession = savedSession;
    renderSessionPanel();
    await refreshV3DemoPanel();
    const readiness = await state.service.start({ inspectionSessionId: savedSession.id, fieldId: active.id });
    state.inspectionSession = await state.db.updateInspectionSession(savedSession.id, {
      state: "ready", deviceId: readiness.deviceId, deviceSessionId: readiness.deviceSessionId,
    });
    await refreshSessionPanel();
    $("inspection-session-result").textContent = "Local simulator ready. No rover or live sensor is connected.";
    status("A local simulated inspection session is ready. No rover is connected.");
  } catch (error) {
    if (savedSession) {
      try {
        state.lastInspectionSession = await state.db.updateInspectionSession(savedSession.id, { state: "failed" });
        state.inspectionSession = null;
      } catch { /* Keep the original service error visible. */ }
    }
    try { await state.service.stop(); } catch { /* The simulator may not have started. */ }
    await refreshSessionPanel();
    status(error.message || "The local simulated session could not start.", "error");
  }
}

async function toggleInspectionSession() {
  const current = state.inspectionSession;
  if (!current || !state.service) return;
  try {
    if (current.state === "ready") {
      await state.service.pause();
      state.inspectionSession = await state.db.updateInspectionSession(current.id, { state: "paused" });
      $("inspection-session-result").textContent = "Session paused. Simulated photo requests are stopped.";
    } else if (current.state === "paused") {
      await state.service.resume();
      state.inspectionSession = await state.db.updateInspectionSession(current.id, { state: "ready" });
      $("inspection-session-result").textContent = "Session resumed. The development simulator is ready.";
    }
    await refreshSessionPanel();
  } catch (error) { status(error.message || "Could not change the session state.", "error"); }
}

async function stopInspectionSession() {
  const current = state.inspectionSession;
  if (!current || !state.service) return;
  try {
    await state.service.stop();
    const stopped = await state.db.updateInspectionSession(current.id, { state: "stopped" });
    state.lastInspectionSession = stopped;
    state.inspectionSession = null;
    $("inspection-session-result").textContent = "Session stopped. Saved observations remain in this phone's notebook.";
    await refreshSessionPanel();
  } catch (error) { status(error.message || "Could not stop the session.", "error"); }
}

async function simulateCaptureRequest() {
  if (!state.service || state.captureInProgress) return;
  state.captureInProgress = true;
  renderSessionPanel();
  $("inspection-session-result").textContent = "Waiting for your choice. The photo picker opens only after you allow this request.";
  try {
    const result = await state.service.requestCapture();
    const saved = result.state === "captured";
    let message;
    if (saved && result.acknowledgementState === "sent") {
      message = "Photo observation saved on this phone. The development simulator accepted the result; no model ran.";
    } else if (saved) {
      message = "Photo observation saved on this phone. Its result is still waiting for delivery; retry is available below.";
    } else if (result.acknowledgementState === "pending") {
      message = "No photo was saved. The result could not reach the simulator yet and can be retried.";
    } else if (result.capture?.errorCode === "denied") {
      message = "You skipped this photo request. No photo was saved.";
    } else if (result.capture?.errorCode === "user_cancelled") {
      message = "No photo was chosen, so nothing was saved.";
    } else {
      message = "This requested photo was not saved. You can still add a manual note or photo.";
    }
    $("inspection-session-result").textContent = message;
    status(message, saved && result.acknowledgementState === "pending" ? "error" : "info");
    await refreshScreen();
    await refreshSessionPanel();
  } catch (error) {
    const message = error.message || "The simulated request could not be handled.";
    $("inspection-session-result").textContent = message;
    status(message, "error");
  } finally {
    state.captureInProgress = false;
    renderSessionPanel();
  }
}

async function retryCaptureResults() {
  if (!state.captureCoordinator || !state.inspectionSession) return;
  try {
    const results = await state.captureCoordinator.retryPendingAcknowledgements(state.inspectionSession.fieldId);
    await refreshSessionPanel();
    const delivered = results.filter((result) => result.acknowledgementState === "sent").length;
    const remaining = state.pendingAcknowledgements;
    const message = remaining === 0
      ? `${delivered} saved result${delivered === 1 ? "" : "s"} delivered to the development simulator.`
      : `${delivered} result${delivered === 1 ? "" : "s"} delivered. ${remaining} saved result${remaining === 1 ? " remains" : "s remain"} pending.`;
    $("inspection-session-result").textContent = message;
    status(message, remaining ? "error" : "info");
  } catch (error) { status(error.message || "Saved results could not be retried.", "error"); }
}

function clearLocation() {
  state.gps = null;
  $("location-result").hidden = true;
  $("location-result").textContent = "";
  $("clear-location").hidden = true;
  setLocationButton("addPhoneLocation");
}

function askDelete(id) {
  state.pendingDeleteId = id;
  $("delete-dialog").showModal();
  $("delete-form").querySelector("button[type=submit]").focus();
}

async function downloadField() {
  const active = field();
  if (!active) return;
  const records = await recordsWithV3CaptureStatus(await state.db.listInspections(active.id));
  const blob = await buildFieldExport(active, records);
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url; link.download = `greenguard-field-${active.id}.zip`; link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 10000);
  const count = numberFormat().format(records.length);
  const noun = t(records.length === 1 ? "observationSingular" : "observationPlural");
  status(t("exportPrepared", { count, noun }));
}

async function recordsWithV3CaptureStatus(records) {
  return Promise.all(records.map(async (record) => {
    if (!record.captureOrigin) return record;
    try {
      const capture = await state.db.getStationaryCapture(stationaryCaptureKey(record.captureOrigin));
      if (!capture) return record;
      return { ...record, captureDeliveryState: capture.transportState, captureReceiptState: capture.receiptState };
    } catch { return record; }
  }));
}

function bindUI() {
  $("open-field-dialog").addEventListener("click", openFieldDialog);
  $("field-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    try {
      const created = await state.db.createField({ name: $("field-name").value, crop: $("field-crop").value });
      $("field-dialog").close();
      const hasDraft = hasUnsavedDraft();
      const originalDraftFieldId = state.draftFieldId;
      await refreshFields(state.fieldId ?? created.id);
      if (hasDraft && originalDraftFieldId && originalDraftFieldId !== created.id) {
        requestFieldSwitch(created.id);
        return;
      }
      state.fieldId = created.id;
      state.selectedRecordId = null;
      state.draftFieldId = state.currentView === "add" ? created.id : null;
      await refreshFields(created.id);
      status(t("fieldSaved", { field: created.name }));
    } catch { status(t("fieldSaveFailure"), "error"); }
  });
  document.querySelectorAll("[data-close-dialog]").forEach((button) => button.addEventListener("click", () => $(button.dataset.closeDialog).close()));
  $("field-picker").addEventListener("change", (event) => requestFieldSwitch(event.target.value || null));
  $("keep-original-field").addEventListener("click", keepDraftField);
  $("discard-draft-switch").addEventListener("click", discardDraftAndSwitch);
  $("draft-switch-dialog").addEventListener("cancel", (event) => { event.preventDefault(); keepDraftField(); });
  $("status-dismiss").addEventListener("click", () => status(""));
  $("session-start").addEventListener("click", () => startInspectionSession());
  $("session-pause-resume").addEventListener("click", () => toggleInspectionSession());
  $("session-stop").addEventListener("click", () => stopInspectionSession());
  $("simulate-capture-request").addEventListener("click", () => simulateCaptureRequest());
  $("retry-capture-results").addEventListener("click", () => retryCaptureResults());
  $("simulate-result-outage").addEventListener("change", (event) => {
    state.service?.setAcknowledgementAvailability(!event.target.checked);
    $("inspection-session-result").textContent = event.target.checked
      ? "Simulator result delivery is paused by this local demo switch. Saved photos will remain available for retry."
      : "Simulator result delivery is available again. Retry any saved results below.";
    renderSessionPanel();
  });
  $("simulate-v3-capture").addEventListener("click", () => simulateV3CaptureRequest());
  $("retry-v3-capture-results").addEventListener("click", () => retryV3CaptureResults());
  $("phone-ble-v3-connect").disabled = !window.isSecureContext || typeof navigator.bluetooth?.requestDevice !== "function";
  $("phone-ble-v3-connect").addEventListener("click", () => connectPhoneBleV3());
  $("phone-ble-v3-disconnect").addEventListener("click", () => disconnectPhoneBleV3());
  $("simulate-v3-result-outage").addEventListener("change", (event) => {
    state.v3Demo?.setDeliveryAvailable(!event.target.checked);
    $("v3-demo-message").textContent = event.target.checked
      ? "The local demo will keep saved results pending until you turn this switch off. It does not change manual saves."
      : "Local demo result delivery is available. Retry any saved results below.";
    refreshV3DemoPanel().catch(() => {});
  });
  $("capture-consent-allow").addEventListener("click", () => resolveCaptureConsent(true));
  $("capture-consent-deny").addEventListener("click", () => resolveCaptureConsent(false));
  $("capture-consent-dialog").addEventListener("cancel", (event) => { event.preventDefault(); resolveCaptureConsent(false); });
  $("v3-capture-consent-allow").addEventListener("click", () => resolveV3CaptureConsent(true));
  $("v3-capture-consent-deny").addEventListener("click", () => resolveV3CaptureConsent(false));
  $("v3-capture-consent-dialog").addEventListener("cancel", (event) => { event.preventDefault(); resolveV3CaptureConsent(false); });
  document.querySelectorAll(".nav-button").forEach((button) => button.addEventListener("click", () => switchView(button.dataset.view)));
  $("home-add-button").addEventListener("click", () => {
    if (state.savedDraft) { void restoreSavedObservationDraft().catch(() => status(t("draftSaveFailure"), "error")); return; }
    field() ? switchView("add") : openFieldDialog();
  });
  $("home-view-records").addEventListener("click", () => switchView("records"));
  $("records-add-button").addEventListener("click", () => {
    if (state.savedDraft) { void restoreSavedObservationDraft().catch(() => status(t("draftSaveFailure"), "error")); return; }
    switchView("add");
  });
  $("resume-draft-button").addEventListener("click", () => restoreSavedObservationDraft().catch(() => status(t("draftSaveFailure"), "error")));
  $("discard-draft-button").addEventListener("click", () => discardSavedObservationDraft());
  $("open-camera").addEventListener("click", requestCamera);
  $("run-plant-analysis").addEventListener("click", () => analyzeSelectedPlantPhoto());
  $("close-camera").addEventListener("click", stopCamera);
  $("capture-photo").addEventListener("click", async () => {
    try { const blob = await normalizeImage($("camera-video"), { message: t }); setPhoto(blob); stopCamera(); scheduleObservationDraftSave(); status(t("photoPrepared")); }
    catch (error) { status(error.message, "error"); }
  });
  $("photo-file").addEventListener("change", async (event) => {
    const [file] = event.target.files ?? [];
    if (!file) return;
    try { setPhoto(await normalizeImage(file, { message: t })); scheduleObservationDraftSave(); status(t("photoPrepared")); }
    catch (error) { status(error.message || t("photoOpenFailure"), "error"); }
    finally { event.target.value = ""; }
  });
  $("remove-photo").addEventListener("click", () => { setPhoto(null); scheduleObservationDraftSave(); status(t("photoRemovedFromDraft")); });
  $("inspection-form").addEventListener("input", (event) => {
    if (event.target.id === "observation-note") $("note-count").textContent = t("noteCounter", { count: numberFormat().format(event.target.value.length) });
    renderSaveReview();
    scheduleObservationDraftSave();
  });
  $("inspection-form").addEventListener("change", () => { renderSaveReview(); scheduleObservationDraftSave(); });
  const signInputs = [...document.querySelectorAll('input[name="observed-sign"]')];
  const specialSignValues = new Set(["none", "unsure"]);
  for (const input of signInputs) input.addEventListener("change", () => {
    if (input.checked && specialSignValues.has(input.value)) {
      for (const sibling of signInputs) if (sibling !== input) sibling.checked = false;
    } else if (input.checked) {
      for (const sibling of signInputs) if (specialSignValues.has(sibling.value)) sibling.checked = false;
    }
    const otherSelected = signInputs.some((item) => item.checked && item.value === "other");
    $("other-sign-wrap").hidden = !otherSelected;
    if (!otherSelected) $("other-sign-detail").value = "";
    scheduleObservationDraftSave();
  });
  $("add-location").addEventListener("click", requestLocation);
  $("clear-location").addEventListener("click", () => { clearLocation(); renderSaveReview(); scheduleObservationDraftSave(); });
  $("inspection-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const draftField = state.fields.find((item) => item.id === state.draftFieldId);
    if (!draftField) { status(t("fieldRequired"), "error"); openFieldDialog(); return; }
    const farmerReport = readFarmerReport();
    if (!state.photoBlob && !$("observation-note").value.trim() && !farmerReport.signs.length) { status(t("observationNeedsContent"), "error"); return; }
    const form = $("inspection-form");
    const controls = [...form.querySelectorAll("button, input, select, textarea")];
    const priorDisabled = controls.map((control) => control.disabled);
    for (const control of controls) control.disabled = true;
    state.manualSaveInProgress = true;
    let saved;
    try {
      if (state.draftSaveTimer !== null) window.clearTimeout(state.draftSaveTimer);
      state.draftSaveTimer = null;
      const saveRevision = ++state.draftRevision;
      await state.draftWriteQueue.catch(() => {});
      if (saveRevision !== state.draftRevision) throw new Error("Observation changed while it was being saved.");
      saved = await state.db.saveInspection({
        fieldId: draftField.id,
        photoBlob: state.photoBlob,
        note: $("observation-note").value,
        gps: state.gps,
        farmerReport,
        followUp: readFollowUp(),
        plantModelResult: state.plantModelResult,
        consumeObservationDraft: true,
      });
    } catch {
      state.manualSaveInProgress = false;
      controls.forEach((control, index) => { control.disabled = priorDisabled[index]; });
      status(t("saveFailure"), "error");
      return;
    }
    state.manualSaveInProgress = false;
    clearDraft();
    state.savedDraft = null;
    state.draftFieldId = null;
    renderResumeDraftCard();
    state.selectedRecordId = saved.id;
    status(saved.plantModelResult ? "Observation and selected-plant model result saved on this phone." : t("saveSuccess"));
    try { await refreshScreen(); switchView("records"); }
    catch { status(t("saveDisplayFailure"), "error"); }
    finally { controls.forEach((control, index) => { control.disabled = priorDisabled[index]; }); }
  });
  $("export-field").addEventListener("click", () => downloadField().catch(() => status(t("exportFailure"), "error")));
  $("delete-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!state.pendingDeleteId) return;
    try {
      const id = state.pendingDeleteId;
      const deleted = await state.db.deleteInspection(id);
      $("delete-dialog").close(); state.pendingDeleteId = null;
      if (state.selectedRecordId === id) state.selectedRecordId = null;
      await refreshScreen(); status(deleted ? t("deleteSuccess") : t("deleteAlready"));
    } catch { status(t("deleteFailure"), "error"); }
  });
  $("language-select").addEventListener("change", (event) => {
    state.language = activeLanguage(event.target.value).lang;
    applyLocale();
    let persisted = false;
    try { persisted = saveLanguage(window.localStorage, state.language); } catch { persisted = false; }
    if (!persisted) status(t("languagePreferenceFailure"), "error");
  });
  $("about-toggle").addEventListener("click", (event) => {
    const panel = $("about-panel"); panel.hidden = !panel.hidden;
    event.currentTarget.setAttribute("aria-expanded", String(!panel.hidden));
  });
}

async function start() {
  try { state.language = loadLanguage(window.localStorage); } catch { state.language = "en"; }
  applyLocale();
  bindUI();
  try {
    state.db = await openNotebook();
    state.clientId = getClientId();
    await state.db.interruptOpenSessions({ clientId: state.clientId });
    configureCaptureService();
    try {
      const recovered = await state.v3Demo.recoverInterruptedCaptures();
      if (recovered.length) {
        $("v3-demo-state").textContent = t("farmerRecoveryDone", { count: recovered.length });
        $("v3-demo-message").textContent = t("farmerRecoveryDone", { count: recovered.length });
      }
    } catch {
      $("v3-demo-message").textContent = t("farmerManualStillAvailable");
    }
    await refreshFields(preference("greenguard-active-field"));
    state.savedDraft = await state.db.getObservationDraft();
    if (state.savedDraft && !state.fields.some((item) => item.id === state.savedDraft.fieldId)) {
      await state.db.deleteObservationDraft();
      state.savedDraft = null;
    }
    renderResumeDraftCard();
    if (state.fields.length === 0) openFieldDialog();
  } catch (error) {
    status(t("storageOpenFailure"), "error");
    $("save-inspection").disabled = true;
    $("open-field-dialog").disabled = true;
  }
  if ("serviceWorker" in navigator && window.isSecureContext) {
    navigator.serviceWorker.register("./sw.js", { scope: "./" }).catch(() => status(t("offlineCacheFailure"), "error"));
  }
}

function getClientId() {
  try {
    const existing = sessionStorage.getItem("greenguard-phone-client-id");
    if (existing && /^[A-Za-z0-9_-]{1,64}$/.test(existing)) return existing;
    const created = opaqueId();
    sessionStorage.setItem("greenguard-phone-client-id", created);
    return created;
  } catch { return opaqueId(); }
}

function flushObservationDraftSave() {
  if (!state.db || state.manualSaveInProgress || state.currentView !== "add" || !state.draftFieldId || !hasUnsavedDraft()) return;
  if (state.draftSaveTimer !== null) window.clearTimeout(state.draftSaveTimer);
  state.draftSaveTimer = null;
  const revision = ++state.draftRevision;
  void persistObservationDraft(revision);
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    flushObservationDraftSave();
    if (state.cameraSession?.isActive || state.cameraSession?.isStarting) {
      stopCamera();
      status(t("cameraPaused"));
    }
  }
});

window.addEventListener("pagehide", () => {
  flushObservationDraftSave();
  stopCamera();
  state.v3Demo?.close();
  state.phoneBleV3CaptureBridge?.close();
  state.phoneBleV3CaptureCoordinator?.close();
  state.phoneBleV3?.close();
  if (state.photoUrl) URL.revokeObjectURL(state.photoUrl);
  if (state.detailUrl) URL.revokeObjectURL(state.detailUrl);
});
start();
