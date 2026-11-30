"use client";

import {
  createContext,
  use,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { Bell, BellOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { api, recordPath } from "@/lib/api";
import type { CursorRecordPage } from "@/lib/types";
import { createVisitWatch, type VisitWatchScope } from "./visit-watch";

type Permission = NotificationPermission | "unsupported";
type Control = {
  enabled: boolean;
  permission: Permission;
  branchName: string;
  toggle: () => void;
};

const ControlContext = createContext<Control | null>(null);
const POLL_MS = 15000;

function preferenceKey(scope: VisitWatchScope) {
  return `epilaniya:visit-notifications:v1:${scope.userId}:${scope.networkId}:${scope.branchId}`;
}

function storedPreference(key: string) {
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function savePreference(key: string, enabled: boolean) {
  try {
    window.localStorage.setItem(key, enabled ? "1" : "0");
  } catch {
    // Private browsing can deny storage; the current tab still works.
  }
}

export function VisitNotificationProvider({
  children,
  scope,
  branchName,
}: {
  children: ReactNode;
  scope: VisitWatchScope;
  branchName: string;
}) {
  const key = preferenceKey(scope);
  const mounted = useRef(false);
  const notices = useRef(new Set<Notification>());
  const [ready, setReady] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [permission, setPermission] = useState<Permission>("unsupported");

  useEffect(() => {
    mounted.current = true;
    const supported = "Notification" in window && window.isSecureContext;
    const current = supported ? Notification.permission : "unsupported";
    setPermission(current);
    setEnabled(current === "granted" && storedPreference(key));
    setReady(true);
    const refreshPermission = () => {
      if (!supported) return;
      const next = Notification.permission;
      setPermission(next);
      if (next !== "granted") setEnabled(false);
    };
    window.addEventListener("focus", refreshPermission);
    return () => {
      mounted.current = false;
      window.removeEventListener("focus", refreshPermission);
    };
  }, [key]);

  useLayoutEffect(() => {
    if (!ready || !enabled || permission !== "granted") return;
    const watch = createVisitWatch({
      scope: {
        userId: scope.userId,
        networkId: scope.networkId,
        branchId: scope.branchId,
      },
      read: async (current, query, signal) => {
        const page = await api<CursorRecordPage>(
          recordPath("visits", current.networkId, {
            "filter.branch_id": current.branchId,
            ...(query.fromCreatedAt
              ? { "from.createdAt": query.fromCreatedAt }
              : {}),
            sort: "createdAt",
            direction: query.direction,
            limit: query.limit,
            pagination: "cursor",
            cursor: query.cursor,
          }),
          { signal },
        );
        return {
          hasMore: page.hasMore,
          nextCursor: page.nextCursor,
          records: page.records.map((record) => ({
            recordID: record.recordID,
            createdAt: String(record.createdAt),
            networkId: String(record.network_id),
            branchId: String(record.branch_id),
          })),
        };
      },
      onNew: (count) => {
        if (Notification.permission !== "granted") {
          setPermission(Notification.permission);
          setEnabled(false);
          return;
        }
        try {
          const notice = new Notification(
            count === 1 ? "Новая запись" : `Новых записей: ${count}`,
            {
              body: `Филиал: ${branchName.slice(0, 80)}`,
              tag: `epilaniya-visits:${key}`,
            },
          );
          notices.current.add(notice);
          notice.onclose = () => notices.current.delete(notice);
          notice.onclick = () => window.focus();
        } catch {
          setEnabled(false);
        }
      },
    });
    void watch.check();
    const timer = window.setInterval(() => void watch.check(), POLL_MS);
    return () => {
      window.clearInterval(timer);
      watch.stop();
      for (const notice of notices.current) notice.close();
      notices.current.clear();
    };
  }, [
    ready,
    enabled,
    permission,
    scope.userId,
    scope.networkId,
    scope.branchId,
    branchName,
    key,
  ]);

  const toggle = () => {
    if (enabled) {
      savePreference(key, false);
      setEnabled(false);
      return;
    }
    if (permission === "unsupported" || permission === "denied") return;
    // Browser permission is requested only from this explicit click.
    const decision =
      Notification.permission === "granted"
        ? Promise.resolve("granted" as NotificationPermission)
        : Notification.requestPermission();
    void decision
      .then((next) => {
        if (!mounted.current) return;
        setPermission(next);
        const accepted = next === "granted";
        savePreference(key, accepted);
        setEnabled(accepted);
      })
      .catch(() => {
        if (mounted.current) setEnabled(false);
      });
  };

  return (
    <ControlContext value={{ enabled, permission, branchName, toggle }}>
      {children}
    </ControlContext>
  );
}

export function VisitNotificationButton({
  presentation = "full",
}: {
  presentation?: "full" | "icon";
}) {
  const control = use(ControlContext);
  if (!control) return null;
  const blocked = control.permission === "denied";
  const unsupported = control.permission === "unsupported";
  const label = unsupported
    ? "Уведомления недоступны"
    : blocked
      ? "Уведомления заблокированы"
      : control.enabled
        ? "Выключить уведомления"
        : "Включить уведомления";
  if (presentation === "icon") {
    const unavailable = blocked || unsupported;
    const enabled = control.enabled && !unavailable;
    const description = `${label} · ${control.branchName}${blocked ? ". Разрешите уведомления для CRM в настройках браузера" : ""}`;
    return (
      <div className="mb-3 flex justify-center">
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label={description}
              aria-pressed={enabled}
              aria-disabled={unavailable || undefined}
              onClick={unavailable ? undefined : control.toggle}
            >
              {enabled ? (
                <Bell aria-hidden="true" />
              ) : (
                <BellOff aria-hidden="true" />
              )}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right" sideOffset={12} className="break-words">
            {description}
          </TooltipContent>
        </Tooltip>
      </div>
    );
  }
  return (
    <div className="mb-3 flex min-w-0 flex-col gap-1">
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="w-full justify-start"
        disabled={blocked || unsupported}
        title={
          blocked
            ? "Разрешите уведомления для CRM в настройках браузера"
            : label
        }
        onClick={control.toggle}
      >
        {control.enabled ? (
          <BellOff data-icon="inline-start" />
        ) : (
          <Bell data-icon="inline-start" />
        )}
        <span className="truncate">{label}</span>
      </Button>
      <p
        className="truncate text-xs text-muted-foreground"
        title={control.branchName}
      >
        Новые визиты · {control.branchName}
      </p>
    </div>
  );
}
