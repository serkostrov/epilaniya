"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { Check, Pencil, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { dateLabel } from "@/lib/format";
import type { RecordData } from "@/lib/types";
import {
  clientProfileDraft,
  clientProfileRequest,
  type ClientProfileContext,
} from "@/features/pages/client-profile-model";
import { ClientProfileSession } from "@/features/pages/client-profile-session";

const fields = [
  {
    name: "birthDate",
    label: "Дата рождения",
    editLabel: "Изменить дату рождения",
  },
  {
    name: "note",
    label: "Заметка клиента",
    editLabel: "Изменить заметку клиента",
  },
] as const;

type FieldName = (typeof fields)[number]["name"];
type Edit = { field: FieldName; value: string; baseline: RecordData };

export function VisitClientProfileFields({
  client,
  context,
  editable,
  onSaved,
}: {
  client: RecordData;
  context?: ClientProfileContext;
  editable: readonly FieldName[];
  onSaved?: (client: RecordData) => void;
}) {
  const { userId, networkId, branchId, clientId } = context ?? {};
  const [session, setSession] = useState<ClientProfileSession>();
  const [edit, setEdit] = useState<Edit>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const alive = useRef(false);
  const submitLock = useRef(false);

  useLayoutEffect(() => {
    if (!userId || !networkId || branchId === undefined || !clientId) return;
    alive.current = true;
    let current: ClientProfileSession | undefined;
    try {
      current = new ClientProfileSession(
        { userId, networkId, branchId, clientId },
        window.sessionStorage,
      );
      setSession(current);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Не удалось прочитать сохранённый запрос.",
      );
    }
    return () => {
      alive.current = false;
      current?.stop();
    };
  }, [userId, networkId, branchId, clientId]);

  const pendingRequest =
    session?.intent?.state === "unknown" ? session.intent.request : undefined;
  const pendingField = fields.find(
    ({ name }) =>
      pendingRequest &&
      Object.keys(pendingRequest)
        .filter(
          (key) => !["networkId", "clientId", "expectedRevision"].includes(key),
        )
        .join() === name,
  )?.name;

  function open(field: FieldName) {
    setNotice("");
    setError("");
    setEdit({
      field,
      value:
        pendingField === field
          ? String(pendingRequest?.[field] ?? "")
          : clientProfileDraft(client)[field],
      baseline: client,
    });
  }

  async function save() {
    if (!edit || !session || !context || submitLock.current) return;
    if (!pendingRequest && client.revision !== edit.baseline.revision) {
      setError("Карточку уже изменили. Отмените правку и откройте поле снова.");
      return;
    }
    try {
      const request =
        pendingRequest ??
        clientProfileRequest(
          context,
          edit.baseline,
          {
            ...clientProfileDraft(edit.baseline),
            [edit.field]: edit.value,
          },
          [edit.field],
        );
      if (!request) {
        setEdit(undefined);
        return;
      }
      submitLock.current = true;
      setBusy(true);
      setError("");
      const result = await session.submit(request);
      if (!alive.current) return;
      if ("client" in result) {
        onSaved?.(result.client);
        setEdit(undefined);
        setNotice("Данные клиента сохранены");
      } else {
        setError(
          "error" in result
            ? result.error
            : "Обновите карточку и проверьте результат.",
        );
      }
    } catch (failure) {
      if (alive.current)
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось сохранить поле.",
        );
    } finally {
      submitLock.current = false;
      if (alive.current) setBusy(false);
    }
  }

  function cancel() {
    if (busy || pendingRequest) return;
    if (session?.intent?.state === "rejected") {
      void session
        .reload()
        .then((fresh) => {
          if (alive.current && fresh) onSaved?.(fresh);
        })
        .catch(() => undefined);
    }
    setError("");
    setEdit(undefined);
  }

  return (
    <>
      {fields.map(({ name, label, editLabel }) => {
        const current = clientProfileDraft(client)[name];
        const display =
          name === "birthDate"
            ? current
              ? dateLabel(current)
              : "Не указано"
            : current || "Не указано";
        const isEditing = edit?.field === name;
        const canEdit = Boolean(
          session &&
          editable.includes(name) &&
          (!pendingRequest || pendingField === name),
        );
        return (
          <div key={name} className="flex min-w-0 flex-col gap-1">
            <dt className="flex items-center justify-between gap-2 text-muted-foreground">
              <span>{label}</span>
              {canEdit && !isEditing ? (
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  title={editLabel}
                  aria-label={editLabel}
                  disabled={Boolean(edit)}
                  onClick={() => open(name)}
                >
                  <Pencil aria-hidden="true" />
                </Button>
              ) : null}
            </dt>
            <dd className="min-w-0">
              {isEditing ? (
                <div
                  className="flex min-w-0 flex-col gap-2"
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      event.stopPropagation();
                      cancel();
                    }
                    if (
                      event.key === "Enter" &&
                      (name === "birthDate" || event.ctrlKey || event.metaKey)
                    ) {
                      event.preventDefault();
                      void save();
                    }
                  }}
                >
                  {name === "birthDate" ? (
                    <Input
                      type="date"
                      autoFocus
                      aria-label={label}
                      value={edit.value}
                      disabled={busy || Boolean(pendingRequest)}
                      onChange={(event) =>
                        setEdit({ ...edit, value: event.target.value })
                      }
                    />
                  ) : (
                    <Textarea
                      autoFocus
                      rows={3}
                      maxLength={10000}
                      aria-label={label}
                      value={edit.value}
                      disabled={busy || Boolean(pendingRequest)}
                      onChange={(event) =>
                        setEdit({ ...edit, value: event.target.value })
                      }
                    />
                  )}
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      disabled={busy}
                      onClick={() => void save()}
                    >
                      <Check aria-hidden="true" data-icon="inline-start" />
                      {busy
                        ? "Сохраняю…"
                        : pendingRequest
                          ? "Повторить сохранение"
                          : "Сохранить"}
                    </Button>
                    {!pendingRequest ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={cancel}
                      >
                        <X aria-hidden="true" data-icon="inline-start" /> Отмена
                      </Button>
                    ) : null}
                  </div>
                </div>
              ) : (
                <div className="max-h-40 overflow-y-auto overscroll-contain whitespace-pre-wrap wrap-anywhere">
                  {display}
                </div>
              )}
            </dd>
          </div>
        );
      })}
      {error || (!edit && pendingRequest) || notice ? (
        <div className="text-xs">
          <dt className="sr-only">Сохранение данных клиента</dt>
          <dd
            role={error ? "alert" : "status"}
            className={error ? "text-destructive" : "text-muted-foreground"}
          >
            {error ||
              (!edit && pendingRequest
                ? pendingField && editable.includes(pendingField)
                  ? "Есть незавершённое сохранение. Откройте исходное поле для повтора."
                  : "Есть незавершённое сохранение. Откройте данные клиента для проверки."
                : notice)}
          </dd>
        </div>
      ) : null}
    </>
  );
}
