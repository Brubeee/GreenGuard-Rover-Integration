const MANIFEST_KEYS = [
  "manifestVersion", "modelId", "modelVersion", "sha256", "format",
  "licenseStatus", "dataProvenanceStatus", "classNames", "cropClasses",
];
const MANIFEST_CROPS = ["maize", "wheat", "paddy"];
const REVIEW_STATUSES = new Set(["reviewed", "unresolved"]);

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value, expected) {
  const keys = Object.keys(value);
  return keys.length === expected.length && expected.every((key) => Object.hasOwn(value, key));
}

function safeLabel(value, maxLength = 128) {
  return typeof value === "string" && value.length > 0 && value.length <= maxLength
    && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
}

/** Retained for old manifest consumers; it validates metadata but performs no model inference. */
export function validateModelManifest(manifest) {
  if (!isRecord(manifest) || !hasExactKeys(manifest, MANIFEST_KEYS)) throw new TypeError("Model manifest has an unsupported shape.");
  if (manifest.manifestVersion !== 1) throw new RangeError("Unsupported model manifest version.");
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(manifest.modelId)) throw new TypeError("Manifest modelId is invalid.");
  if (!safeLabel(manifest.modelVersion, 64)) throw new TypeError("Manifest modelVersion is invalid.");
  if (typeof manifest.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(manifest.sha256)) throw new TypeError("Manifest sha256 must be a lowercase SHA-256 digest.");
  if (!new Set(["onnx", "tflite", "pytorch", "other"]).has(manifest.format)) throw new TypeError("Manifest format is unsupported.");
  if (!REVIEW_STATUSES.has(manifest.licenseStatus) || !REVIEW_STATUSES.has(manifest.dataProvenanceStatus)) {
    throw new TypeError("Manifest license and data provenance status must be reviewed or unresolved.");
  }
  if (!Array.isArray(manifest.classNames) || manifest.classNames.length > 256
      || manifest.classNames.some((name) => !safeLabel(name))
      || new Set(manifest.classNames).size !== manifest.classNames.length) {
    throw new TypeError("Manifest classNames must be unique, printable labels.");
  }
  if (!isRecord(manifest.cropClasses) || !hasExactKeys(manifest.cropClasses, MANIFEST_CROPS)) {
    throw new TypeError("Manifest cropClasses must name maize, wheat, and paddy.");
  }
  for (const crop of MANIFEST_CROPS) {
    const names = manifest.cropClasses[crop];
    if (!Array.isArray(names) || names.some((name) => !manifest.classNames.includes(name)) || new Set(names).size !== names.length) {
      throw new TypeError(`Manifest ${crop} classes must be unique names from classNames.`);
    }
  }
  return Object.freeze({
    ...manifest,
    classNames: Object.freeze([...manifest.classNames]),
    cropClasses: Object.freeze(Object.fromEntries(MANIFEST_CROPS.map((crop) => [crop, Object.freeze([...manifest.cropClasses[crop]])]))),
  });
}

