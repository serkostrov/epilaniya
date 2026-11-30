"use client";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import useSWR, { useSWRConfig } from "swr";
import useSWRInfinite from "swr/infinite";
import { ChevronsUpDown, Plus } from "lucide-react";
import { fetcher, recordPath } from "@/lib/api";
import { recordLabel } from "@/lib/format";
import { referenceIds } from "./reference-options";
import { readReferencePage, type ReferencePage } from "./reference-page";
import type { ActionOutcome, RecordData, RecordPage } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Command,
  CommandInput,
  CommandList,
  CommandGroup,
  CommandItem,
} from "@/components/ui/command";
import {
  clientFromOutcome,
  createdReferenceRecord,
  referenceConfigCreate,
  referenceCreateScope,
  type ReferenceCreateContext,
} from "./reference-create";

const RecordEditor = dynamic(
  () => import("./record-editor").then((record) => record.RecordEditor),
  { ssr: false },
);
const CommandDialog = dynamic(
  () =>
    import("@/features/commands/command-dialog").then(
      (command) => command.CommandDialog,
    ),
  { ssr: false },
);

/** Small source directory: read every page without exposing a partial list. */
async function allChannelOptions(path: string): Promise<RecordPage> {
  const [route, rawQuery] = path.split("?");
  const params = new URLSearchParams(rawQuery);
  const records: RecordData[] = [];
  const seen = new Set<string>();
  let total: number | undefined;
  do {
    params.set("offset", String(records.length));
    const page = await fetcher<RecordPage>(`${route}?${params}`);
    if (
      !Number.isSafeInteger(page.total) ||
      page.total < 0 ||
      (total !== undefined && total !== page.total) ||
      (page.records.length === 0 && records.length < page.total)
    )
      throw new Error("Не удалось загрузить полный список источников");
    total = page.total;
    for (const record of page.records) {
      if (seen.has(record.recordID))
        throw new Error("Список источников изменился. Повторите загрузку");
      seen.add(record.recordID);
      records.push(record);
    }
    if (records.length > total)
      throw new Error("Не удалось проверить список источников");
  } while (records.length < total);
  return { records, total: records.length, offset: 0, limit: records.length };
}

type ReferencePickerProps = {
  module: string;
  value: string;
  onChange: (value: string) => void;
  label: string;
  id?: string;
  invalid?: boolean;
  disabled?: boolean;
  filters?: Record<string, string>;
  allowedRecordIds?: readonly string[];
  allowCreate?: boolean;
};

export function ReferencePicker(props: ReferencePickerProps) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const scope = referenceCreateScope({
    userId: identity.userId,
    networkId,
    branchId,
    module: props.module,
    filters: props.filters ?? {},
  });
  const allowedRecordIds =
    props.allowedRecordIds === undefined
      ? undefined
      : referenceIds(props.allowedRecordIds);
  const boundedScope = JSON.stringify([
    scope,
    allowedRecordIds,
    schema.actor,
    schema.permissions,
  ]);
  return (
    <ScopedReferencePicker
      key={boundedScope}
      {...props}
      allowedRecordIds={allowedRecordIds}
      scope={boundedScope}
    />
  );
}

