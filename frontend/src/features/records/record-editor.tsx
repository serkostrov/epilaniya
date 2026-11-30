"use client";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useSWRConfig } from "swr";
import { toast } from "sonner";
import { ApiError, api } from "@/lib/api";
import type {
  FieldDefinition,
  JsonSchema,
  ModuleDefinition,
  RecordData,
} from "@/lib/types";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  SheetFooter,
} from "@/components/ui/sheet";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ErrorState } from "@/components/shared/async-state";
import { useValidationFocus } from "@/components/shared/use-validation-focus";
import { SchemaFields } from "@/features/commands/schema-fields";
import {
  FormSheetContent,
  formFieldGrid,
} from "@/components/shared/form-sheet";
import {
  buildRequest,
  describeErrors,
  mergeRefreshedDraft,
  requestToDraft,
  type Draft,
  type FieldErrors,
} from "@/features/commands/schema-model";
import { unknownOutcome } from "@/features/commands/intent";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { ReferencePicker } from "./reference-picker";
import { BookingMapFields, invalidBookingMap } from "./booking-map-fields";
import { Field, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { recordLabel } from "@/lib/format";
import {
  recordCreateContext,
  recordEditorBranch,
  recordEditorStorageKey,
  RecordSaveSession,
  validRecordCreateContext,
  type RecordEditorContext,
} from "./record-save-session";
import {
  presentationFieldVisibility,
  presentationFieldValueVisibility,
  presentationModuleLabel,
  type RecordPresentation,
} from "./presentation";

type Props = {
  module: ModuleDefinition;
  current?: RecordData;
  initial?: Draft;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSuccess?: (saved: RecordData) => void;
  presentation?: RecordPresentation;
  createBranchId?: string;
};
function editable(field: FieldDefinition) {
  return (
    !field.read_only &&
    !["network_id", "publication_state", "version"].includes(field.name)
  );
}
export function recordFormSchema(
  module: ModuleDefinition,
  editing: boolean,
  presentation: RecordPresentation = "record",
): JsonSchema {
  const properties: Record<string, JsonSchema> = {};
  const fields = module.fields.filter(
    (field) =>
      editable(field) &&
      presentationFieldVisibility(module, field, presentation),
  );
  for (const field of fields) {
    const type = field.logical_type;
    let value: JsonSchema = {
      type: "string",
      title: field.label,
      ...(field.reference ? { "x-reference": field.reference } : {}),
    };
    if (type === "B") value.type = "boolean";
    if (["M", "N", "P"].includes(type)) value.pattern = "^-?\\d+$";
    if (type === "Q") value.pattern = "^-?\\d+(\\.\\d{1,4})?$";
    if (type === "D") value.format = "date";
    if (type === "T") value.format = "date-time";
    if (type === "J")
      value = { ...value, type: ["object", "array"], "x-widget": "json" };
    if (field.options) {
      value.enum = Object.keys(field.options);
      value["x-labels"] = field.options;
    }
    if (field.multi || type.startsWith("RS:") || type === "FS")
      value = { type: "array", title: field.label, items: value };
    properties[field.name] = value;
  }
  return {
    type: "object",
    additionalProperties: false,
    properties,
    required: fields
      .filter((field) => field.required)
      .map((field) => field.name),
  };
}
export function RecordEditor(props: Props) {
  const workspace = useWorkspace();
  if (!props.open) return null;
  const category = props.module.handle === "visit_categories";
  const branchId = recordEditorBranch({
    module: props.module.handle,
    current: props.current,
    workspaceBranchId: workspace.branchId,
    createBranchId: props.createBranchId,
    allowedBranchIds: workspace.branches.map((branch) => branch.recordID),
  });
  const context: RecordEditorContext = {
    userId: workspace.identity.userId,
    networkId: workspace.networkId,
    module: props.module.handle,
    recordId: props.current?.recordID,
    branchId: branchId ?? "",
  };
  const locked =
    !workspace.schema.permissions.editableModules.includes(
      props.module.handle,
    ) ||
    (props.current?.publication_state &&
      props.current.publication_state !== "draft") ||
    branchId === null;
  if (locked)
    return (
      <Sheet open onOpenChange={props.onOpenChange}>
        <SheetContent className="w-full overflow-y-auto overscroll-contain sm:max-w-md">
          <SheetHeader>
            <SheetTitle>Редактирование недоступно</SheetTitle>
            <SheetDescription>
              {category && !context.branchId
                ? "Выберите филиал"
                : "Для этой записи требуется бизнес-действие или создание новой версии правил."}
            </SheetDescription>
          </SheetHeader>
        </SheetContent>
      </Sheet>
    );
  return (
    <EditorSession
      key={JSON.stringify([
        context,
        workspace.branchId,
        workspace.schema.actor,
        workspace.schema.permissions,
      ])}
      {...props}
      context={context}
      module={{
        ...props.module,
        fields: props.module.fields.filter(
          (field) =>
            presentationFieldVisibility(
              props.module,
              field,
              props.presentation,
            ) &&
            presentationFieldValueVisibility(
              field.name,
              props.current?.[field.name],
            ),
        ),
      }}
    />
  );
}
function EditorSession({
  module,
  current,
  initial,
  onOpenChange,
  onSuccess,
  presentation,
  context,
}: Props & { context: RecordEditorContext }) {
  const workspace = useWorkspace(),
    { mutate } = useSWRConfig();
  const storageKey = recordEditorStorageKey(context);
  const session = useRef<RecordSaveSession | null>(null);
  useLayoutEffect(() => {
    const current = new RecordSaveSession(context);
    session.current = current;
    return () => current.stop();
    // The parent remounts this form for its full context and permissions.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [schema] = useState(() =>
    recordFormSchema(module, Boolean(current), presentation),
  );
  const [starting] = useState(() => {
    let values: Draft = current ?? initial ?? {},
      uncertain = false,
      error = "",
      changed: string[] = [];
    try {
      const saved = sessionStorage.getItem(storageKey);
      if (saved) {
        uncertain = true;
        const payload = JSON.parse(saved);
        if (!validRecordCreateContext(payload.createContext, context))
          throw new Error("Сохранённый запрос относится к другому филиалу");
        if (payload.values && typeof payload.values === "object")
          values = payload.values;
        changed = Array.isArray(payload.changed)
          ? payload.changed.filter((key: unknown) => typeof key === "string")
          : Object.keys(values);
      }
    } catch {
      uncertain = true;
      error =
        "Не удалось прочитать сохранённый запрос. Проверьте список записей.";
    }
    if (!current && !uncertain)
      for (const field of module.fields.filter(editable))
        if (field.logical_type === "B" && field.required)
          values = { ...values, [field.name]: field.name === "active" };
    const branch = workspace.branches.find(
      (item) => item.recordID === values.branch_id,
    );
    return {
      draft: requestToDraft(
        schema,
        values,
        String(branch?.timezone ?? workspace.timeZone),
        "CRUD",
      ),
      uncertain,
      error,
      changed,
    };
  });
  const [draft, setDraft] = useState(starting.draft),
    [baseline, setBaseline] = useState(current);
  const [changed, setChanged] = useState<Set<string>>(
    () => new Set(starting.changed),
  );
  const [uncertain, setUncertain] = useState(starting.uncertain),
    [error, setError] = useState(starting.error),
    [errors, setErrors] = useState<FieldErrors>({});
  const formRef = useValidationFocus(errors);
  const [pending, setPending] = useState(false),
    busy = useRef(false),
    [conflict, setConflict] = useState(false);
  const timeZone = String(
    workspace.branches.find((item) => item.recordID === draft.branch_id)
      ?.timezone ?? workspace.timeZone,
  );
  useEffect(() => {
    if (
      !current ||
      !baseline ||
      current.recordID !== baseline.recordID ||
      current.revision <= baseline.revision ||
      changed.size > 0 ||
      pending ||
      busy.current
    )
      return;
    const freshZone = String(
      workspace.branches.find((item) => item.recordID === current.branch_id)
        ?.timezone ?? workspace.timeZone,
    );
    setDraft((previous) =>
      mergeRefreshedDraft(
        previous,
        requestToDraft(schema, current, freshZone, "CRUD"),
        changed,
      ),
    );
    setBaseline(current);
  }, [
    baseline,
    changed,
    current,
    pending,
    schema,
    workspace.branches,
    workspace.timeZone,
  ]);
  const reloadList = async () => {
    if (!session.current?.isActive()) return;
    await mutate(
      (key) =>
        typeof key === "string" &&
        key.startsWith(`/v1/records/${module.handle}`),
      undefined,
      { revalidate: true },
    );
  };
  async function refreshRecord() {
    if (!baseline) return;
    try {
      const fresh = await api<RecordData>(
        `/v1/records/${module.handle}/${baseline.recordID}?networkId=${workspace.networkId}`,
      );
      if (!session.current?.isActive()) return;
      if (
        module.handle === "visit_categories" &&
        (fresh.module !== module.handle ||
          fresh.recordID !== baseline.recordID ||
          fresh.network_id !== context.networkId ||
          fresh.branch_id !== context.branchId ||
          !Number.isSafeInteger(fresh.revision) ||
          fresh.revision < baseline.revision)
      )
        throw new Error("Не удалось подтвердить категорию выбранного филиала");
      const freshZone = String(
        workspace.branches.find((item) => item.recordID === fresh.branch_id)
          ?.timezone ?? workspace.timeZone,
      );
      setDraft((previous) =>
        mergeRefreshedDraft(
          previous,
          requestToDraft(schema, fresh, freshZone, "CRUD"),
          changed,
        ),
      );
      setBaseline(fresh);
      setConflict(false);
      setError(
        "Текущая версия прочитана. Проверьте введённые изменения перед сохранением.",
      );
    } catch (failure) {
      if (!session.current?.isActive()) return;
      setError((failure as Error).message);
    }
  }
  async function save() {
    const attempt = session.current;
    if (!attempt?.isActive() || busy.current || uncertain) return;
    const result = buildRequest(schema, draft, timeZone, "CRUD");
    if (
      module.handle === "booking_links" &&
      invalidBookingMap(result.request.form_config_json)
    )
      result.errors.form_config_json =
        "Проверьте ссылки и координаты Яндекс.Карт для филиалов";
    setErrors(result.errors);
    if (Object.keys(result.errors).length) {
      setError("Проверьте отмеченные поля");
      return;
    }
    const values = baseline
      ? Object.fromEntries(
          Object.entries(result.request).filter(
            ([name, value]) =>
              JSON.stringify(value) !== JSON.stringify(baseline[name]),
          ),
        )
      : result.request;
    if (baseline)
      for (const field of module.fields.filter(editable))
        if (
          Object.hasOwn(draft, field.name) &&
          (draft[field.name] === "" || draft[field.name] === undefined) &&
          baseline[field.name] !== undefined
        )
          values[field.name] = null;
    busy.current = true;
    setPending(true);
    setError("");
    let sent = false;
    try {
      sessionStorage.setItem(
        storageKey,
        JSON.stringify({
          values: result.request,
          changed: [...changed],
          createdAt: new Date().toISOString(),
          ...(recordCreateContext(context)
            ? { createContext: recordCreateContext(context) }
            : {}),
        }),
      );
      sent = true;
      const submitted = await attempt.submit(values, baseline);
      if ("ignored" in submitted || !attempt.isActive()) return;
      const saved = submitted.saved;
      try {
        sessionStorage.removeItem(storageKey);
      } catch {
        toast.warning(
          "Запись сохранена. Браузер не смог убрать старое предупреждение; повторно создавать запись не нужно.",
        );
      }
      try {
        await reloadList();
        if (!attempt.isActive()) return;
      } catch {
        if (!attempt.isActive()) return;
        toast.info(
          "Запись сохранена. Обновите список для просмотра результата.",
        );
      }
      toast.success(current ? "Изменения сохранены" : "Запись создана");
      try {
        onSuccess?.(saved);
      } catch {
        toast.info("Обновите список для просмотра результата.");
      }
      onOpenChange(false);
    } catch (failure) {
      if (!attempt.isActive()) return;
      setError(
        failure instanceof Error
          ? failure.message
          : "Не удалось сохранить запись",
      );
      if (sent && unknownOutcome(failure)) setUncertain(true);
      else {
        try {
          sessionStorage.removeItem(storageKey);
        } catch {
          /* The next open will safely request a result check. */
        }
      }
      if (failure instanceof ApiError) {
        setConflict(failure.code === "REVISION_CONFLICT");
        if (typeof failure.details?.field === "string")
          setErrors({ [failure.details.field]: failure.message });
      }
    } finally {
      busy.current = false;
      if (attempt.isActive()) setPending(false);
    }
  }
  function allowNewSave() {
    try {
      sessionStorage.removeItem(storageKey);
      setUncertain(false);
      if (baseline) {
        setConflict(true);
        setError("Прочитайте текущую версию перед повторным сохранением.");
      }
    } catch {
      setError(
        "Браузер не смог удалить сохранённый запрос. Новое сохранение заблокировано.",
      );
    }
  }
  function updateDraft(value: Draft) {
    setChanged(
      (previous) =>
        new Set([
          ...previous,
          ...Object.keys(value).filter(
            (name) =>
              JSON.stringify(value[name]) !== JSON.stringify(draft[name]),
          ),
        ]),
    );
    setDraft(value);
    setErrors({});
  }
  return (
    <Sheet
      open
      onOpenChange={(value) => {
        if (!pending) onOpenChange(value);
      }}
    >
      <FormSheetContent
        {...(module.handle === "visit_categories"
          ? { "aria-describedby": undefined }
          : {})}
        className="overflow-y-auto overscroll-contain px-6 pb-6"
        showCloseButton={!pending}
        onEscapeKeyDown={(event) => {
          if (pending) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (pending) event.preventDefault();
        }}
      >
        <form
          ref={formRef}
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            if (!pending && !uncertain && !conflict) void save();
          }}
        >
          <SheetHeader className="-mx-6 border-b px-6 py-4 pr-12">
            <SheetTitle>
              {module.handle === "visit_categories"
                ? current
                  ? "Редактировать категорию"
                  : "Добавить категорию"
                : current
                  ? "Редактировать запись"
                  : "Добавить запись"}
            </SheetTitle>
            {module.handle !== "visit_categories" ? (
              <SheetDescription>
                {presentationModuleLabel(module)}.{" "}
                {module.fields.some(
                  (field) => field.name === "publication_state",
                )
                  ? "Новая версия сохраняется черновиком; публикация выполняется отдельно."
                  : "Обязательные поля отмечены звёздочкой."}
              </SheetDescription>
            ) : null}
          </SheetHeader>
          {error ? (
            <ErrorState title="Проверьте сохранение" error={error} />
          ) : null}
          {Object.keys(errors).length ? (
            <ul
              role="alert"
              className="flex list-disc flex-col gap-1 pl-5 text-sm text-destructive"
            >
              {describeErrors(errors).map((message) => (
                <li key={message}>{message}</li>
              ))}
            </ul>
          ) : null}
          {uncertain ? (
            <Alert>
              <AlertTitle>Сохранение могло выполниться</AlertTitle>
              <AlertDescription>
                <p>
                  Повторное создание может привести к дублю. Сначала обновите
                  список и проверьте результат. Закрытие формы сохранит это
                  предупреждение.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => {
                    void reloadList().catch(() => {
                      if (session.current?.isActive())
                        setError(
                          "Не удалось обновить список. Проверьте подключение.",
                        );
                    });
                  }}
                >
                  Обновить список для проверки
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => onOpenChange(false)}
                >
                  Закрыть и проверить записи
                </Button>
                <Button
                  type="button"
                  variant="destructive"
                  onClick={allowNewSave}
                >
                  Проверил записи — разрешить новое сохранение
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {conflict ? (
            <Alert>
              <AlertTitle>Запись уже изменена</AlertTitle>
              <AlertDescription>
                <p>
                  Перечитайте её текущую версию. Введённые данные сохранятся для
                  проверки.
                </p>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => void refreshRecord()}
                >
                  Прочитать текущую версию
                </Button>
              </AlertDescription>
            </Alert>
          ) : null}
          {module.handle === "booking_links" ? (
            <BookingMapFields
              value={String(draft.form_config_json ?? "")}
              branchId={String(draft.branch_id ?? "")}
              branches={workspace.branches}
              disabled={pending || uncertain}
              onChange={(value) =>
                updateDraft({ ...draft, form_config_json: value })
              }
            />
          ) : null}
          {module.handle === "visit_categories" ? (
            <Field>
              <FieldLabel>Филиал</FieldLabel>
              <Input
                aria-label="Филиал"
                value={recordLabel(
                  workspace.branches.find(
                    (branch) => branch.recordID === context.branchId,
                  ),
                )}
                disabled
              />
            </Field>
          ) : null}
          <SchemaFields
            className={formFieldGrid}
            schema={schema}
            value={draft}
            onChange={updateDraft}
            environment={{
              code: "CRUD",
              root: draft,
              timeZone,
              errors,
              disabled: pending || uncertain,
              Reference: ReferencePicker,
            }}
          />
          <SheetFooter className="-mx-6 -mb-6 border-t px-6 py-4 sm:flex-row sm:justify-end">
            <Button
              type="button"
              variant="outline"
              disabled={pending}
              onClick={() => onOpenChange(false)}
            >
              Закрыть
            </Button>
            <Button type="submit" disabled={pending || uncertain || conflict}>
              {pending ? "Сохраняем…" : "Сохранить"}
            </Button>
          </SheetFooter>
        </form>
      </FormSheetContent>
    </Sheet>
  );
}
