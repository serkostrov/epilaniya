type SidebarStorage = Pick<Storage, "getItem" | "setItem">;

export const sidebarPreferenceKey = (userId: string) =>
  `epilaniya:sidebar:v1:${encodeURIComponent(userId)}`;

function browserStorage(): SidebarStorage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

export function readSidebarCollapsed(
  userId: string,
  storage = browserStorage(),
) {
  try {
    return storage?.getItem(sidebarPreferenceKey(userId)) === "1";
  } catch {
    return false;
  }
}

export function saveSidebarCollapsed(
  userId: string,
  collapsed: boolean,
  storage = browserStorage(),
) {
  try {
    storage?.setItem(sidebarPreferenceKey(userId), collapsed ? "1" : "0");
  } catch {
    // Storage can be unavailable; the current shell still responds to its toggle.
  }
}

export const fullWidthWorkspace = (pathname: string) =>
  pathname === "/calendar" || pathname === "/leads";
