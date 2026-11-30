/** Imported visits can lack a verified monetary state; missing is not unpaid. */
export function unknownVisitPaymentLabel(value: unknown): string | undefined {
  return value == null || value === "" ? "Нет сведений об оплате" : undefined;
}
