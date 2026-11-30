export function validGiftStatusRequest(
  request: Record<string, unknown>,
  networkId: string,
  leadId: string,
) {
  return (
    request.mode === "gift_wheel_status" &&
    request.networkId === networkId &&
    request.leadId === leadId &&
    typeof request.giftCode === "string" &&
    /^[A-F0-9]{32}$/.test(request.giftCode) &&
    ["confirmed", "used"].includes(String(request.giftState)) &&
    typeof request.expectedGiftRevision === "number" &&
    Number.isInteger(request.expectedGiftRevision) &&
    request.expectedGiftRevision > 0
  );
}
