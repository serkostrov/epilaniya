"use client";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { dealLabel } from "@/lib/deal-labels";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { ClientRelinkSession } from "./client-relink-session";
import {
  humanPhone,
  normalizedLookupPhone,
  parsePhoneMatch,
  parseRelinkPreview,
  phoneMatchPath,
  relinkLead,
  relinkPreviewPath,
  relinkRequest,
  RelinkReadSession,
  type PhoneMatch,
  type RelinkContext,
  type RelinkPreview,
  type RelinkResult,
} from "./client-relink-model";

export function ClientPhoneMatch({
  context,
  phone,
  enabled,
  onLockChange,
  onLinked,
}: {
  context: RelinkContext;
  phone: string;
  enabled: boolean;
  onLockChange: (locked: boolean) => void;
  onLinked: (result: RelinkResult, name: string) => void;
}) {
  const [session, setSession] = useState<ClientRelinkSession>();
  const sessionRef = useRef<ClientRelinkSession | undefined>(undefined);
  const initializationFailed = useRef(false);
  const [match, setMatch] = useState<PhoneMatch>();
  const [matchedPhone, setMatchedPhone] = useState("");
  const [selectedLead, setSelectedLead] = useState("");
  const [preview, setPreview] = useState<RelinkPreview>();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [unknown, setUnknown] = useState(false);
  const [error, setError] = useState("");
  const [storageError, setStorageError] = useState(false);
  const [linked, setLinked] = useState(false);
  const active = useRef(false),
    busy = useRef(false);
  const lookup = useRef(new RelinkReadSession()),
    previewRead = useRef(new RelinkReadSession());
  const normalized = normalizedLookupPhone(phone);
  const callbacks = useRef({ onLockChange, onLinked });
  callbacks.current = { onLockChange, onLinked };
  useLayoutEffect(() => {
    active.current = true;
    lookup.current = new RelinkReadSession();
    previewRead.current = new RelinkReadSession();
    try {
      const current = new ClientRelinkSession(context, window.sessionStorage);
      sessionRef.current = current;
      setSession(current);
      callbacks.current.onLockChange(current.intent?.state === "unknown");
      if (current.intent?.state === "unknown") {
        setUnknown(true);
        setOpen(true);
        callbacks.current.onLockChange(true);
      }
      return () => {
        active.current = false;
        current.stop();
        lookup.current.stop();
        previewRead.current.stop();
      };
    } catch (failure) {
      initializationFailed.current = true;
      setStorageError(true);
      setError((failure as Error).message);
      callbacks.current.onLockChange(true);
      return () => {
        active.current = false;
        lookup.current.stop();
        previewRead.current.stop();
      };
    }
    // The parent remounts this session for every actor/network/branch/client/lead change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (
      initializationFailed.current ||
      unknown ||
      linked ||
      sessionRef.current?.intent?.state === "unknown"
    )
      return;
    setMatch(undefined);
    setMatchedPhone("");
    setPreview(undefined);
    setSelectedLead("");
    setOpen(false);
    setError("");
    lookup.current.cancel();
    previewRead.current.cancel();
    if (!enabled || !normalized) return;
    const timer = setTimeout(() => {
      const path = phoneMatchPath(context, normalized)!;
      void lookup.current
        .read(path, (url, signal) => api<unknown>(url, { signal }))
        .then((value) => {
          if (!active.current || value === undefined) return;
          const result = parsePhoneMatch(value, normalized, context.clientId);
          setMatch(result);
          setMatchedPhone(normalized);
          setSelectedLead(relinkLead(result, context.leadId));
        })
        .catch((failure) => {
          if (active.current && normalized === normalizedLookupPhone(phone))
            setError((failure as Error).message);
        });
    }, 350);
    return () => {
      clearTimeout(timer);
      lookup.current.cancel();
      previewRead.current.cancel();
    };
  }, [
    normalized,
    enabled,
    context.clientId,
    context.leadId,
    context.networkId,
    unknown,
    linked,
  ]);
  const currentMatch = matchedPhone === normalized ? match : undefined;
  async function showPreview() {
    if (
      busy.current ||
      !currentMatch?.match ||
      !selectedLead ||
      !session ||
      storageError
    )
      return;
    busy.current = true;
    setPending(true);
    setError("");
    setOpen(true);
    callbacks.current.onLockChange(true);
    try {
      const target = currentMatch.match.clientId;
      const value = await previewRead.current.read(
        relinkPreviewPath(context, target, selectedLead, matchedPhone),
        (url, signal) => api<unknown>(url, { signal }),
      );
      if (!active.current || value === undefined) return;
      setPreview(parseRelinkPreview(value, context, target, selectedLead));
    } catch (failure) {
      if (active.current) setError((failure as Error).message);
    } finally {
      busy.current = false;
      if (active.current) {
        setPending(false);
        callbacks.current.onLockChange(false);
      }
    }
  }
  async function confirm() {
    if (busy.current || !session || storageError || (!preview && !unknown))
      return;
    const request = unknown
      ? session.intent?.request
      : relinkRequest(context, preview!, matchedPhone);
    if (!request) return;
    busy.current = true;
    setPending(true);
    setError("");
    callbacks.current.onLockChange(true);
    const result = await session.submit(request);
    busy.current = false;
    if (!active.current) return;
    setPending(false);
    const unresolved = session.intent?.state === "unknown";
    setUnknown(unresolved);
    callbacks.current.onLockChange(unresolved);
    if ("linked" in result && result.linked) {
      setLinked(true);
      setOpen(false);
      setMatch(undefined);
      callbacks.current.onLinked(
        result.linked,
        preview?.targetClientName ?? currentMatch?.match?.name ?? "",
      );
    } else if ("error" in result) {
      if (!unresolved) setPreview(undefined);
      setError(result.error ?? "Не удалось подтвердить связь.");
    }
  }
  const close = () => {
    if (pending || unknown || storageError) return;
    setOpen(false);
    setPreview(undefined);
    setError("");
    previewRead.current.cancel();
    callbacks.current.onLockChange(false);
  };
  return (
    <>
      {currentMatch?.match && !linked ? (
        <ClientPhoneMatchNotice
          match={currentMatch}
          canUse={Boolean(
            (context.leadId ? selectedLead : currentMatch.deals.length) &&
            enabled &&
            !storageError,
          )}
          onUse={() => void showPreview()}
          selectedLead={selectedLead}
          onLeadChange={(value) => {
            previewRead.current.cancel();
            setPreview(undefined);
            setSelectedLead(value);
            setError("");
          }}
          chooseLead={!context.leadId && currentMatch.deals.length > 1}
        />
      ) : null}
      {error && !open ? (
        <Alert variant="destructive">
          <AlertTitle>{error}</AlertTitle>
        </Alert>
      ) : null}
      <Dialog
        open={open}
        onOpenChange={(value) => {
          if (!value) close();
        }}
      >
        <DialogContent
          aria-describedby={undefined}
          showCloseButton={!pending && !unknown && !storageError}
          onEscapeKeyDown={(event) => {
            if (pending || unknown || storageError) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (pending || unknown || storageError) event.preventDefault();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {preview
                ? `Связать сделку и переписку с клиентом «${preview.targetClientName}»?`
                : unknown
                  ? "Проверить результат связи"
                  : "Проверка связи клиента"}
            </DialogTitle>
          </DialogHeader>
          {preview ? <p>{dealLabel(preview.leadLabel)}</p> : null}
          {pending ? (
            <p role="status">
              {preview || unknown
                ? "Подтверждаем связь…"
                : "Загружаем данные сделки…"}
            </p>
          ) : null}
          {unknown ? (
            <Alert>
              <AlertTitle>
                Результат неизвестен. Повторите сохранённый запрос.
              </AlertTitle>
            </Alert>
          ) : null}
          {error ? (
            <Alert variant="destructive">
              <AlertTitle>{error}</AlertTitle>
            </Alert>
          ) : null}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={close}
              disabled={pending || unknown || storageError}
            >
              Отмена
            </Button>
            {preview || unknown ? (
              <Button
                type="button"
                onClick={() => void confirm()}
                disabled={pending || storageError}
              >
                {unknown ? "Повторить проверку" : "Связать"}
              </Button>
            ) : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
export function ClientPhoneMatchNotice({
  match,
  canUse,
  onUse,
  selectedLead,
  onLeadChange,
  chooseLead = false,
}: {
  match: PhoneMatch;
  canUse: boolean;
  onUse: () => void;
  selectedLead: string;
  onLeadChange: (value: string) => void;
  chooseLead?: boolean;
}) {
  const id = useId();
  if (!match.match) return null;
  return (
    <Alert>
      <AlertTitle>Номер указан у клиента «{match.match.name}»</AlertTitle>
      <AlertDescription>
        <p>{humanPhone(match.match.phone)}</p>
        {chooseLead ? (
          <Field>
            <FieldLabel htmlFor={id}>Сделка</FieldLabel>
            <NativeSelect
              id={id}
              value={selectedLead}
              onChange={(event) => onLeadChange(event.target.value)}
            >
              <NativeSelectOption value="">Выберите сделку</NativeSelectOption>
              {match.deals.map((deal) => (
                <NativeSelectOption key={deal.leadId} value={deal.leadId}>
                  {dealLabel(deal.label)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </Field>
        ) : null}
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" asChild>
            <a
              href={`/clients/${match.match.clientId}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              Открыть карточку
            </a>
          </Button>
          {match.deals.length ? (
            <Button
              type="button"
              disabled={!canUse || !selectedLead}
              onClick={onUse}
            >
              Использовать этого клиента
            </Button>
          ) : null}
        </div>
      </AlertDescription>
    </Alert>
  );
}
