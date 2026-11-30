const prefix = "epilaniya:calendar-branch:v1";

export function calendarBranchKey(userId: string, networkId: string) {
  return `${prefix}:${userId}:${networkId}`;
}

export function readCalendarBranch(
  userId: string,
  networkId: string,
  availableIds: readonly string[],
): string | null {
  const key = calendarBranchKey(userId, networkId);
  try {
    const saved = window.localStorage.getItem(key) ?? "";
    if (saved && availableIds.includes(saved)) return saved;
    if (saved) window.localStorage.removeItem(key);
  } catch {
    // A blocked storage API must not prevent the journal from opening.
    return null;
  }
  return "";
}

export function saveCalendarBranch(
  userId: string,
  networkId: string,
  branchId: string,
) {
  try {
    window.localStorage.setItem(calendarBranchKey(userId, networkId), branchId);
  } catch {
    // The in-memory selection still works for this session.
  }
}
