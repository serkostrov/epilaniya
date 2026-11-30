type SourceIdentityVisit = Readonly<{
  [field: string]: unknown;
  recordID: unknown;
  network_id?: unknown;
  branch_id?: unknown;
  origin?: unknown;
  employee_id?: unknown;
  source_legacy_visit_id?: unknown;
  source_key?: unknown;
  source_file_sha256?: unknown;
  source_content_hash?: unknown;
}>;

type SourceIdentityArchive = Readonly<{
  [field: string]: unknown;
  recordID: unknown;
  network_id?: unknown;
  branch_id?: unknown;
  visit_id?: unknown;
  source_key?: unknown;
  source_file_sha256?: unknown;
  content_hash?: unknown;
  employee_candidate_id?: unknown;
}>;

const reference = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d*$/u.test(value);
const sourceHash = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

/**
 * Display identity only, from an archive row read in the current actor scope.
 * A source candidate never changes business employee_id or slot authorization.
 */
export function calendarSourceEmployeeCandidateId(
  visit: SourceIdentityVisit,
  source: SourceIdentityArchive | null | undefined,
): string | undefined {
  if (
    visit.origin !== "import" ||
    (visit.employee_id != null && visit.employee_id !== "") ||
    !source ||
    !reference(visit.recordID) ||
    !reference(visit.source_legacy_visit_id) ||
    !reference(visit.network_id) ||
    !reference(visit.branch_id) ||
    visit.source_legacy_visit_id !== source.recordID ||
    source.visit_id !== visit.recordID ||
    source.network_id !== visit.network_id ||
    source.branch_id !== visit.branch_id ||
    !reference(source.employee_candidate_id) ||
    !sourceHash(visit.source_key) ||
    !sourceHash(visit.source_file_sha256) ||
    !sourceHash(visit.source_content_hash) ||
    visit.source_key !== source.source_key ||
    visit.source_file_sha256 !== source.source_file_sha256 ||
    visit.source_content_hash !== source.content_hash
  )
    return undefined;
  return source.employee_candidate_id;
}

/** Duplicate source or visit identities are ambiguous even when their IDs agree. */
export function calendarSourceEmployeeCandidates(
  visits: readonly SourceIdentityVisit[],
  archive: readonly SourceIdentityArchive[],
): Map<string, string> {
  const bySource = new Map<string, SourceIdentityArchive>();
  const ambiguousSources = new Set<string>();
  for (const source of archive) {
    if (!reference(source.recordID)) continue;
    if (bySource.has(source.recordID)) ambiguousSources.add(source.recordID);
    bySource.set(source.recordID, source);
  }
  const candidates = new Map<string, string>();
  const seenVisits = new Set<string>();
  for (const visit of visits) {
    if (!reference(visit.recordID)) continue;
    if (seenVisits.has(visit.recordID)) {
      candidates.delete(visit.recordID);
      continue;
    }
    seenVisits.add(visit.recordID);
    const sourceId = visit.source_legacy_visit_id;
    if (!reference(sourceId) || ambiguousSources.has(sourceId)) continue;
    const candidate = calendarSourceEmployeeCandidateId(
      visit,
      bySource.get(sourceId),
    );
    if (candidate) candidates.set(visit.recordID, candidate);
  }
  return candidates;
}
