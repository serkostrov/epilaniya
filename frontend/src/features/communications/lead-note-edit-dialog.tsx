"use client";

import {
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
} from "react";
import { LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldError, FieldLabel } from "@/components/ui/field";
import { Textarea } from "@/components/ui/textarea";
import {
  persistIntent,
  prepareIntent,
  readIntent,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
  type IntentScope,
} from "@/features/commands/intent";
import { ApiError, executeAction } from "@/lib/api";
import type { LeadActivity } from "./lead-activity";

const validId = (value: unknown): value is string =>
  typeof value === "string" && /^[1-9]\d{0,18}$/.test(value);

export type LeadNoteEditContext = {
  scopeKey: string;
  userId: string;
  networkId: string;
  leadId: string;
  refreshNote: (noteId: string) => Promise<LeadActivity | undefined>;
};

export function LeadNoteEditDialog({
  note,
  context,
  trigger,
  onClose,
}: {
  note: LeadActivity;
  context: LeadNoteEditContext;
  trigger: HTMLButtonElement | null;
  onClose: () => void;
}) {
  const { networkId, leadId, userId, scopeKey, refreshNote } = context;
  const noteId = String(note.data.recordID);
  const scope: IntentScope = {
    userId,
    networkId,
    code: `WF-03:lead-note-edit:${scopeKey}:${noteId}`,
  };
  const inputId = useId();
  const mounted = useRef(false);
  const working = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const [initial] = useState(() => {
    try {
      return {
        intent: readIntent(
          sessionStorage,
          scope,
          (request) =>
            request.mode === "edit_note" &&
            request.networkId === networkId &&
            request.leadId === leadId &&
            request.noteId === noteId &&
            validId(request.expectedNoteRevision) &&
            typeof request.text === "string" &&
            Boolean(request.text.trim()) &&
            request.text.length <= 10000 &&
            Object.keys(request).length === 6,
        ),
        error: "",
      };
    } catch (problem) {
      return {
        intent: null,
        error:
          problem instanceof Error
            ? problem.message
            : "Не удалось прочитать сохранённый запрос",
      };
    }
  });
  const [current, setCurrent] = useState(note);
  const [draft, setDraft] = useState(
    String(initial.intent?.request.text ?? note.data.body ?? ""),
  );
  const [pending, setPending] = useState(
    initial.intent?.state === "unknown" ? initial.intent : null,
  );
  const [error, setError] = useState(initial.error);
  const [busy, setBusy] = useState(false);
  const [requiresRefresh, setRequiresRefresh] = useState(false);
  const [saved, setSaved] = useState(false);
  const expectedNoteRevision = current.data.noteRevision;

  async function reloadLatest() {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    try {
      const latest = await refreshNote(noteId);
      if (!mounted.current) return;
      if (
        !latest ||
        latest.data.canEdit !== true ||
        !validId(latest.data.noteRevision)
      ) {
        setError("Примечание недоступно для редактирования.");
        return;
      }
      setCurrent(latest);
      setDraft(String(latest.data.body ?? ""));
      setRequiresRefresh(false);
      setError("");
    } catch {
      if (mounted.current)
        setError("Не удалось загрузить актуальную версию. Повторите запрос.");
    } finally {
      working.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (working.current || initial.error || requiresRefresh || saved) return;
    const text = draft.trim();
    if (
      !pending &&
      (!validId(expectedNoteRevision) || !text || text === current.data.body)
    )
      return;
    working.current = true;
    setBusy(true);
    setError("");
    let operation: Intent | null = null;
    let persisted = false;
    try {
      operation =
        pending ??
        prepareIntent(
          scope,
          {
            mode: "edit_note",
            networkId,
            leadId,
            noteId,
            expectedNoteRevision,
            text,
          },
          null,
        );
      persistIntent(sessionStorage, operation);
      persisted = true;
      setPending(operation);
      const outcome = await executeAction(
        "WF-03",
        operation.request,
        operation.key,
        userId,
      );
      if (
        outcome.ok !== true ||
        outcome.result?.noteId !== noteId ||
        !validId(outcome.result.noteRevision)
      )
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не подтвердил сохранение примечания.",
        );
      if (!mounted.current) return;
      if (!settleIntent(sessionStorage, operation, "clear", true)) return;
      setPending(null);
      setSaved(true);
      try {
        await refreshNote(noteId);
        if (mounted.current) onClose();
      } catch {
        if (mounted.current)
          setError(
            "Примечание сохранено. Обновите страницу, чтобы увидеть новый текст.",
          );
      }
    } catch (problem) {
      if (!mounted.current) return;
      if (
        persisted &&
        operation &&
        !retainsUnresolvedIntent(problem, Boolean(pending))
      ) {
        try {
          if (settleIntent(sessionStorage, operation, "clear", true)) {
            setPending(null);
            setRequiresRefresh(
              problem instanceof ApiError &&
                problem.code === "NOTE_EDIT_CONFLICT",
            );
          }
        } catch {
          setError(
            "Запрос отклонён. Браузер сохранил его для безопасного повтора.",
          );
          return;
        }
      }
      setError(
        problem instanceof Error
          ? problem.message
          : "Не удалось сохранить примечание",
      );
    } finally {
      working.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogContent
        aria-describedby={undefined}
        showCloseButton={false}
        className="sm:max-w-lg"
        onInteractOutside={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (trigger?.isConnected) trigger.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle>Редактировать примечание</DialogTitle>
        </DialogHeader>
        <form className="grid gap-4" onSubmit={submit}>
          <Field data-invalid={Boolean(error)}>
            <FieldLabel htmlFor={inputId}>Текст примечания</FieldLabel>
            <Textarea
              id={inputId}
              name="note"
              rows={5}
              maxLength={10000}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              readOnly={
                busy || Boolean(pending) || Boolean(initial.error) || saved
              }
              aria-invalid={Boolean(error)}
              aria-describedby={error ? `${inputId}-error` : undefined}
            />
            {error ? (
              <FieldError id={`${inputId}-error`}>{error}</FieldError>
            ) : null}
          </Field>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={onClose}
              disabled={busy}
            >
              {saved ? "Закрыть" : "Отмена"}
            </Button>
            {requiresRefresh ? (
              <Button
                type="button"
                onClick={() => void reloadLatest()}
                disabled={busy}
              >
                {busy ? (
                  <LoaderCircle
                    data-icon="inline-start"
                    className="motion-safe:animate-spin"
                    aria-hidden="true"
                  />
                ) : null}
                Загрузить актуальную версию
              </Button>
            ) : (
              !saved && (
                <Button
                  type="submit"
                  disabled={
                    busy ||
                    Boolean(initial.error) ||
                    (!pending &&
                      (!draft.trim() || draft.trim() === current.data.body))
                  }
                >
                  {busy ? (
                    <LoaderCircle
                      data-icon="inline-start"
                      className="motion-safe:animate-spin"
                      aria-hidden="true"
                    />
                  ) : null}
                  {pending ? "Повторить запрос" : "Сохранить"}
                </Button>
              )
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
