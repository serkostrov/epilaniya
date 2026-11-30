/** A source refresh never takes ownership of a stage edited in the CRM. */
export function planAmocrmStageMerge({baselineStageId, currentStageId, sourceStageId,
  hasLocalStageHistory = false, locallyOwned = false}) {
  if (locallyOwned || hasLocalStageHistory || !baselineStageId || currentStageId !== baselineStageId)
    return {stageId: currentStageId, localOwner: true, conflict: currentStageId !== sourceStageId};
  return {stageId: sourceStageId, localOwner: false, conflict: false};
}