/** Plant/crop support exposed by the supplied best.pt classifier. */
export const MODEL_CLASSES = Object.freeze([
  { plant: "apple", label: "Apple scab" },
  { plant: "apple", label: "Black rot" },
  { plant: "apple", label: "Cedar apple rust" },
  { plant: "apple", label: "Healthy" },
  { plant: "blueberry", label: "Healthy" },
  { plant: "cherry", label: "Powdery mildew" },
  { plant: "cherry", label: "Healthy" },
  { plant: "maize", label: "Cercospora / gray leaf spot" },
  { plant: "maize", label: "Common rust" },
  { plant: "maize", label: "Northern leaf blight" },
  { plant: "maize", label: "Healthy" },
  { plant: "grape", label: "Black rot" },
  { plant: "grape", label: "Esca (black measles)" },
  { plant: "grape", label: "Leaf blight" },
  { plant: "grape", label: "Healthy" },
  { plant: "orange", label: "Citrus greening" },
  { plant: "peach", label: "Bacterial spot" },
  { plant: "peach", label: "Healthy" },
  { plant: "bell_pepper", label: "Bacterial spot" },
  { plant: "bell_pepper", label: "Healthy" },
  { plant: "potato", label: "Early blight" },
  { plant: "potato", label: "Late blight" },
  { plant: "potato", label: "Healthy" },
  { plant: "raspberry", label: "Healthy" },
  { plant: "soybean", label: "Healthy" },
  { plant: "squash", label: "Powdery mildew" },
  { plant: "strawberry", label: "Leaf scorch" },
  { plant: "strawberry", label: "Healthy" },
  { plant: "tomato", label: "Bacterial spot" },
  { plant: "tomato", label: "Early blight" },
  { plant: "tomato", label: "Late blight" },
  { plant: "tomato", label: "Leaf mold" },
  { plant: "tomato", label: "Septoria leaf spot" },
  { plant: "tomato", label: "Spider mites" },
  { plant: "tomato", label: "Target spot" },
  { plant: "tomato", label: "Tomato yellow leaf curl virus" },
  { plant: "tomato", label: "Tomato mosaic virus" },
  { plant: "tomato", label: "Healthy" },
]);

export const MODEL_PLANTS = Object.freeze([
  { id: "apple", label: "Apple" },
  { id: "blueberry", label: "Blueberry" },
  { id: "cherry", label: "Cherry" },
  { id: "maize", label: "Maize" },
  { id: "grape", label: "Grape" },
  { id: "orange", label: "Orange" },
  { id: "peach", label: "Peach" },
  { id: "bell_pepper", label: "Bell pepper" },
  { id: "potato", label: "Potato" },
  { id: "raspberry", label: "Raspberry" },
  { id: "soybean", label: "Soybean" },
  { id: "squash", label: "Squash" },
  { id: "strawberry", label: "Strawberry" },
  { id: "tomato", label: "Tomato" },
].map((plant) => Object.freeze({
  ...plant,
  classIndices: Object.freeze(MODEL_CLASSES.flatMap((item, index) => item.plant === plant.id ? [index] : [])),
})));

export const MODEL_PLANT_IDS = Object.freeze(MODEL_PLANTS.map((plant) => plant.id));
export const LEGACY_CROPS = Object.freeze(["wheat", "paddy"]);
export const FIELD_CROPS = Object.freeze([...MODEL_PLANT_IDS, ...LEGACY_CROPS]);

export function plantForId(id) {
  return MODEL_PLANTS.find((plant) => plant.id === id) ?? null;
}

export function cropLabel(id) {
  return plantForId(id)?.label ?? ({ wheat: "Wheat", paddy: "Paddy" })[id] ?? String(id ?? "");
}

/** Compatibility boundary retained for legacy records and the notebook export. */
export class UnavailableInferenceProvider {
  constructor({ manifest = null } = {}) {
    this.manifest = manifest === null ? null : validateModelManifest(manifest);
  }

  describeCrop(crop) {
    if (crop === "maize") {
      return { state: "unavailable", label: "Analysis unavailable", detail: "No automatic analysis result is attached to this observation." };
    }
    if (crop === "wheat" || crop === "paddy") {
      return { state: "unsupported", label: "No model for this crop", detail: `The supplied checkpoint has no ${cropLabel(crop)} classes.` };
    }
    throw new RangeError("Choose maize, wheat, or paddy.");
  }

  async analyze({ crop }) {
    const boundary = this.describeCrop(crop);
    return Object.freeze({ ...boundary, suggestions: Object.freeze([]) });
  }
}

export class LocalPlantClassifierProvider extends UnavailableInferenceProvider {
  describeCrop(crop) {
    const plant = plantForId(crop);
    if (plant && crop !== "maize") {
      return { state: "available", label: "Selected-plant photo classifier available", detail: `A local image classifier is available for ${plant.label}; it classifies a whole image and does not locate or count plants.` };
    }
    return super.describeCrop(crop);
  }
}

export const defaultInferenceProvider = new UnavailableInferenceProvider();
