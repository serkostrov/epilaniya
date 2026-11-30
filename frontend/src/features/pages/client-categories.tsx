"use client";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import useSWR from "swr";
import type { RecordData } from "@/lib/types";
import { dateLabel, recordLabel } from "@/lib/format";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { ReferencePicker } from "@/features/records/reference-picker";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import {
  activeClientCategories,
  loadCategorySnapshot,
  type CategoryContext,
  type CategorySnapshot,
} from "./client-categories-model";
import { CategorySession } from "./client-categories-session";

type Props = { clientId: string; onSaved: (client: RecordData) => void };
export function ClientCategories(props: Props) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const readable = [
    "clients",
    "client_category_links",
    "client_categories",
  ].every(
    (handle) =>
      schema.modules.some((module) => module.handle === handle) &&
      (!schema.permissions.readableModules ||
        schema.permissions.readableModules.includes(handle)),
  );
  if (!readable) return null;
  const context = {
    userId: identity.userId,
    networkId,
    branchId,
    clientId: props.clientId,
  };
  const scope = JSON.stringify([context, schema.actor, schema.permissions]);
  return (
    <ScopedClientCategories
      key={scope}
      {...props}
      context={context}
      scope={scope}
      canEdit={schema.permissions.actions.includes("WF-01")}
    />
  );
}

