"use client";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { RecordData } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { visitEditWorkflow } from "./edit-model";
import { isNoteOnlyRequest, VisitCommentSession } from "./visit-comment-model";

export function VisitComment({
  record,
  onSaved,
  onEditOpen,
  disabled = false,
}: {
  record: RecordData;
  onSaved: (record: RecordData) => void;
  onEditOpen: () => void;
  disabled?: boolean;
}) {
  const { identity, networkId, branchId, schema, branches } = useWorkspace();
  const workflow = visitEditWorkflow(schema);
  const valid =
    record.module === "visits" &&
    record.network_id === networkId &&
    branches.some((branch) => branch.recordID === record.branch_id) &&
    (!branchId || branchId === record.branch_id);
  const scope = JSON.stringify([
    identity.userId,
    networkId,
    branchId,
    record.recordID,
    record.branch_id,
    schema.actor,
    schema.permissions,
    workflow?.inputSchema,
  ]);
  if (!workflow || !valid)
    return (
      <section className="min-w-0">
        <h3 className="mb-2 font-semibold">Комментарий к записи</h3>
        <p className="whitespace-pre-wrap wrap-anywhere text-sm">
          {String(record.note ?? "") || "Комментарий не добавлен"}
        </p>
      </section>
    );
  return (
    <CommentForm
      key={scope}
      record={record}
      onSaved={onSaved}
      onEditOpen={onEditOpen}
      disabled={disabled}
    />
  );
}
function CommentForm({
  record,
  onSaved,
  onEditOpen,
  disabled = false,
}: {
  record: RecordData;
  onSaved: (record: RecordData) => void;
  onEditOpen: () => void;
  disabled?: boolean;
}) {
  const { identity, networkId, schema } = useWorkspace();
  const session = useRef<VisitCommentSession | null>(null);
  const alive = useRef(true);
  const [note, setNote] = useState(String(record.note ?? ""));
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [, render] = useState(0);
  useEffect(() => {
    alive.current = true;
    try {
      const current = new VisitCommentSession(
        {
          userId: identity.userId,
          networkId,
          branchId: String(record.branch_id),
          record,
        },
        visitEditWorkflow(schema)!.inputSchema,
        window.localStorage,
      );
      session.current = current;
      if (
        current.intent?.state === "unknown" &&
        isNoteOnlyRequest(current.intent.request)
      )
        setNote(
          String(
            (current.intent.request.patch as Record<string, unknown>).note,
          ),
        );
      render((v) => v + 1);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Не удалось прочитать операцию",
      );
    }
    return () => {
      alive.current = false;
      session.current?.stop();
      session.current = null;
    };
    // The parent scope key remounts the form on identity/context changes. Revision updates retain its draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const current = session.current;
    if (!current) return;
    const pristine = note === current.note;
    try {
      current.acceptFresh(record);
      if (pristine) setNote(current.note);
      render((v) => v + 1);
    } catch (failure) {
      setError(
        failure instanceof Error
          ? failure.message
          : "Не удалось обновить запись",
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [record]);
  const current = session.current;
  const unknown = current?.intent?.state === "unknown";
  const save = async () => {
    if (!current || busy || disabled) return;
    setBusy(true);
    setError("");
    try {
      const result = await current.save(note);
      if (!alive.current) return;
      if ("record" in result) {
        setNote(String(result.record.note ?? ""));
        onSaved(result.record);
      } else if ("error" in result) setError(result.error);
    } catch (failure) {
      if (alive.current)
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось сохранить комментарий",
        );
    } finally {
      if (alive.current) {
        setBusy(false);
        render((v) => v + 1);
      }
    }
  };
  const reload = async () => {
    if (!current) return;
    setBusy(true);
    try {
      const fresh = await current.refreshForRetry();
      if (alive.current && fresh) {
        onSaved(fresh);
        setError(
          "Запись обновлена. Проверьте комментарий и сохраните ещё раз.",
        );
      }
    } catch (failure) {
      if (alive.current)
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось обновить запись",
        );
    } finally {
      if (alive.current) {
        setBusy(false);
        render((v) => v + 1);
      }
    }
  };
  const recovery = current?.foreignUnknown ? (
    <>
      <p role="status" className="text-sm">
        Итог изменения данных записи неизвестен. Повторите его в редакторе.
      </p>
      <Button variant="outline" disabled={disabled} onClick={onEditOpen}>
        Открыть изменение записи
      </Button>
    </>
  ) : current?.conflict ? (
    <Button variant="outline" disabled={busy} onClick={() => void reload()}>
      Перечитать запись
    </Button>
  ) : undefined;
  return (
    <VisitCommentField
      note={note}
      onChange={setNote}
      onSave={() => void save()}
      error={error}
      textareaDisabled={disabled || busy || unknown || !current}
      saveDisabled={disabled || busy || !current || (!unknown && note === current.note)}
      saveLabel={
        busy ? "Сохраняем…" : unknown ? "Повторить сохранение" : "Сохранить"
      }
      recovery={recovery}
    />
  );
}
export function VisitCommentField({
  note,
  onChange,
  onSave,
  error,
  textareaDisabled,
  saveDisabled,
  saveLabel = "Сохранить",
  recovery,
}: {
  note: string;
  onChange: (note: string) => void;
  onSave: () => void;
  error?: string;
  textareaDisabled?: boolean;
  saveDisabled?: boolean;
  saveLabel?: string;
  recovery?: ReactNode;
}) {
  const id = useId();
  return (
    <section className="flex min-w-0 flex-col gap-3">
      <label htmlFor={id} className="font-semibold">
        Комментарий к записи
      </label>
      <Textarea
        id={id}
        value={note}
        rows={5}
        className="min-w-0 resize-y"
        disabled={textareaDisabled}
        onChange={(event) => onChange(event.target.value)}
      />
      {error ? (
        <p role="alert" className="text-sm text-destructive wrap-anywhere">
          {error}
        </p>
      ) : null}
      {recovery ?? (
        <Button
          size="sm"
          className="self-start"
          disabled={saveDisabled}
          onClick={onSave}
        >
          {saveLabel}
        </Button>
      )}
    </section>
  );
}
