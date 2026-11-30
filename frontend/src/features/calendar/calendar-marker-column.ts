import type { CalendarEmployee, CalendarPointVisit } from "./calendar-board";

const normalizedName = (value: string) =>
  value
    .normalize("NFKC")
    .trim()
    .replace(/\s+/gu, " ")
    .toLocaleLowerCase("ru")
    .replaceAll("ё", "е");
const fullNameWord = /^\p{L}{2,}(?:-\p{L}{2,})*$/u;
const hasPatronymic = (words: string[]) =>
  words.every((word) => fullNameWord.test(word)) &&
  ((words.length === 3 && /(?:ич|на)$/u.test(words[2])) ||
    (words.length === 4 && ["оглы", "кызы", "гызы"].includes(words[3])));

/** Display grouping only: the marker's unknown employee reference stays unchanged. */
export function calendarMarkerEmployeeColumn(
  marker: Pick<
    CalendarPointVisit,
    "employeeId" | "employeeCandidateId" | "employeeName"
  >,
  visibleEmployees: CalendarEmployee[],
  nameCandidates: CalendarEmployee[] = visibleEmployees,
): string | undefined {
  const visibleIds = new Set(visibleEmployees.map((employee) => employee.id));
  // A real reference owns the column even if its snapshot name differs.
  if (marker.employeeId)
    return visibleIds.has(marker.employeeId) ? marker.employeeId : undefined;
  // Archive candidates come from the scoped server resolver. An unresolved or
  // hidden candidate must not be guessed again against a smaller visible set.
  if (marker.employeeCandidateId !== undefined)
    return marker.employeeCandidateId &&
      visibleIds.has(marker.employeeCandidateId)
      ? marker.employeeCandidateId
      : undefined;
  const sourceName = normalizedName(marker.employeeName);
  if (!sourceName) return undefined;
  const uniqueVisibleId = (matches: CalendarEmployee[]) => {
    const ids = new Set(matches.map((employee) => employee.id));
    if (ids.size !== 1) return undefined;
    const id = [...ids][0];
    return visibleIds.has(id) ? id : undefined;
  };
  const exact = nameCandidates.filter(
    (employee) => normalizedName(employee.name) === sourceName,
  );
  if (exact.length) return uniqueVisibleId(exact);
  const words = sourceName.split(" ");
  if (words.length !== 2 || !words.every((word) => fullNameWord.test(word)))
    return undefined;
  // Resolve before applying the visible selection: filtering cannot remove ambiguity.
  const prefixMatches = nameCandidates.filter((employee) => {
    const full = normalizedName(employee.name).split(" ");
    return full[0] === words[0] && full[1] === words[1];
  });
  if (
    prefixMatches.length !== 1 ||
    !hasPatronymic(normalizedName(prefixMatches[0].name).split(" "))
  )
    return undefined;
  return uniqueVisibleId(prefixMatches);
}
