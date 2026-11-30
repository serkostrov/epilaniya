"use client";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { Check } from "lucide-react";
import { api } from "@/lib/api";
import { recordLabel } from "@/lib/format";
import type { RecordData } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { Input } from "@/components/ui/input";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";
import type { Draft, FieldErrors } from "./schema-model";
import {
  bookingClientFields,
  bookingClientFieldValue,
  bookingClientSearchScope,
  bookingClientReadCurrent,
  bookingClientSelectionDraft,
  bookingClientStoredName,
  clearBookingClientIdentityDraft,
  editBookingClientField,
  loadBookingClient,
  searchBookingClients,
  type BookingClientField,
} from "./booking-clients-model";

type Props = {
  value: Draft;
  onChange: (draft: Draft) => void;
  onSelectExistingClient: (record: RecordData | undefined) => void;
  selectedClientId?: string;
  branchId?: string;
  contextKey?: string;
  disabled?: boolean;
  onSelectionPending?: (pending: boolean) => void;
  errors?: FieldErrors;
};
export function BookingClientFields(props: Props) {
  const { identity, schema, networkId, branchId } = useWorkspace();
  const scope = bookingClientSearchScope({
    userId: identity.userId,
    actorId: schema.actor.id,
    networkId,
    branchId: props.branchId ?? branchId,
    contextKey: props.contextKey,
  });
  return (
    <ScopedBookingClientFields
      key={scope}
      {...props}
      scope={scope}
      networkId={networkId}
    />
  );
}
function ScopedBookingClientFields({
  value,
  onChange,
  onSelectExistingClient,
  onSelectionPending,
  selectedClientId,
  disabled,
  errors = {},
  scope,
  networkId,
}: Props & { scope: string; networkId: string }) {
  const id = useId();
  const [active, setActive] = useState<BookingClientField>();
  const [results, setResults] = useState<{
    request: string;
    records: RecordData[];
  }>();
  const [failure, setFailure] = useState<{
    request: string;
    message: string;
  }>();
  const [selected, setSelected] = useState<RecordData>();
  const previousSelectedId = useRef(selectedClientId);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [selecting, setSelecting] = useState(false);
  const [selectionError, setSelectionError] = useState<string>();
  const [cursor, setCursor] = useState(-1);
  const query = active ? bookingClientFieldValue(value, active) : "";
  const request = JSON.stringify([scope, active, query]);
  const alive = useRef(false);
  const generation = useRef(0);
  const selectionValue = useRef("");
  const live = useRef({ value, request, disabled, selectedClientId });
  live.current = { value, request, disabled, selectedClientId };
  const handlers = useRef({
    onChange,
    onSelectExistingClient,
    onSelectionPending,
  });
  handlers.current = { onChange, onSelectExistingClient, onSelectionPending };
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      generation.current++;
    };
  }, []);
  useLayoutEffect(() => {
    if (selected && selectionValue.current !== JSON.stringify(value)) {
      setSelected(undefined);
      onSelectExistingClient(undefined);
    }
  }, [value, selected, onSelectExistingClient]);
  useEffect(() => {
    const priorId = previousSelectedId.current;
    previousSelectedId.current = selectedClientId;
    if (priorId && !selectedClientId && selectedRef.current) {
      generation.current++;
      setSelected(undefined);
      setSelectionError(undefined);
      const cleared = clearBookingClientIdentityDraft(live.current.value);
      selectionValue.current = "";
      handlers.current.onChange(cleared);
    }
    if (
      !selectedClientId ||
      selectedClientId === selectedRef.current?.recordID ||
      disabled
    )
      return;
    const controller = new AbortController();
    const ticket = ++generation.current;
    const selectionRequest = JSON.stringify([scope, selectedClientId]);
    setSelected(undefined);
    setActive(undefined);
    setSelectionError(undefined);
    setSelecting(true);
    handlers.current.onChange(
      clearBookingClientIdentityDraft(live.current.value),
    );
    handlers.current.onSelectionPending?.(true);
    const read = <T,>(path: string) =>
      api<T>(path, { signal: controller.signal });
    void loadBookingClient(networkId, selectedClientId, read)
      .then(
        (loaded) => {
          if (
            !bookingClientReadCurrent(
              { request: selectionRequest, generation: ticket },
              {
                request: JSON.stringify([scope, live.current.selectedClientId]),
                generation: generation.current,
                mounted: alive.current && !controller.signal.aborted,
                disabled: live.current.disabled,
              },
            )
          )
            return;
          const filled = bookingClientSelectionDraft(
            live.current.value,
            loaded.client,
            loaded.contacts,
          );
          selectionValue.current = JSON.stringify(filled);
          setSelected(loaded.client);
          handlers.current.onChange(filled);
          handlers.current.onSelectExistingClient(loaded.client);
        },
        () => {
          if (
            alive.current &&
            !controller.signal.aborted &&
            ticket === generation.current &&
            live.current.selectedClientId === selectedClientId
          )
            setSelectionError("Не удалось прочитать клиента");
        },
      )
      .finally(() => {
        if (alive.current && ticket === generation.current) {
          setSelecting(false);
          handlers.current.onSelectionPending?.(false);
        }
      });
    return () => controller.abort();
  }, [networkId, scope, selectedClientId, disabled]);
  useEffect(() => {
    if (!active || !query.trim() || selected || disabled) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      const read = <T,>(path: string) =>
        api<T>(path, { signal: controller.signal });
      void searchBookingClients(networkId, active, query, read).then(
        (records) => {
          if (
            alive.current &&
            live.current.request === request &&
            !controller.signal.aborted
          )
            setResults({ request, records });
        },
        () => {
          if (
            alive.current &&
            live.current.request === request &&
            !controller.signal.aborted
          )
            setFailure({ request, message: "Не удалось найти клиентов" });
        },
      );
    }, 250);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [active, query, request, networkId, selected, disabled]);
  const records = results?.request === request ? results.records : [];
  const error = failure?.request === request ? failure.message : undefined;
  const expanded = Boolean(active && query.trim() && !selected && !disabled);
  useEffect(() => {
    if (expanded && active && cursor >= 0 && records[cursor]) {
      document
        .getElementById(`${id}-${active}-options-${records[cursor].recordID}`)
        ?.scrollIntoView({ block: "nearest" });
    }
  }, [expanded, active, cursor, records, id]);
  const choose = async (record: RecordData) => {
    if (selecting || disabled || results?.request !== request) return;
    const ticket = ++generation.current;
    const started = request;
    const startedClientId = live.current.selectedClientId;
    setSelecting(true);
    onSelectionPending?.(true);
    setFailure(undefined);
    setSelectionError(undefined);
    try {
      const loaded = await loadBookingClient(networkId, record.recordID);
      if (
        live.current.selectedClientId !== startedClientId ||
        !bookingClientReadCurrent(
          { request: started, generation: ticket },
          {
            request: live.current.request,
            generation: generation.current,
            mounted: alive.current,
            disabled: live.current.disabled,
          },
        )
      )
        return;
      setSelected(loaded.client);
      setActive(undefined);
      setCursor(-1);
      const filled = bookingClientSelectionDraft(
        live.current.value,
        loaded.client,
        loaded.contacts,
      );
      selectionValue.current = JSON.stringify(filled);
      onChange(filled);
      onSelectExistingClient(loaded.client);
    } catch {
      if (
        alive.current &&
        ticket === generation.current &&
        live.current.request === started
      )
        setFailure({
          request: started,
          message: "Не удалось прочитать клиента",
        });
    } finally {
      if (alive.current && ticket === generation.current) {
        setSelecting(false);
        onSelectionPending?.(false);
      }
    }
  };
  return (
    <FieldGroup className="gap-4">
      {selected ? (
        <p role="status" className="flex items-center gap-2 text-sm">
          <Check className="size-4" aria-hidden="true" />
          Клиент выбран: {recordLabel(selected)}
        </p>
      ) : null}
      {selected && bookingClientStoredName(selected) ? (
        <Field>
          <FieldLabel htmlFor={`${id}-stored-full-name`}>ФИО</FieldLabel>
          <Input
            id={`${id}-stored-full-name`}
            aria-label="ФИО"
            value={bookingClientStoredName(selected)}
            readOnly
          />
        </Field>
      ) : null}
      {selectionError ? (
        <p role="alert" className="text-sm text-destructive">
          {selectionError}
        </p>
      ) : null}
      {bookingClientFields.map(({ name, label }) => {
        const contactIndex = Array.isArray(value.contacts)
          ? (value.contacts as Draft[]).findIndex(
              (contact) => contact.kind === name,
            )
          : -1;
        const validation =
          errors[name] ??
          (contactIndex >= 0
            ? errors[`contacts.${contactIndex}.value`]
            : undefined);
        const noMatches =
          results?.request === request && records.length === 0 && !error;
        const open = expanded && active === name && !noMatches;
        const listId = `${id}-${name}-options`;
        return (
          <Field
            key={name}
            data-invalid={Boolean(validation)}
            data-disabled={disabled}
          >
            <FieldLabel htmlFor={`${id}-${name}`}>{label}</FieldLabel>
            <Popover
              open={open}
              onOpenChange={(next) => {
                if (!next) {
                  setActive(undefined);
                  setCursor(-1);
                }
              }}
            >
              <PopoverAnchor asChild>
                <Input
                  id={`${id}-${name}`}
                  role="combobox"
                  aria-label={label}
                  aria-autocomplete="list"
                  aria-expanded={open}
                  aria-controls={open ? listId : undefined}
                  aria-activedescendant={
                    open && cursor >= 0 && records[cursor]
                      ? `${listId}-${records[cursor].recordID}`
                      : undefined
                  }
                  aria-invalid={Boolean(validation)}
                  aria-describedby={
                    validation ? `${id}-${name}-error` : undefined
                  }
                  type="text"
                  inputMode={
                    name === "phone"
                      ? "tel"
                      : name === "email"
                        ? "email"
                        : undefined
                  }
                  autoComplete="off"
                  value={bookingClientFieldValue(value, name)}
                  disabled={disabled}
                  onFocus={() => {
                    setActive(name);
                    setCursor(-1);
                  }}
                  onBlur={() => {
                    setActive(undefined);
                    setCursor(-1);
                  }}
                  onChange={(event) => {
                    generation.current++;
                    setSelecting(false);
                    onSelectionPending?.(false);
                    setActive(name);
                    setCursor(-1);
                    setFailure(undefined);
                    if (selected || selectedClientId) {
                      setSelected(undefined);
                      onSelectExistingClient(undefined);
                    }
                    onChange(
                      editBookingClientField(value, name, event.target.value),
                    );
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setActive(undefined);
                      setCursor(-1);
                    } else if (
                      event.key === "ArrowDown" ||
                      event.key === "ArrowUp"
                    ) {
                      event.preventDefault();
                      setActive(name);
                      if (records.length)
                        setCursor((prior) =>
                          event.key === "ArrowDown"
                            ? (prior + 1) % records.length
                            : (prior <= 0 ? records.length : prior) - 1,
                        );
                    } else if (
                      event.key === "Enter" &&
                      open &&
                      cursor >= 0 &&
                      records[cursor]
                    ) {
                      event.preventDefault();
                      void choose(records[cursor]);
                    }
                  }}
                />
              </PopoverAnchor>
              {validation ? (
                <FieldError id={`${id}-${name}-error`}>{validation}</FieldError>
              ) : null}
              {expanded && active === name && noMatches ? (
                <p role="status" className="sr-only">
                  Клиенты не найдены
                </p>
              ) : null}
              {open ? (
                <PopoverContent
                  role="presentation"
                  align="start"
                  sideOffset={4}
                  collisionPadding={12}
                  className="w-(--radix-popover-trigger-width) max-h-(--radix-popover-content-available-height) overflow-y-auto overscroll-contain p-0"
                  onOpenAutoFocus={(event) => event.preventDefault()}
                  onCloseAutoFocus={(event) => event.preventDefault()}
                  onInteractOutside={(event) => {
                    if ((event.target as HTMLElement).id === `${id}-${name}`)
                      event.preventDefault();
                  }}
                >
                  <ul
                    id={listId}
                    role="listbox"
                    aria-label={`Найденные клиенты: ${label}`}
                    className="max-h-56 overflow-y-auto p-1"
                  >
                    {records.map((record, index) => (
                      <li key={record.recordID} role="presentation">
                        <Button
                          id={`${listId}-${record.recordID}`}
                          type="button"
                          variant={cursor === index ? "secondary" : "ghost"}
                          role="option"
                          aria-selected={cursor === index}
                          tabIndex={-1}
                          className="w-full justify-start"
                          disabled={selecting}
                          onPointerDown={(event) => event.preventDefault()}
                          onMouseDown={(event) => event.preventDefault()}
                          onPointerMove={() => setCursor(index)}
                          onClick={() => void choose(record)}
                        >
                          <span className="truncate">
                            {recordLabel(record)}
                          </span>
                        </Button>
                      </li>
                    ))}
                  </ul>
                  {error ? (
                    <p role="alert" className="p-2 text-sm text-destructive">
                      {error}
                    </p>
                  ) : selecting ? (
                    <p
                      role="status"
                      className="p-2 text-sm text-muted-foreground"
                    >
                      Читаем клиента…
                    </p>
                  ) : results?.request !== request ? (
                    <p
                      role="status"
                      className="p-2 text-sm text-muted-foreground"
                    >
                      Поиск…
                    </p>
                  ) : !records.length ? (
                    <p
                      role="status"
                      className="p-2 text-sm text-muted-foreground"
                    >
                      Клиенты не найдены
                    </p>
                  ) : null}
                </PopoverContent>
              ) : null}
            </Popover>
          </Field>
        );
      })}
    </FieldGroup>
  );
}
