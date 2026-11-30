export function safeAmoMediaUrl(value?: string) {
  if (!value || /[\\\r\n]/.test(value)) return undefined;
  // Demo assets are bundled with Storybook. Remote/provider URLs are never used.
  if (/^\/imbox-demo\/[a-z0-9.-]+$/.test(value)) return value;
  try {
    const url = new URL(value, "https://crm.invalid");
    if (
      url.origin !== "https://crm.invalid" ||
      url.hash ||
      !/^\/api\/domain\/v1\/amo-inbox\/\d+\/messages\/\d+\/attachments\/\d{1,2}$/.test(
        url.pathname,
      )
    )
      return undefined;
    const keys = [...url.searchParams.keys()];
    if (
      new Set(keys).size !== keys.length ||
      keys.some((key) => !["networkId", "branchId"].includes(key))
    )
      return undefined;
    if (
      !["networkId", "branchId"].every((key) =>
        /^[1-9]\d*$/.test(url.searchParams.get(key) ?? ""),
      )
    )
      return undefined;
    return url.pathname + url.search;
  } catch {
    return undefined;
  }
}
export function amoDownloadUrl(value?: string) {
  const safe = safeAmoMediaUrl(value);
  return safe ? safe + (safe.includes("?") ? "&download=1" : "") : undefined;
}
export function amoFileSize(size?: number) {
  if (size === undefined || !Number.isFinite(size) || size < 0)
    return undefined;
  if (size < 1024) return `${size} Б`;
  return (
    new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 }).format(
      size / (size < 1048576 ? 1024 : 1048576),
    ) + (size < 1048576 ? " КБ" : " МБ")
  );
}
