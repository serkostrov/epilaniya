export function getLeadTimelineKey(leadId: string, networkId: string) {
  return (index: number, previous: { nextCursor: string | null } | null) => {
    if (index > 0 && !previous?.nextCursor) return null;
    const params = new URLSearchParams({ networkId, limit: "50" });
    if (previous?.nextCursor) params.set("cursor", previous.nextCursor);
    return `/v1/leads/${leadId}/timeline?${params}`;
  };
}
