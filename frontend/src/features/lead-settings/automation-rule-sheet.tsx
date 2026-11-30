"use client";

import { useEffect, useId, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import {
  Sheet,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import {
  ReferencePicker,
  ReferenceLabel,
} from "@/features/records/reference-picker";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { useValidationFocus } from "@/components/shared/use-validation-focus";
import { canonical } from "@/features/commands/intent";
import type { LeadStage } from "./lead-settings-page";
import {
  automationEffects,
  automationEvents,
  newAutomationEffect,
  objectValue,
  type AutomationEffect,
  type AutomationRule,
} from "./automation-model";

type Option = { value: string; label: string };
type EditorField = {
  key: string;
  label: string;
  type?: "text" | "number" | "boolean" | "stage" | "reference" | "references";
  module?: string;
  options?: Option[];
};
const assignments = [
  { value: "lead_responsible", label: "Ответственный сделки" },
  { value: "actor", label: "Сотрудник события" },
  { value: "unassigned", label: "Без назначения" },
  { value: "explicit", label: "Выбранные сотрудники" },
  { value: "group", label: "Группа сотрудников" },
];
const effectFields: Record<string, EditorField[]> = {
  create_task: [
    { key: "title", label: "Название задачи" },
    {
      key: "taskType",
      label: "Тип задачи",
      options: ["Связаться", "Записать", "УПР", "РОП", "ОКК", "Выполнить"].map(
        (value) => ({ value, label: value }),
      ),
    },
    {
      key: "dueInMinutes",
      label: "Срок задачи, минут после действия",
      type: "number",
    },
    { key: "assignment", label: "Назначение", options: assignments },
  ],
  send_message: [
    {
      key: "templateId",
      label: "Шаблон",
      type: "reference",
      module: "message_templates",
    },
    {
      key: "connectionId",
      label: "Подключение Telegram",
      type: "reference",
      module: "integration_connections",
    },
  ],
  confirmation: [
    {
      key: "templateId",
      label: "Шаблон подтверждения",
      type: "reference",
      module: "message_templates",
    },
    {
      key: "thankYouTemplateId",
      label: "Шаблон благодарности",
      type: "reference",
      module: "message_templates",
    },
    {
      key: "connectionId",
      label: "Подключение Telegram",
      type: "reference",
      module: "integration_connections",
    },
    { key: "targetStageId", label: "Этап при ответе «+»", type: "stage" },
  ],
  set_fields: [
    {
      key: "target",
      label: "Заполнить",
      options: [
        { value: "lead", label: "Сделку" },
        { value: "client", label: "Клиента" },
      ],
    },
  ],
  assign_responsible: [
    {
      key: "employeeId",
      label: "Ответственный",
      type: "reference",
      module: "employees",
    },
    {
      key: "relatedClient",
      label: "Также назначить в карточке клиента",
      type: "boolean",
    },
  ],
  transition: [{ key: "targetStageId", label: "Целевой этап", type: "stage" }],
  repeat_lead: [
    { key: "targetStageId", label: "Этап новой сделки", type: "stage" },
  ],
  classify_product: [
    { key: "emptyStageId", label: "Этап при нулевом остатке", type: "stage" },
    {
      key: "presentStageId",
      label: "Этап при положительном остатке",
      type: "stage",
    },
  ],
  link_client: [],
};

function MultiReference({
  module,
  label,
  value,
  disabled,
  onChange,
}: {
  module: string;
  label: string;
  value: string[];
  disabled: boolean;
  onChange: (ids: string[]) => void;
}) {
  return (
    <FieldSet className="gap-2">
      <FieldLegend variant="label">{label}</FieldLegend>
      {value.map((id) => (
        <div key={id} className="flex items-center justify-between gap-2">
          <span className="min-w-0 truncate">
            <ReferenceLabel module={module} value={id} />
          </span>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            disabled={disabled}
            aria-label={`Убрать ${label}: ${id}`}
            onClick={() => onChange(value.filter((item) => item !== id))}
          >
            <Trash2 aria-hidden />
          </Button>
        </div>
      ))}
      <ReferencePicker
        module={module}
        label={`Добавить: ${label}`}
        disabled={disabled}
        value=""
        onChange={(id) => {
          if (id && !value.includes(id)) onChange([...value, id]);
        }}
      />
    </FieldSet>
  );
}

function EffectEditor({
  effect,
  index,
  stages,
  roles,
  disabled,
  onChange,
  onRemove,
}: {
  effect: AutomationEffect;
  index: number;
  stages: LeadStage[];
  roles: Array<{ roleID: string; name: string; handle: string }>;
  disabled: boolean;
  onChange: (effect: AutomationEffect) => void;
  onRemove: () => void;
}) {
  const { schema } = useWorkspace();
  const prefix = useId();
  const fields = effectFields[effect.code];
  const patch = (key: string, value: unknown) => {
    const next = { ...effect, [key]: value };
    if (key === "taskType" && !value) delete next.taskType;
    if (
      key === "target" &&
      effect.code === "set_fields" &&
      value !== effect.target
    )
      next.fields = {};
    onChange(next);
  };
  if (!fields)
    return (
      <Alert>
        <AlertDescription>
          Сохранённое действие «{effect.code}» доступно только для чтения и
          будет сохранено без изменений.
        </AlertDescription>
      </Alert>
    );
  const extraFields: EditorField[] =
    effect.code === "create_task"
      ? [
          ...(effect.assignment === "explicit"
            ? [
                {
                  key: "employeeIds",
                  label: "Сотрудники",
                  type: "references" as const,
                  module: "employees",
                },
              ]
            : []),
        ]
      : [];
  const values = objectValue(effect.fields);
  const targetModule = effect.target === "client" ? "clients" : "leads";
  const allowedFields =
    targetModule === "clients"
      ? ["client_type"]
      : [
          "reminder_enabled",
          "refusal_process",
          "refusal_stage",
          "stage_entered_at",
        ];
  const labels: Record<string, string> = {
    client_type: "Тип клиента",
    reminder_enabled: "Напоминание включено",
    refusal_process: "Процесс отказа",
    refusal_stage: "Этап отказа",
    stage_entered_at: "Дата входа на этап",
  };
  const writableFields = allowedFields.map((name) => ({
    name,
    label:
      schema.modules
        .find((item) => item.handle === targetModule)
        ?.fields.find((field) => field.name === name)?.label ?? labels[name],
  }));
  const fieldOptions: Record<string, Option[]> = {
    refusal_process: [
      { value: "not_started", label: "Не начат" },
      { value: "started", label: "Начат" },
    ],
    client_type: [{ value: "repeat", label: "Повторный" }],
    stage_entered_at: [{ value: "event_time", label: "Дата события" }],
  };
  return (
    <FieldSet className="rounded-lg border p-3">
      <FieldLegend variant="label">
        {index + 1}.{" "}
        {automationEffects[effect.code as keyof typeof automationEffects]}
      </FieldLegend>
      <FieldGroup>
        {[...fields, ...extraFields].map((field) => {
          const id = `${prefix}-${field.key}`;
          if (field.type === "references")
            return (
              <MultiReference
                key={field.key}
                module={field.module!}
                label={field.label}
                disabled={disabled}
                value={(effect[field.key] as string[] | undefined) ?? []}
                onChange={(ids) => patch(field.key, ids)}
              />
            );
          return (
            <Field
              key={field.key}
              orientation={field.type === "boolean" ? "horizontal" : "vertical"}
            >
              <FieldLabel htmlFor={id}>{field.label}</FieldLabel>
              {field.type === "boolean" ? (
                <Checkbox
                  id={id}
                  disabled={disabled}
                  checked={!!effect[field.key]}
                  onCheckedChange={(checked) =>
                    patch(field.key, checked === true)
                  }
                />
              ) : field.type === "reference" ? (
                <ReferencePicker
                  id={id}
                  module={field.module!}
                  label={field.label}
                  value={String(effect[field.key] ?? "")}
                  disabled={disabled}
                  onChange={(value) => patch(field.key, value)}
                />
              ) : field.type === "stage" || field.options ? (
                <NativeSelect
                  id={id}
                  name={field.key}
                  disabled={disabled}
                  value={String(effect[field.key] ?? "")}
                  onChange={(event) => patch(field.key, event.target.value)}
                >
                  <NativeSelectOption value="">Выберите…</NativeSelectOption>
                  {(
                    field.options ??
                    stages
                      .filter((stage) => stage.recordID)
                      .map((stage) => ({
                        value: stage.recordID!,
                        label: stage.name,
                      }))
                  ).map((option) => (
                    <NativeSelectOption key={option.value} value={option.value}>
                      {option.label}
                    </NativeSelectOption>
                  ))}
                  {field.type === "stage" &&
                  effect[field.key] &&
                  !stages.some(
                    (stage) => stage.recordID === effect[field.key],
                  ) ? (
                    <NativeSelectOption value={String(effect[field.key])}>
                      Сохранённый недоступный этап
                    </NativeSelectOption>
                  ) : null}
                </NativeSelect>
              ) : (
                <Input
                  id={id}
                  name={field.key}
                  autoComplete="off"
                  type={field.type === "number" ? "number" : "text"}
                  min={field.type === "number" ? 0 : undefined}
                  step={field.type === "number" ? 1 : undefined}
                  required
                  disabled={disabled}
                  maxLength={field.type === "number" ? undefined : 500}
                  value={String(effect[field.key] ?? "")}
                  onChange={(event) =>
                    patch(
                      field.key,
                      field.type === "number"
                        ? Number(event.target.value)
                        : event.target.value,
                    )
                  }
                />
              )}
            </Field>
          );
        })}
        {effect.code === "create_task" && effect.assignment === "group" ? (
          <FieldSet>
            <FieldLegend variant="label">Группы сотрудников</FieldLegend>
            <RoleChoices
              roles={roles}
              value={(effect.roleIds as string[] | undefined) ?? []}
              disabled={disabled}
              onChange={(ids) => patch("roleIds", ids)}
            />
          </FieldSet>
        ) : null}
        {effect.code === "send_message" ? (
          <Badge variant="secondary" className="self-start">
            Telegram
          </Badge>
        ) : null}
        {effect.code === "set_fields" ? (
          <FieldSet>
            <FieldLegend variant="label">Поля</FieldLegend>
            {Object.entries(values).map(([key, value]) => {
              const definition = writableFields.find(
                (field) => field.name === key,
              );
              const scalar =
                typeof value === "string" ||
                typeof value === "number" ||
                typeof value === "boolean" ||
                value === null;
              return (
                <Field key={key}>
                  <FieldLabel htmlFor={`${prefix}-field-${key}`}>
                    {definition?.label ?? `Сохранённое поле: ${key}`}
                  </FieldLabel>
                  {scalar && definition ? (
                    key === "reminder_enabled" ? (
                      <Checkbox
                        id={`${prefix}-field-${key}`}
                        disabled={disabled}
                        checked={value === true}
                        onCheckedChange={(checked) =>
                          patch("fields", {
                            ...values,
                            [key]: checked === true,
                          })
                        }
                      />
                    ) : fieldOptions[key] ? (
                      <NativeSelect
                        id={`${prefix}-field-${key}`}
                        name={key}
                        disabled={disabled}
                        value={String(value ?? "")}
                        onChange={(event) =>
                          patch("fields", {
                            ...values,
                            [key]: event.target.value,
                          })
                        }
                      >
                        {fieldOptions[key].map((option) => (
                          <NativeSelectOption
                            key={option.value}
                            value={option.value}
                          >
                            {option.label}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    ) : (
                      <Input
                        id={`${prefix}-field-${key}`}
                        name={key}
                        autoComplete="off"
                        disabled={disabled}
                        maxLength={200}
                        value={value === null ? "" : String(value)}
                        onChange={(event) =>
                          patch("fields", {
                            ...values,
                            [key]: event.target.value,
                          })
                        }
                      />
                    )
                  ) : (
                    <Badge variant="outline">
                      Сохранённое значение доступно только для чтения
                    </Badge>
                  )}
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={disabled}
                    onClick={() =>
                      patch(
                        "fields",
                        Object.fromEntries(
                          Object.entries(values).filter(
                            ([name]) => name !== key,
                          ),
                        ),
                      )
                    }
                  >
                    Убрать поле
                  </Button>
                </Field>
              );
            })}
            <NativeSelect
              aria-label="Добавить поле"
              disabled={disabled}
              value=""
              onChange={(event) => {
                const key = event.target.value;
                if (key)
                  patch("fields", {
                    ...values,
                    [key]:
                      key === "reminder_enabled"
                        ? true
                        : (fieldOptions[key]?.[0].value ?? ""),
                  });
              }}
            >
              <NativeSelectOption value="">Добавить поле…</NativeSelectOption>
              {writableFields
                .filter((field) => !(field.name in values))
                .map((field) => (
                  <NativeSelectOption key={field.name} value={field.name}>
                    {field.label}
                  </NativeSelectOption>
                ))}
            </NativeSelect>
          </FieldSet>
        ) : null}
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="self-start"
          disabled={disabled}
          onClick={onRemove}
        >
          <Trash2 aria-hidden data-icon="inline-start" />
          Убрать действие
        </Button>
      </FieldGroup>
    </FieldSet>
  );
}

function RoleChoices({
  roles,
  value,
  disabled,
  onChange,
}: {
  roles: Array<{ roleID: string; name: string; handle: string }>;
  value: string[];
  disabled: boolean;
  onChange: (ids: string[]) => void;
}) {
  const prefix = useId();
  return (
    <div className="flex flex-col gap-2">
      {[...new Set([...roles.map((role) => role.roleID), ...value])].map(
        (id) => (
          <Field key={id} orientation="horizontal">
            <Checkbox
              id={`${prefix}-role-${id}`}
              disabled={disabled}
              checked={value.includes(id)}
              onCheckedChange={(checked) =>
                onChange(
                  checked
                    ? [...value, id]
                    : value.filter((item) => item !== id),
                )
              }
            />
            <FieldLabel htmlFor={`${prefix}-role-${id}`}>
              {roles.find((role) => role.roleID === id)?.name ||
                roles.find((role) => role.roleID === id)?.handle ||
                `Сохранённая роль ${id}`}
            </FieldLabel>
          </Field>
        ),
      )}
    </div>
  );
}

export function AutomationRuleSheet({
  initial,
  activationAllowed = false,
  stages,
  roles,
  version,
  busy,
  error,
  onClose,
  onSave,
}: {
  initial: AutomationRule;
  activationAllowed?: boolean;
  stages: LeadStage[];
  roles: Array<{ roleID: string; name: string; handle: string }>;
  version: string;
  busy: boolean;
  error: string;
  onClose: () => void;
  onSave: (rule: AutomationRule) => void;
}) {
  const [rule, setRule] = useState(() => structuredClone(initial));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [effectCode, setEffectCode] =
    useState<keyof typeof automationEffects>("create_task");
  const workspace = useWorkspace();
  const prefix = useId();
  const formRef = useValidationFocus(errors);
  const excluded = !!rule.exclusionReason;
  const readonly = busy || excluded;
  const patch = (value: Partial<AutomationRule>) => {
    if (!readonly) setRule((current) => ({ ...current, ...value }));
  };
  const predicate = rule.predicate;
  const changed = canonical(initial) !== canonical(rule);
  useEffect(() => {
    if (!changed) return;
    const prevent = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", prevent);
    return () => window.removeEventListener("beforeunload", prevent);
  }, [changed]);
  function submit() {
    const next: Record<string, string> = {};
    if (!rule.name.trim()) next.name = "Укажите название правила.";
    if (!rule.stageIds.length) next.stages = "Выберите хотя бы один этап.";
    if (
      !Number.isSafeInteger(rule.delayMinutes) ||
      rule.delayMinutes < 0 ||
      rule.delayMinutes > 525600
    )
      next.delay = "Укажите целую задержку от 0 до 525600 минут.";
    if (
      rule.anchor &&
      (!Number.isSafeInteger(rule.offsetMinutes) ||
        Math.abs(rule.offsetMinutes!) > 525600)
    )
      next.offset = "Укажите целое смещение от −525600 до 525600 минут.";
    if (!rule.effects.length && rule.enabled)
      next.effects = "Добавьте действие.";
    if (
      predicate.remainingUnits !== undefined &&
      !/^\d+(\.\d{1,4})?$/.test(predicate.remainingUnits)
    )
      next.remaining =
        "Укажите неотрицательный остаток с точностью до четырёх знаков.";
    for (const effect of rule.effects) {
      if (
        effect.code === "create_task" &&
        (!String(effect.title ?? "").trim() ||
          !Number.isSafeInteger(effect.dueInMinutes) ||
          Number(effect.dueInMinutes) < 0 ||
          Number(effect.dueInMinutes) > 525600 ||
          (effect.assignment === "explicit" &&
            !Array.isArray(effect.employeeIds)) ||
          (effect.assignment === "explicit" &&
            !(effect.employeeIds as string[]).length) ||
          (effect.assignment === "group" && !Array.isArray(effect.roleIds)) ||
          (effect.assignment === "group" &&
            !(effect.roleIds as string[]).length))
      )
        next.effects =
          "Для задачи укажите название, целый срок и сотрудников или роли выбранного назначения.";
      for (const field of effectFields[effect.code] ?? [])
        if (
          ["reference", "stage"].includes(field.type ?? "") &&
          !/^[1-9]\d*$/.test(String(effect[field.key] ?? ""))
        )
          next.effects = `Выберите «${field.label}» для действия ${automationEffects[effect.code as keyof typeof automationEffects]}.`;
      if (
        effect.code === "set_fields" &&
        !Object.keys(objectValue(effect.fields)).length
      )
        next.effects = "Выберите хотя бы одно поле для заполнения.";
    }
    setErrors(next);
    if (!Object.keys(next).length) onSave(rule);
  }
  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <SheetContent
        className="w-full overflow-y-auto overscroll-contain sm:max-w-2xl"
        aria-describedby={undefined}
        showCloseButton={!busy}
        onEscapeKeyDown={(event) => {
          if (busy) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (busy) event.preventDefault();
        }}
      >
        <form
          ref={formRef}
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (!readonly) submit();
          }}
        >
          <SheetHeader>
            <SheetTitle>
              {initial.name || "Новое правило автоматизации"}
            </SheetTitle>
          </SheetHeader>
          <div className="flex flex-col gap-4 px-4">
            {error ? (
              <Alert variant="destructive" role="alert">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            ) : null}
            {excluded ? (
              <Alert>
                <AlertDescription>
                  Исключено: {rule.exclusionReason}
                </AlertDescription>
              </Alert>
            ) : null}
            <FieldGroup>
              <Field data-invalid={!!errors.name}>
                <FieldLabel htmlFor={`${prefix}-name`}>Название</FieldLabel>
                <Input
                  id={`${prefix}-name`}
                  name="name"
                  autoComplete="off"
                  required
                  maxLength={200}
                  value={rule.name}
                  disabled={readonly}
                  aria-invalid={!!errors.name}
                  onChange={(event) => patch({ name: event.target.value })}
                />
                <FieldError>{errors.name}</FieldError>
              </Field>
              <Field>
                <FieldLabel htmlFor={`${prefix}-event`}>Событие</FieldLabel>
                <NativeSelect
                  id={`${prefix}-event`}
                  name="event"
                  disabled={readonly}
                  value={rule.event}
                  onChange={(event) =>
                    patch({
                      event: event.target.value as AutomationRule["event"],
                    })
                  }
                >
                  {Object.entries(automationEvents).map(([key, label]) => (
                    <NativeSelectOption key={key} value={key}>
                      {label}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </Field>
              <FieldSet aria-invalid={!!errors.stages}>
                <FieldLegend variant="label">Этапы</FieldLegend>
                {stages
                  .filter((stage) => stage.recordID)
                  .map((stage) => (
                    <Field key={stage.recordID} orientation="horizontal">
                      <Checkbox
                        id={`${prefix}-stage-${stage.recordID}`}
                        checked={rule.stageIds.includes(stage.recordID!)}
                        disabled={readonly}
                        onCheckedChange={(checked) =>
                          patch({
                            stageIds: checked
                              ? [...rule.stageIds, stage.recordID!]
                              : rule.stageIds.filter(
                                  (id) => id !== stage.recordID,
                                ),
                          })
                        }
                      />
                      <FieldLabel htmlFor={`${prefix}-stage-${stage.recordID}`}>
                        {stage.name}
                        {stage.active ? "" : " · отключён"}
                      </FieldLabel>
                    </Field>
                  ))}
                {rule.stageIds
                  .filter(
                    (id) => !stages.some((stage) => stage.recordID === id),
                  )
                  .map((id) => (
                    <Badge key={id} variant="warning">
                      Сохранённый недоступный этап {id}
                    </Badge>
                  ))}
                <FieldError>{errors.stages}</FieldError>
              </FieldSet>
              <FieldSet>
                <FieldLegend variant="label">Условия</FieldLegend>
                {(
                  [
                    ["branchIds", "Филиалы"],
                    ["excludedBranchIds", "Исключить филиалы"],
                  ] as const
                ).map(([key, label]) => (
                  <FieldSet key={key}>
                    <FieldLegend variant="label">{label}</FieldLegend>
                    {workspace.branches.map((branch) => (
                      <Field key={branch.recordID} orientation="horizontal">
                        <Checkbox
                          id={`${prefix}-${key}-${branch.recordID}`}
                          disabled={readonly}
                          checked={
                            predicate[key]?.includes(branch.recordID) ?? false
                          }
                          onCheckedChange={(checked) =>
                            patch({
                              predicate: {
                                ...predicate,
                                [key]: checked
                                  ? [...(predicate[key] ?? []), branch.recordID]
                                  : (predicate[key] ?? []).filter(
                                      (id) => id !== branch.recordID,
                                    ),
                              },
                            })
                          }
                        />
                        <FieldLabel
                          htmlFor={`${prefix}-${key}-${branch.recordID}`}
                        >
                          {String(branch.name ?? branch.recordID)}
                        </FieldLabel>
                      </Field>
                    ))}
                    {predicate[key]
                      ?.filter(
                        (id) =>
                          !workspace.branches.some(
                            (branch) => branch.recordID === id,
                          ),
                      )
                      .map((id) => (
                        <Badge key={id} variant="outline">
                          Сохранённый недоступный филиал
                        </Badge>
                      ))}
                  </FieldSet>
                ))}
                <MultiReference
                  module="decline_reasons"
                  label="Причины отказа"
                  value={predicate.refusalReasonIds ?? []}
                  disabled={readonly}
                  onChange={(ids) =>
                    patch({
                      predicate: { ...predicate, refusalReasonIds: ids },
                    })
                  }
                />
                <MultiReference
                  module="employees"
                  label="Ответственные сотрудники"
                  value={predicate.responsibleEmployeeIds ?? []}
                  disabled={readonly}
                  onChange={(ids) =>
                    patch({
                      predicate: { ...predicate, responsibleEmployeeIds: ids },
                    })
                  }
                />
                <FieldSet>
                  <FieldLegend variant="label">Роли ответственных</FieldLegend>
                  <RoleChoices
                    roles={roles}
                    value={predicate.responsibleRoleIds ?? []}
                    disabled={readonly}
                    onChange={(ids) =>
                      patch({
                        predicate: { ...predicate, responsibleRoleIds: ids },
                      })
                    }
                  />
                </FieldSet>
                <Field data-invalid={!!errors.remaining}>
                  <FieldLabel htmlFor={`${prefix}-remaining`}>
                    Точный остаток продукта (пусто — любой)
                  </FieldLabel>
                  <Input
                    id={`${prefix}-remaining`}
                    name="remainingUnits"
                    autoComplete="off"
                    inputMode="decimal"
                    disabled={readonly}
                    value={predicate.remainingUnits ?? ""}
                    aria-invalid={!!errors.remaining}
                    onChange={(event) => {
                      const next = { ...predicate };
                      if (event.target.value)
                        next.remainingUnits = event.target.value.replace(
                          ",",
                          ".",
                        );
                      else delete next.remainingUnits;
                      patch({ predicate: next });
                    }}
                  />
                  <FieldError>{errors.remaining}</FieldError>
                </Field>
                {Object.keys(predicate).some(
                  (key) =>
                    ![
                      "branchIds",
                      "excludedBranchIds",
                      "refusalReasonIds",
                      "remainingUnits",
                      "responsibleEmployeeIds",
                      "responsibleRoleIds",
                    ].includes(key),
                ) ? (
                  <Badge variant="outline">
                    Дополнительные сохранённые условия не изменяются
                  </Badge>
                ) : null}
              </FieldSet>
              <Field data-invalid={!!errors.delay}>
                <FieldLabel htmlFor={`${prefix}-delay`}>
                  Задержка действия, минут
                </FieldLabel>
                <Input
                  id={`${prefix}-delay`}
                  name="delayMinutes"
                  type="number"
                  min={0}
                  step={1}
                  required
                  autoComplete="off"
                  disabled={readonly}
                  value={rule.delayMinutes}
                  aria-invalid={!!errors.delay}
                  onChange={(event) =>
                    patch({ delayMinutes: Number(event.target.value) })
                  }
                />
                <FieldError>{errors.delay}</FieldError>
              </Field>
              <Field>
                <FieldLabel htmlFor={`${prefix}-anchor`}>
                  Отсчёт времени
                </FieldLabel>
                <NativeSelect
                  id={`${prefix}-anchor`}
                  name="anchor"
                  disabled={readonly}
                  value={rule.anchor ?? ""}
                  onChange={(event) => {
                    const next = { ...rule };
                    if (event.target.value) {
                      next.anchor = event.target
                        .value as AutomationRule["anchor"];
                      next.offsetMinutes ??= 0;
                    } else {
                      delete next.anchor;
                      delete next.offsetMinutes;
                    }
                    setRule(next);
                  }}
                >
                  <NativeSelectOption value="">От события</NativeSelectOption>
                  <NativeSelectOption value="visit_start">
                    От начала визита
                  </NativeSelectOption>
                  <NativeSelectOption value="product_expiry">
                    От окончания продукта
                  </NativeSelectOption>
                </NativeSelect>
              </Field>
              {rule.anchor ? (
                <Field data-invalid={!!errors.offset}>
                  <FieldLabel htmlFor={`${prefix}-offset`}>
                    Смещение, минут (минус — до события)
                  </FieldLabel>
                  <Input
                    id={`${prefix}-offset`}
                    name="offsetMinutes"
                    type="number"
                    step={1}
                    required
                    autoComplete="off"
                    disabled={readonly}
                    value={rule.offsetMinutes ?? 0}
                    aria-invalid={!!errors.offset}
                    onChange={(event) =>
                      patch({ offsetMinutes: Number(event.target.value) })
                    }
                  />
                  <FieldError>{errors.offset}</FieldError>
                </Field>
              ) : null}
              <FieldSet aria-invalid={!!errors.effects}>
                <FieldLegend variant="label">Действия</FieldLegend>
                {rule.effects.map((effect, index) => (
                  <EffectEditor
                    key={index}
                    effect={effect}
                    index={index}
                    stages={stages}
                    roles={roles}
                    disabled={readonly}
                    onChange={(value) =>
                      patch({
                        effects: rule.effects.map((item, i) =>
                          i === index ? value : item,
                        ),
                      })
                    }
                    onRemove={() =>
                      patch({
                        effects: rule.effects.filter((_, i) => i !== index),
                      })
                    }
                  />
                ))}
                <Field>
                  <FieldLabel htmlFor={`${prefix}-action`}>
                    Добавить действие
                  </FieldLabel>
                  <NativeSelect
                    id={`${prefix}-action`}
                    disabled={readonly}
                    value={effectCode}
                    onChange={(event) =>
                      setEffectCode(event.target.value as typeof effectCode)
                    }
                  >
                    {Object.entries(automationEffects).map(([key, label]) => (
                      <NativeSelectOption key={key} value={key}>
                        {label}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <Button
                    type="button"
                    variant="outline"
                    className="self-start"
                    disabled={readonly}
                    onClick={() =>
                      patch({
                        effects: [
                          ...rule.effects,
                          newAutomationEffect(effectCode),
                        ],
                      })
                    }
                  >
                    <Plus aria-hidden data-icon="inline-start" />
                    Добавить действие
                  </Button>
                  <FieldError>{errors.effects}</FieldError>
                </Field>
              </FieldSet>
              <Field orientation="horizontal">
                <Checkbox
                  id={`${prefix}-enabled`}
                  disabled={readonly || !activationAllowed}
                  checked={rule.enabled}
                  onCheckedChange={(checked) =>
                    patch({ enabled: checked === true })
                  }
                />
                <FieldLabel htmlFor={`${prefix}-enabled`}>
                  Правило включено
                </FieldLabel>
              </Field>
              <div className="flex flex-wrap gap-2">
                <Badge variant="outline">Версия правила {rule.version}</Badge>
                <Badge variant="secondary">
                  Версия набора {version.slice(0, 12)}
                </Badge>
                {rule.sourceRuleId ? (
                  <Badge variant="outline">Источник {rule.sourceRuleId}</Badge>
                ) : null}
              </div>
            </FieldGroup>
          </div>
          <SheetFooter>
            <Button
              type="button"
              variant="outline"
              disabled={busy}
              onClick={onClose}
            >
              Закрыть
            </Button>
            {!excluded ? (
              <Button type="submit" disabled={busy}>
                {busy ? "Сохраняем…" : "Сохранить правило"}
              </Button>
            ) : null}
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}
