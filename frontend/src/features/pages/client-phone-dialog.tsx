"use client";
import { useEffect, useId, useRef, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { ApiError, api } from "@/lib/api";
import type { ActionOutcome, RecordData } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { persistIntent, prepareIntent, readIntent, unknownOutcome, type Intent } from "@/features/commands/intent";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/components/ui/dialog";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { phoneIntentStorage, phoneRequest, settlePhoneIntent, validPhoneRequest } from "./client-phone-model";

export function ClientPhoneDialog({ client, contact, onClose, onSuccess }: {
  client: RecordData; contact: RecordData; onClose: () => void; onSuccess: () => void;
}) {
  const workspace = useWorkspace();
  const scope = { userId: workspace.identity.userId, networkId: workspace.networkId, code: "WF-01" };
  const [starting] = useState(() => {
    try { return { intent: readIntent(phoneIntentStorage(sessionStorage), scope, validPhoneRequest), error: "" }; }
    catch (error) { return { intent: null, error: (error as Error).message }; }
  });
  const [intent, setIntent] = useState<Intent | null>(starting.intent);
  const [value, setValue] = useState(String((starting.intent?.request.phoneChange as Record<string, unknown>)?.value ?? contact.raw_value ?? contact.normalized_value ?? ""));
  const [records, setRecords] = useState({ client, contact });
  const [error, setError] = useState(starting.error);
  const [pending, setPending] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [storageBroken, setStorageBroken] = useState(Boolean(starting.error));
  const alive = useRef(true), busy = useRef(false);
  const inputId = useId();
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const foreign = Boolean(intent && (intent.request.clientId !== client.recordID || (intent.request.phoneChange as Record<string, unknown>).contactId !== contact.recordID || String(intent.request.branchId ?? "") !== workspace.branchId));
  const unknown = intent?.state === "unknown";
  async function save() {
    if (busy.current || foreign || storageBroken || conflict) return;
    busy.current = true; setPending(true); setError("");
    let operation: Intent | null = null;
    try {
      const request = unknown ? intent.request : phoneRequest(scope.networkId, records.client, records.contact, value, workspace.branchId);
      operation = prepareIntent(scope, request, intent);
      persistIntent(phoneIntentStorage(sessionStorage), operation);
      setIntent(operation);
      const result = await api<ActionOutcome>("/v1/actions/WF-01", { method: "POST", body: JSON.stringify({ request: operation.request, operationKey: operation.key, expectedActorId: scope.userId }) });
      if (result?.ok !== true) throw new ApiError(502, "INVALID_RESPONSE", "Сервер не подтвердил результат. Повторите сохранённый запрос.");
      try { settlePhoneIntent(phoneIntentStorage(sessionStorage), operation); }
      catch { if (alive.current) toast.warning("Телефон сохранён. Повтор запроса вернёт тот же результат."); }
      if (!alive.current) return;
      setIntent(null); toast.success("Телефон сохранён"); onSuccess(); onClose();
    } catch (failure) {
      let message = failure instanceof Error ? failure.message : "Не удалось сохранить телефон";
      if (operation && !unknownOutcome(failure)) {
        const rejected: Intent = { ...operation, state: "rejected" };
        try { settlePhoneIntent(phoneIntentStorage(sessionStorage), operation, rejected); }
        catch { message = "Не удалось обновить сохранённую операцию. Проверьте результат перед повтором."; if (alive.current) setStorageBroken(true); }
        if (alive.current) setIntent(rejected);
      }
      if (alive.current) { setError(message); setConflict(failure instanceof ApiError && failure.code === "REVISION_CONFLICT"); }
    } finally { busy.current = false; if (alive.current) setPending(false); }
  }
  async function reload() {
    if (busy.current || unknown || foreign || storageBroken) return;
    busy.current = true; setPending(true);
    try {
      const freshClient = await api<RecordData>(`/v1/records/clients/${client.recordID}?networkId=${scope.networkId}`);
      const freshContact = await api<RecordData>(`/v1/records/client_contacts/${contact.recordID}?networkId=${scope.networkId}`);
      if (!alive.current) return;
      setRecords({ client: freshClient, contact: freshContact }); setConflict(false); setError("");
    } catch (failure) { if (alive.current) setError((failure as Error).message); }
    finally { busy.current = false; if (alive.current) setPending(false); }
  }
  return <Dialog open onOpenChange={(open) => { if (!open && !pending) onClose(); }}>
    <DialogContent aria-describedby={undefined} showCloseButton={!pending}>
      <DialogHeader><DialogTitle>Изменить телефон</DialogTitle></DialogHeader>
      <form onSubmit={(event) => { event.preventDefault(); void save(); }} className="flex flex-col gap-4">
        {foreign ? <p role="alert">Сначала завершите сохранённое изменение в <Link href={`/clients/${intent!.request.clientId}`} onClick={onClose}>исходной карточке клиента</Link> и филиале.</p> : null}
        <Field data-invalid={Boolean(error) || undefined}>
          <FieldLabel htmlFor={inputId}>Телефон</FieldLabel>
          <Input id={inputId} type="tel" autoComplete="tel" maxLength={64} required value={value} disabled={pending || unknown || foreign || storageBroken} aria-invalid={Boolean(error)} onChange={(event) => { setValue(event.target.value); setError(""); }} />
        </Field>
        {error ? <p role="alert">{error}</p> : null}
        {unknown && !foreign && !pending ? <p role="status">Результат неизвестен. Повторите сохранённое изменение без правок.</p> : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={onClose}>Закрыть</Button>
          {conflict ? <Button type="button" disabled={pending || storageBroken} onClick={() => void reload()}>Обновить данные</Button> : <Button type="submit" disabled={pending || foreign || storageBroken || !value.trim()}>{pending ? "Сохраняем…" : unknown ? "Повторить сохранение" : "Сохранить"}</Button>}
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}
