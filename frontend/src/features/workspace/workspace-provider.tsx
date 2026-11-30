"use client";
import { ErrorEventScope } from "./error-event-scope";
import {
  createContext,
  use,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { usePathname, useRouter } from "next/navigation";
import useSWR, { SWRConfig } from "swr";
import { fetcher, recordPath, ApiError } from "@/lib/api";
import { dealSchemaLabels } from "@/lib/deal-labels";
import type { Identity, Schema, RecordPage, RecordData } from "@/lib/types";
import { AppShell } from "@/features/shell/app-shell";
import { masterScheduleNavigation, navigation } from "@/features/shell/navigation";
import { isMasterScheduleOnly } from "@/features/calendar/master-schedule-access";
import { VisitNotificationProvider } from "./visit-notifications";
import {
  ErrorState,
  LoadingState,
  EmptyState,
} from "@/components/shared/async-state";
import { Button } from "@/components/ui/button";
import { readCalendarBranch, saveCalendarBranch } from "./branch-preference";

export type Workspace = {
  networkId: string;
  branchId: string;
  setBranchId?: (id: string) => void;
  timeZone: string;
  schema: Schema;
  branches: RecordData[];
  identity: Identity;
};
export const WorkspaceContext = createContext<Workspace | null>(null);
const schemaFetcher = (path: string) => fetcher<Schema>(path).then(dealSchemaLabels);
export function useWorkspace() {
  const value = use(WorkspaceContext);
  if (!value) throw new Error("WorkspaceProvider is required");
  return value;
}

function NetworkWorkspace({
  identity,
  networkId,
  children,
  logoutPath,
}: {
  identity: Identity;
  networkId: string;
  children: ReactNode;
  logoutPath: string;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const [branchByPath, setBranchByPath] = useState<Record<string, string>>({});
  const [restoredScope, setRestoredScope] = useState("");
  const restoredActor = useRef("");
  const schema = useSWR<Schema>(`/v1/schema?networkId=${networkId}`, schemaFetcher);
  const masterScheduleOnly = schema.data ? isMasterScheduleOnly(schema.data) : false;
  useLayoutEffect(() => {
    if (masterScheduleOnly && !["/calendar", "/my-payroll"].includes(pathname)) router.replace("/calendar");
  }, [masterScheduleOnly, pathname, router]);
  const branches = useSWR<RecordPage>(
    schema.data ? masterScheduleOnly
      ? `/v1/my-schedule-context?${new URLSearchParams({ networkId })}`
      : recordPath("branches", networkId, { limit: 500 }) : null,
    fetcher,
  );
  const available = branches.data?.records ?? [];
  const availableIds = JSON.stringify(
    available.map((branch) => branch.recordID),
  );
  const selectionScope = JSON.stringify([
    identity.userId,
    networkId,
    availableIds,
  ]);
  const actorScope = JSON.stringify([identity.userId, networkId]);
  const branchesReady = Boolean(branches.data);
  const schemaReady = Boolean(schema.data);
  useLayoutEffect(() => {
    if (!branchesReady || !schemaReady) return;
    const saved = readCalendarBranch(
      identity.userId,
      networkId,
      available.map((branch) => branch.recordID),
    );
    const sameActor = restoredActor.current === actorScope;
    restoredActor.current = actorScope;
    setBranchByPath((current) => ({
      ...(sameActor ? current : {}),
      "/calendar":
        saved ??
        (sameActor &&
        available.some((branch) => branch.recordID === current["/calendar"])
          ? current["/calendar"]
          : ""),
    }));
    setRestoredScope(selectionScope);
  }, [actorScope, availableIds, selectionScope, branchesReady, schemaReady]);
  if (schema.error || branches.error)
    return (
      <WorkspaceFailure
        error={schema.error ?? branches.error}
        retry={() => {
          void schema.mutate();
          void branches.mutate();
        }}
      />
    );
  if (!schema.data || !branches.data || restoredScope !== selectionScope)
    return <LoadingState />;
  const selectedBranch = branchByPath[pathname];
  // An explicit all-branches choice also shows network-wide tasks.
  const allTaskBranches = pathname === "/hints" && selectedBranch === "";
  const effectiveBranch = available.some((b) => b.recordID === selectedBranch)
    ? selectedBranch
    : available.length === 1 && !allTaskBranches
      ? available[0].recordID
      : "";
  const branchZones = [
    ...new Set(available.map((b) => String(b.timezone ?? "UTC"))),
  ];
  const zone = String(
    available.find((b) => b.recordID === effectiveBranch)?.timezone ??
      (branchZones.length === 1 ? branchZones[0] : "UTC"),
  );
  // Keep the last journal branch while navigating elsewhere in the open CRM.
  // An authorized branch change remounts the watcher with a fresh baseline.
  const notificationBranch =
    available.find((b) => b.recordID === branchByPath["/calendar"]) ??
    available[0];
  const canReadVisits =
    !schema.data.permissions.readableModules ||
    schema.data.permissions.readableModules.includes("visits");
  const changeBranch = (id: string) => {
    if (!id || available.some((branch) => branch.recordID === id)) {
      setBranchByPath((current) => ({ ...current, [pathname]: id }));
      if (pathname === "/calendar" && id)
        saveCalendarBranch(identity.userId, networkId, id);
    }
  };
  const canUseChats = schema.data.actor.superuser ||
    schema.data.actor.roles.includes("epilaniya-administrator");
  const visibleNavigation = canUseChats
    ? navigation
    : navigation.filter((item) => item.href !== "/communications");
  return (
    <WorkspaceContext
      value={{
        networkId,
        branchId: effectiveBranch,
        setBranchId: changeBranch,
        timeZone: zone,
        schema: schema.data,
        branches: available,
        identity,
      }}
    >
      <ErrorEventScope actorId={identity.userId} networkId={networkId} branchId={effectiveBranch || undefined} />
      {canReadVisits && notificationBranch ? (
        <VisitNotificationProvider
          key={`${identity.userId}:${networkId}:${notificationBranch.recordID}`}
          scope={{
            userId: identity.userId,
            networkId,
            branchId: notificationBranch.recordID,
          }}
          branchName={String(notificationBranch.name ?? "Филиал")}
        >
          <AppShell
            pathname={pathname}
            logoutPath={logoutPath}
            identity={identity}
            allowedModules={schema.data.permissions?.readableModules}
            navigation={visibleNavigation}
          >
            {children}
          </AppShell>
        </VisitNotificationProvider>
      ) : (
        <AppShell
          pathname={pathname}
          logoutPath={logoutPath}
          identity={identity}
          allowedModules={masterScheduleOnly ? undefined : schema.data.permissions?.readableModules}
          navigation={masterScheduleOnly ? masterScheduleNavigation : visibleNavigation}
        >
          {masterScheduleOnly && !["/calendar", "/my-payroll"].includes(pathname) ? <LoadingState /> : children}
        </AppShell>
      )}
    </WorkspaceContext>
  );
}
function WorkspaceFailure({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  if (error instanceof ApiError && error.status === 401)
    return (
      <main className="mx-auto flex min-h-screen max-w-lg flex-col justify-center gap-6 p-8">
        <h1 className="text-2xl font-semibold">
          Войдите в рабочее пространство
        </h1>
        <p className="text-muted-foreground">
          Сессия завершилась. После входа данные снова будут доступны.
        </p>
        <Button asChild>
          <a href="/auth/login">Войти</a>
        </Button>
      </main>
    );
  return (
    <main className="mx-auto max-w-2xl p-8">
      <ErrorState
        error={
          error instanceof Error ? error.message : "Не удалось загрузить данные"
        }
        onRetry={retry}
      />
    </main>
  );
}
function WorkspaceLoader({ children, logoutPath }: { children: ReactNode; logoutPath: string }) {
  const identity = useSWR<Identity>("/v1/me", fetcher);
  if (identity.error)
    return (
      <WorkspaceFailure
        error={identity.error}
        retry={() => {
          void identity.mutate();
        }}
      />
    );
  const currentIdentity = identity.data;
  if (!currentIdentity) return <LoadingState />;
  // The owner-facing workspace has one working network. Technical users may
  // also access TEST; keep it out of the ordinary workspace when both exist.
  const workingNetwork = currentIdentity.networkOptions?.find(
    (option) =>
      option.name === "Эпилания" &&
      currentIdentity.networks.includes(option.recordID),
  );
  const networkId =
    workingNetwork?.recordID ?? currentIdentity.networks[0] ?? "";
  if (!networkId)
    return (
      <main className="mx-auto flex min-h-screen max-w-xl flex-col justify-center gap-6 p-8">
        <EmptyState
          title="Нет назначения в сети"
          description="Попросите руководителя добавить вашу учётную запись в сеть и назначить доступ к филиалу."
        />
        <form method="post" action={logoutPath}>
          <Button type="submit" variant="outline">
            Выйти
          </Button>
        </form>
      </main>
    );
  return (
    <SWRConfig
      key={`${currentIdentity.userId}:${networkId}`}
      value={{ provider: () => new Map() }}
    >
      <NetworkWorkspace identity={currentIdentity} networkId={networkId} logoutPath={logoutPath}>
        {children}
      </NetworkWorkspace>
    </SWRConfig>
  );
}
export function WorkspaceProvider({ children, logoutPath = "/account/crm-logout" }: { children: ReactNode; logoutPath?: string }) {
  // /v1/me lives in the outer cache; network data uses the keyed actor cache.
  return (
    <SWRConfig
      value={{
        provider: () => new Map(),
        shouldRetryOnError: false,
        revalidateOnFocus: true,
        dedupingInterval: 1500,
      }}
    >
      <WorkspaceLoader logoutPath={logoutPath}>{children}</WorkspaceLoader>
    </SWRConfig>
  );
}