function ScopedClientCategories({
  onSaved,
  context: initialContext,
  scope,
  canEdit,
}: Props & {
  context: CategoryContext;
  scope: string;
  canEdit: boolean;
}) {
  const { timeZone } = useWorkspace();
  const [context] = useState(initialContext);
  const id = useId(),
    active = useRef(false);
  const snapshot = useSWR<CategorySnapshot>(
    ["client-categories", scope],
    () => loadCategorySnapshot(context),
    { shouldRetryOnError: false },
  );
  const [session, setSession] = useState<CategorySession>();
  const [categoryId, setCategoryId] = useState("");
  const [pending, setPending] = useState(false),
    [unknown, setUnknown] = useState(false),
    [conflict, setConflict] = useState(false);
  const [error, setError] = useState(""),
    [storageError, setStorageError] = useState("");
  useLayoutEffect(() => {
    active.current = true;
    let current: CategorySession | undefined;
    if (canEdit) {
      try {
        current = new CategorySession(context, window.sessionStorage);
        setSession(current);
        setUnknown(current.intent?.state === "unknown");
        setConflict(current.intent?.state === "rejected");
      } catch (failure) {
        setStorageError(
          failure instanceof Error
            ? failure.message
            : "Не удалось прочитать операцию",
        );
      }
    }
    return () => {
      active.current = false;
      current?.stop();
    };
  }, [context, canEdit]);
  useEffect(() => {
    if (!pending && !unknown) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [pending, unknown]);

  const groups = snapshot.data ? activeClientCategories(snapshot.data) : [];
  const blocked =
    pending ||
    unknown ||
    conflict ||
    !session ||
    Boolean(storageError) ||
    !snapshot.data ||
    Boolean(snapshot.error) ||
    snapshot.isValidating;
  const clientActive = snapshot.data?.client.active === true;
  const hasManual = groups.some(
    ({ category, manualLinks }) =>
      category.recordID === categoryId && manualLinks.length > 0,
  );
  async function submit(request?: Record<string, unknown>) {
    if (!active.current || !session || session.pending) return;
    const body =
      session.intent?.state === "unknown" ? session.intent.request : request;
    if (!body || (!unknown && blocked)) return;
    setPending(true);
    setError("");
    const result = await session.submit(body);
    if (!active.current || "ignored" in result) return;
    setPending(false);
    setUnknown(session.intent?.state === "unknown");
    if ("snapshot" in result) {
      setConflict(false);
      setCategoryId("");
      void snapshot.mutate(result.snapshot, { revalidate: false });
      onSaved(result.snapshot.client);
    } else {
      setError(result.error);
      setConflict(result.conflict);
    }
  }
  async function reload() {
    try {
      const fresh = await snapshot.mutate();
      if (!active.current || !fresh) return;
      session?.resetRejected();
      setConflict(false);
      setError("");
      onSaved(fresh.client);
    } catch (failure) {
      if (active.current)
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось обновить категории",
        );
    }
  }
  function request(
    mode: "category_add" | "category_revoke",
    values: Record<string, unknown>,
  ) {
    return {
      networkId: context.networkId,
      clientId: context.clientId,
      expectedRevision: snapshot.data!.client.revision,
      mode,
      ...values,
    };
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>Категории</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {error || storageError ? (
          <Alert variant="destructive">
            <AlertDescription>{storageError || error}</AlertDescription>
          </Alert>
        ) : null}
        {unknown ? (
          <Alert>
            <AlertDescription>
              Итог запроса неизвестен. Повторите его без изменений.
            </AlertDescription>
          </Alert>
        ) : null}
        {snapshot.error ? (
          <ErrorState
            error={snapshot.error.message}
            onRetry={pending ? undefined : () => void reload()}
          />
        ) : !snapshot.data ? (
          <LoadingState label="Загружаем категории…" />
        ) : (
          <>
            <ClientCategoryList
              groups={groups}
              timeZone={timeZone}
              onRevoke={
                canEdit
                  ? (link) =>
                      void submit(
                        request("category_revoke", {
                          linkId: link.recordID,
                          expectedLinkRevision: link.revision,
                        }),
                      )
                  : undefined
              }
              disabled={blocked || !clientActive}
            />
            {canEdit ? (
              <form
                className="flex flex-col items-start gap-3 sm:flex-row sm:items-end"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!blocked && !hasManual && categoryId)
                    void submit(request("category_add", { categoryId }));
                }}
              >
                <FieldGroup className="flex-1">
                  <Field>
                    <FieldLabel htmlFor={`${id}-category`}>
                      Категория
                    </FieldLabel>
                    <ReferencePicker
                      id={`${id}-category`}
                      module="client_categories"
                      label="Категория"
                      value={categoryId}
                      onChange={setCategoryId}
                      filters={{ "filter.active": "true" }}
                      disabled={blocked || !clientActive}
                    />
                  </Field>
                </FieldGroup>
                <Button
                  type="submit"
                  disabled={
                    blocked || !clientActive || !categoryId || hasManual
                  }
                >
                  Добавить
                </Button>
              </form>
            ) : null}
          </>
        )}
        {unknown && canEdit ? (
          <Button
            type="button"
            variant="outline"
            disabled={pending || !session || Boolean(storageError)}
            onClick={() => void submit()}
          >
            {pending ? "Сохраняем…" : "Повторить запрос"}
          </Button>
        ) : null}
        {conflict && !unknown ? (
          <Button
            type="button"
            variant="outline"
            disabled={snapshot.isValidating}
            onClick={() => void reload()}
          >
            Обновить категории
          </Button>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function ClientCategoryList({
  groups,
  onRevoke,
  disabled,
  timeZone = "UTC",
}: {
  groups: ReturnType<typeof activeClientCategories>;
  onRevoke?: (link: RecordData) => void;
  disabled: boolean;
  timeZone?: string;
}) {
  if (!groups.length)
    return (
      <p className="text-sm text-muted-foreground">Категории не назначены</p>
    );
  return (
    <ul className="flex flex-col gap-2" aria-label="Категории клиента">
      {groups.map(({ category, manualLinks, manageableLinks }) => {
        const conflict =
          manualLinks.length > 1 || manualLinks.some((link) => link.rule_id);
        const assignments = manageableLinks.filter(
          (link) => link.origin !== "manual" || !conflict,
        );
        const dates = assignments.map((link) =>
          dateLabel(link.assigned_at, timeZone, true),
        );
        return (
          <li
            key={category.recordID}
            className="flex flex-wrap items-center justify-between gap-2"
          >
            <Badge variant="secondary">{recordLabel(category)}</Badge>
            {onRevoke
              ? assignments.map((link, index) => {
                  const date = dates[index];
                  const label =
                    assignments.length === 1
                      ? "Снять категорию"
                      : date === "—"
                        ? `Снять назначение №${index + 1}`
                        : `Снять назначение от ${date}${dates.filter((value) => value === date).length > 1 ? ` · ${index + 1}` : ""}`;
                  return (
                    <Button
                      key={link.recordID}
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={disabled}
                      aria-label={`${label}: ${recordLabel(category)}`}
                      onClick={() => onRevoke(link)}
                    >
                      {label}
                    </Button>
                  );
                })
              : null}
            {conflict ? (
              <span role="alert" className="text-sm text-destructive">
                Конфликт назначений
              </span>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
