import test from "node:test";
import assert from "node:assert/strict";
import { defaultInferenceProvider, UnavailableInferenceProvider, validateModelManifest } from "../model-provider.mjs";

function manifest(overrides = {}) {
  return {
    manifestVersion: 1,
    modelId: "candidate-1",
    modelVersion: "0.1",
    sha256: "a".repeat(64),
    format: "pytorch",
    licenseStatus: "unresolved",
    dataProvenanceStatus: "unresolved",
    classNames: ["maize_leaf_example"],
    cropClasses: { maize: ["maize_leaf_example"], wheat: [], paddy: [] },
    ...overrides,
  };
}

test("default inference provider keeps maize unavailable and wheat/paddy unsupported", async () => {
  assert.equal((await defaultInferenceProvider.analyze({ crop: "maize" })).state, "unavailable");
  for (const crop of ["wheat", "paddy"]) {
    const result = await defaultInferenceProvider.analyze({ crop });
    assert.equal(result.state, "unsupported");
    assert.deepEqual(result.suggestions, []);
    assert.equal("motionIntent" in result, false);
  }
  assert.throws(() => defaultInferenceProvider.describeCrop("soy"), /Choose maize/);
});

test("model manifest validation accepts metadata without enabling inference", async () => {
  const valid = validateModelManifest(manifest());
  assert.equal(valid.sha256, "a".repeat(64));
  const provider = new UnavailableInferenceProvider({ manifest: valid });
  assert.equal((await provider.analyze({ crop: "maize" })).state, "unavailable");
});

test("model manifest validation rejects unsafe or ambiguous metadata", () => {
  assert.throws(() => validateModelManifest(manifest({ sha256: "not-a-digest" })), /SHA-256/);
  assert.throws(() => validateModelManifest(manifest({ artifactUrl: "https://example.invalid/model" })), /unsupported shape/);
  assert.throws(() => validateModelManifest(manifest({ cropClasses: { maize: ["unknown"], wheat: [], paddy: [] } })), /from classNames/);
  assert.throws(() => validateModelManifest(manifest({ format: "download-on-launch" })), /format/);
});