function ScopedReferencePicker({
  module,
  value,
  onChange,
  label,
  id,
  invalid,
  disabled,
  filters = {},
  allowedRecordIds,
  allowCreate = true,
  scope,
}: ReferencePickerProps & { scope: string }) {
  const { networkId, schema, branches } = useWorkspace();
  const { mutate } = useSWRConfig();
  const [open, setOpen] = useState(false);
  const [create, setCreate] = useState<
    | (ReferenceCreateContext & {
        mode: "config" | "client";
        initial: Record<string, unknown>;
      })
    | undefined
  >();
  const [createdHint, setCreatedHint] = useState(false);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [generation, setGeneration] = useState(0);
  const loadingMore = useRef<string | null>(null);
  const listId = useId();
  const liveValue = useRef(value);
  liveValue.current = value;
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const definition = schema.modules.find((item) => item.handle === module);
  const fixedFields = Object.entries(filters).map(([key, raw]) => ({
    name: key.startsWith("filter.") ? key.slice(7) : "",
    raw,
  }));
  const configCreate = referenceConfigCreate(
    definition,
    filters,
    branches.map((branch) => branch.recordID),
  );
  const canCreateConfig =
    definition?.writeMode === "config" &&
    module !== "networks" &&
    !definition.fields.some((field) => field.name === "publication_state") &&
    schema.permissions.editableModules.includes(module) &&
    Boolean(configCreate);
  const canCreateClient =
    module === "clients" &&
    Boolean(definition) &&
    schema.permissions.actions.includes("WF-01") &&
    fixedFields.every(({ name, raw }) => name === "active" && raw === "true");
  const canCreate =
    allowCreate &&
    allowedRecordIds === undefined &&
    (canCreateConfig || canCreateClient);
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search), 250);
    return () => clearTimeout(timer);
  }, [search]);
  const selectedAllowed =
    allowedRecordIds === undefined || allowedRecordIds.includes(value);
  const selected = useSWR<RecordData>(
    value && selectedAllowed
      ? `/v1/records/${module}/${value}?networkId=${networkId}`
      : null,
    fetcher,
  );
  const allChannels = module === "channels" && allowedRecordIds === undefined;
  const optionsPath = recordPath(module, networkId, {
    limit: 100,
    q: query,
    ...filters,
  });
  // Channels retain their existing all-pages behavior and scroll geometry.
  const channelOptions = useSWR<RecordPage>(
    open && allChannels ? optionsPath : null,
    allChannelOptions,
  );
  const pageScope = JSON.stringify([scope, query, generation]);
  const pages = useSWRInfinite<ReferencePage>(
    (index, previous) => {
      if (!open || allChannels) return null;
      if (index === 0) return ["reference-pages", pageScope, 0, null] as const;
      if (!previous || previous.scope !== pageScope || !previous.next)
        return null;
      return [
        "reference-pages",
        pageScope,
        previous.next.chunk,
        previous.next.cursor,
      ] as const;
    },
    ([, currentScope, chunk, cursor]: readonly [
      string,
      string,
      number,
      string | null,
    ]) =>
      readReferencePage(
        {
          module,
          networkId,
          allowedIds: allowedRecordIds,
          query,
          filters,
          scope: currentScope,
        },
        { chunk, cursor },
      ),
    {
      persistSize: false,
      revalidateFirstPage: false,
      revalidateOnFocus: false,
    },
  );
  const currentPages = pages.data?.every((page) => page.scope === pageScope)
    ? pages.data
    : undefined;
  const records = allChannels
    ? (channelOptions.data?.records ?? [])
    : (currentPages?.flatMap((page) => page.records) ?? []);
  const duplicate =
    !allChannels &&
    new Set(records.map((record) => record.recordID)).size !== records.length;
  const hasMore =
    !allChannels && !duplicate && Boolean(currentPages?.at(-1)?.next);
  const loadMore = () => {
    if (
      !open ||
      !hasMore ||
      pages.error ||
      pages.isValidating ||
      search !== query ||
      loadingMore.current === pageScope
    )
      return;
    const requestScope = pageScope;
    loadingMore.current = requestScope;
    void pages
      .setSize((size) => size + 1)
      .catch(() => undefined)
      .finally(() => {
        if (loadingMore.current === requestScope) loadingMore.current = null;
      });
  };
  const optionsError = allChannels
    ? channelOptions.error
    : pages.error || duplicate;
  const optionsLoading = allChannels
    ? channelOptions.isLoading
    : pages.isLoading;
  const retryOptions = () => {
    if (allChannels) void channelOptions.mutate();
    else if (duplicate) setGeneration((previous) => previous + 1);
    else void pages.mutate();
  };
  const afterCreate = (candidate: unknown, started: ReferenceCreateContext) => {
    if (
      !mounted.current ||
      started.scope !== scope ||
      started.selectedValue !== liveValue.current
    )
      return;
    const record = createdReferenceRecord(candidate, started, {
      scope,
      selectedValue: liveValue.current,
    });
    if (allChannels) void mutate(optionsPath);
    else setGeneration((previous) => previous + 1);
    setCreate(undefined);
    if (!record) {
      setCreatedHint(true);
      setOpen(true);
      return;
    }
    void mutate(
      `/v1/records/${module}/${record.recordID}?networkId=${networkId}`,
      record,
      { revalidate: false },
    );
    setCreatedHint(false);
    setOpen(false);
    onChange(record.recordID);
  };
  const beginCreate = () => {
    if (!definition || !canCreate || disabled) return;
    const initial = canCreateConfig ? configCreate!.initial : {};
    setCreate({
      scope,
      selectedValue: value,
      module,
      networkId,
      filters: { ...filters },
      initial,
      ...(canCreateConfig && configCreate?.createBranchId
        ? { createBranchId: configCreate.createBranchId }
        : {}),
      mode: canCreateClient ? "client" : "config",
    });
    setCreatedHint(false);
    setOpen(false);
  };
  return (
    <>
      <Popover
        modal
        open={open}
        onOpenChange={(next) => {
          if (next && allChannels) {
            setSearch("");
            setQuery("");
          }
          setOpen(next);
        }}
      >
        <PopoverTrigger asChild>
          <Button
            id={id}
            type="button"
            variant="outline"
            role="combobox"
            aria-haspopup="dialog"
            aria-controls={listId}
            aria-expanded={open}
            aria-label={label}
            aria-invalid={invalid}
            disabled={disabled}
            className="w-full justify-between"
          >
            <span className="truncate">
              {value
                ? !selectedAllowed
                  ? "Запись недоступна"
                  : selected.data
                    ? recordLabel(selected.data)
                    : selected.error
                      ? "Запись недоступна"
                      : "Загрузка…"
                : createdHint
                  ? "Создано — выберите…"
                  : "Выберите…"}
            </span>
            <ChevronsUpDown data-icon="inline-end" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          id={listId}
          role="dialog"
          aria-label={`Выбор: ${label}`}
          className="w-[min(400px,calc(100vw-2rem))] p-1"
          align="start"
        >
          <Command className="min-h-0" shouldFilter={false} loop>
            <CommandInput
              aria-label={`Поиск: ${label}`}
              placeholder="Найти по названию…"
              value={search}
              onValueChange={setSearch}
            />
            <div
              data-slot="reference-options-viewport"
              className="min-h-0 max-h-80 flex-1 overflow-y-auto overscroll-contain"
              onScroll={(event) => {
                const viewport = event.currentTarget;
                if (
                  viewport.scrollHeight -
                    viewport.scrollTop -
                    viewport.clientHeight <
                  80
                )
                  loadMore();
              }}
            >
              <CommandList
                aria-label={label}
                className="max-h-none overflow-visible"
              >
                <CommandGroup>
                  <CommandItem
                    value="__clear__"
                    onSelect={() => {
                      onChange("");
                      setCreatedHint(false);
                      setOpen(false);
                    }}
                  >
                    Не выбрано
                  </CommandItem>
                  {(!duplicate && search === query ? records : []).map(
                    (record) => (
                      <CommandItem
                        key={record.recordID}
                        value={record.recordID}
                        data-checked={value === record.recordID}
                        onSelect={() => {
                          onChange(record.recordID);
                          setCreatedHint(false);
                          setOpen(false);
                        }}
                      >
                        {recordLabel(record)}
                      </CommandItem>
                    ),
                  )}
                </CommandGroup>
              </CommandList>
            </div>
            {optionsError ? (
              <p role="alert" className="p-3 text-sm text-destructive">
                Не удалось загрузить варианты.{" "}
                <button
                  type="button"
                  className="underline"
                  onClick={retryOptions}
                >
                  Повторить
                </button>
              </p>
            ) : optionsLoading || search !== query ? (
              <p role="status" className="p-3 text-sm text-muted-foreground">
                Загрузка…
              </p>
            ) : records.length === 0 && !canCreate && !pages.isValidating ? (
              <p className="p-3 text-sm text-muted-foreground">
                Ничего не найдено
              </p>
            ) : null}
            {createdHint ? (
              <p role="status" className="p-2 text-sm text-muted-foreground">
                Запись создана, но выбрать её автоматически не удалось. Найдите
                её в списке.
              </p>
            ) : null}
            {hasMore && !optionsError && search === query ? (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={pages.isValidating}
                onClick={loadMore}
              >
                {pages.isValidating ? "Загрузка…" : "Загрузить ещё"}
              </Button>
            ) : null}
            {definition && canCreate ? (
              <div className="border-t p-1">
                <Button
                  type="button"
                  variant="ghost"
                  className="w-full justify-start"
                  onClick={beginCreate}
                >
                  <Plus data-icon="inline-start" />
                  Создать: {definition.label}
                </Button>
              </div>
            ) : null}
          </Command>
        </PopoverContent>
      </Popover>
      {create?.mode === "config" && definition ? (
        <RecordEditor
          module={definition}
          initial={create.initial}
          createBranchId={create.createBranchId}
          open
          onOpenChange={(next) => {
            if (!next) setCreate(undefined);
          }}
          onSuccess={(saved) => afterCreate(saved, create)}
        />
      ) : null}
      {create?.mode === "client" ? (
        <CommandDialog
          code="WF-01"
          open
          onOpenChange={(next) => {
            if (!next) setCreate(undefined);
          }}
          onResult={(outcome: ActionOutcome) =>
            afterCreate(clientFromOutcome(outcome), create)
          }
        />
      ) : null}
    </>
  );
}

export function ReferenceLabel({
  module,
  value,
}: {
  module: string;
  value: unknown;
}) {
  const { networkId } = useWorkspace();
  const result = useSWR<RecordData>(
    value
      ? `/v1/records/${module}/${String(value)}?networkId=${networkId}`
      : null,
    fetcher,
  );
  if (!value) return <>—</>;
  return (
    <>
      {result.data
        ? recordLabel(result.data)
        : result.error
          ? "Недоступно"
          : "…"}
    </>
  );
}
