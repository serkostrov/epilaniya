const identities = (proof,plural,singular) =>
  (Array.isArray(proof[plural]) ? proof[plural] : [proof[singular]]).filter(value=>typeof value==='string' && /^[1-9]\d*$/.test(value));

function shares(left,right,plural,singular) {
  const keys = new Set(identities(left,plural,singular));
  return identities(right,plural,singular).some(value=>keys.has(value));
}

export function paidProofsConflict(left,right) {
  if (!left || !right) return false;
  if (shares(left,right,'useIds','useId')) return true;
  return left.sourceTenant===right.sourceTenant && (
    left.sourceRecordId===right.sourceRecordId || shares(left,right,'operationIds','operationId'));
}
