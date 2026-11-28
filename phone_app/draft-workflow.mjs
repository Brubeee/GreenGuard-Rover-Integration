export function draftHasChanges({ photoBlob = null, note = "", gps = null, farmerReport = null, followUp = null } = {}) {
  const hasReport = Boolean(farmerReport && (
    farmerReport.plantPart || farmerReport.confidence || String(farmerReport.otherSign ?? "").trim()
    || (Array.isArray(farmerReport.signs) && farmerReport.signs.length)
  ));
  const hasFollowUp = Boolean(followUp && (followUp.action || followUp.dueDate));
  return Boolean(photoBlob || String(note).trim() || gps || hasReport || hasFollowUp);
}

export function needsFieldSwitchChoice({ draftFieldId, targetFieldId, dirty }) {
  if (!targetFieldId || targetFieldId === draftFieldId) return false;
  return Boolean(dirty && draftFieldId);
}

export function resolveDraftFieldChoice({ draftFieldId, targetFieldId, currentView, choice }) {
  if (choice === "keep") {
    if (!draftFieldId) throw new TypeError("A draft field is required to keep the draft.");
    return { fieldId: draftFieldId, draftFieldId, discardDraft: false };
  }
  if (choice === "discard") {
    if (!targetFieldId) throw new TypeError("A target field is required to discard and switch.");
    return { fieldId: targetFieldId, draftFieldId: currentView === "add" ? targetFieldId : null, discardDraft: true };
  }
  throw new TypeError("Choose to keep the draft or discard it before switching fields.");
}
