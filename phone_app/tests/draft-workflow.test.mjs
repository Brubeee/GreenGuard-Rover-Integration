import test from "node:test";
import assert from "node:assert/strict";
import { draftHasChanges, needsFieldSwitchChoice, resolveDraftFieldChoice } from "../draft-workflow.mjs";

test("farmer observation and follow-up choices also keep a field draft from being silently switched", () => {
  assert.equal(draftHasChanges({}), false);
  assert.equal(draftHasChanges({ note: "   \n " }), false);
  assert.equal(draftHasChanges({ note: " leaf looked pale " }), true);
  assert.equal(draftHasChanges({ photoBlob: new Blob(["photo"]) }), true);
  assert.equal(draftHasChanges({ gps: { latitude: 1, longitude: 2, accuracy: 3 } }), true);
  assert.equal(draftHasChanges({ farmerReport: { plantPart: "leaf", signs: [], confidence: null } }), true);
  assert.equal(draftHasChanges({ farmerReport: { signs: ["spots"] } }), true);
  assert.equal(draftHasChanges({ followUp: { action: "recheck", dueDate: null } }), true);
  assert.equal(draftHasChanges({ farmerReport: { signs: [], plantPart: null }, followUp: null }), false);
});

test("switching fields asks before moving a populated draft away from its starting field", () => {
  assert.equal(needsFieldSwitchChoice({ draftFieldId: "north", targetFieldId: "north", dirty: true }), false);
  assert.equal(needsFieldSwitchChoice({ draftFieldId: "north", targetFieldId: "south", dirty: false }), false);
  assert.equal(needsFieldSwitchChoice({ draftFieldId: "north", targetFieldId: "south", dirty: true }), true);
});

test("keep preserves the original draft field; discard resets its destination to the selected field", () => {
  assert.deepEqual(
    resolveDraftFieldChoice({ draftFieldId: "north", targetFieldId: "south", currentView: "add", choice: "keep" }),
    { fieldId: "north", draftFieldId: "north", discardDraft: false },
  );
  assert.deepEqual(
    resolveDraftFieldChoice({ draftFieldId: "north", targetFieldId: "south", currentView: "add", choice: "discard" }),
    { fieldId: "south", draftFieldId: "south", discardDraft: true },
  );
  assert.deepEqual(
    resolveDraftFieldChoice({ draftFieldId: "north", targetFieldId: "south", currentView: "records", choice: "discard" }),
    { fieldId: "south", draftFieldId: null, discardDraft: true },
  );
  assert.throws(() => resolveDraftFieldChoice({ draftFieldId: "north", targetFieldId: "south", choice: "skip" }), /Choose to keep/);
});
