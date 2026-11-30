"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import useSWR from "swr";
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  Plus,
  RefreshCw,
  Trash2,
} from "lucide-react";
import { ApiError, executeAction, fetcher } from "@/lib/api";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import {
  clearIntent,
  prepareIntent,
  persistIntent,
  readIntent,
  unknownOutcome,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
} from "@/features/commands/intent";
import {
  accessErrorMessage,
  isAccessConflict,
} from "@/features/access/access-utils";
import { PageHeader } from "@/components/shared/page-header";
import { FormSheetContent } from "@/components/shared/form-sheet";
import { AutomationRulesCard } from "./automation-rules-card";
import type { AutomationSnapshot } from "./automation-model";
import { IncomingRulesCard } from "./incoming-rules-card";
import { GiftSettings } from "@/features/gift-wheel/gift-settings";
import {
  EmptyState,
  ErrorState,
  LoadingState,
} from "@/components/shared/async-state";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardAction,
  CardContent,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldGroup, FieldLabel, FieldSet } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import {
  Sheet,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

const PIPELINE_WORKFLOW = "WF-24";

export type LeadStage = {
  pipelineCode?: string;
  pipelineName?: string;
  sourcePipelineId?: string | null;
  sourceStatusId?: string | null;
  recordID?: string;
  code: string;
  name: string;
  color: string | null;
  sortOrder: string;
  isInitial: boolean;
  isTerminal: boolean;
  occupiesSlot: boolean;
  countsAsAttended: boolean;
  active: boolean;
};

export type LeadTransition = {
  recordID?: string;
  name?: string;
  fromStateId: string;
  toStateId: string;
  actionCode?: string;
  allowedRoleIds: string[];
  conditions: unknown[];
  effectCodes: unknown[];
  active: boolean;
};

export type LeadPipeline = {
  version: string;
  automation?: AutomationSnapshot;
  stages: LeadStage[];
  transitions: LeadTransition[];
  roles: Array<{ roleID: string; handle: string; name: string }>;
};

type PipelineRequest = {
  networkId: string;
  mode: "lead_pipeline";
  expectedVersion: string;
  stages: LeadStage[];
  transitions: LeadTransition[];
};

type Notice = { kind: "error" | "success" | "pending"; text: string };

type StageSheetState = {
  index: number;
  isNew: boolean;
  value: LeadStage;
};

type TransitionSheetState = {
  index: number;
  isNew: boolean;
  value: LeadTransition;
};

type Condition = {
  field: string;
  op: "required" | "equals";
  value?: unknown;
};

type CreateTaskEffect = {
  code: "create_task";
  title: string;
  dueInMinutes: number;
  assignment: "lead_responsible" | "actor" | "unassigned";
};

const conditionFields = [
  { value: "refusal_reason_id", label: "Причина отказа" },
  { value: "next_contact_at", label: "Следующий контакт" },
  { value: "note", label: "Комментарий" },
] as const;

const taskAssignments = [
  { value: "lead_responsible", label: "Ответственный сделки" },
  { value: "actor", label: "Текущий сотрудник" },
  { value: "unassigned", label: "Не назначать" },
] as const;

function copyPipeline(pipeline: LeadPipeline) {
  return {
    stages: pipeline.stages.map((stage) => ({ ...stage })),
    transitions: pipeline.transitions.map((transition) => ({
      ...transition,
      allowedRoleIds: [...transition.allowedRoleIds],
      conditions: structuredClone(transition.conditions),
      effectCodes: structuredClone(transition.effectCodes),
    })),
  };
}

function formatJson(value: unknown) {
  return JSON.stringify(value, null, 2);
}

function isCreateTaskEffect(value: unknown): value is CreateTaskEffect {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.code === "create_task" &&
    typeof candidate.title === "string" &&
    typeof candidate.dueInMinutes === "number" &&
    Number.isFinite(candidate.dueInMinutes) &&
    ["lead_responsible", "actor", "unassigned"].includes(
      String(candidate.assignment),
    )
  );
}

function newCreateTaskEffect(): CreateTaskEffect {
  return {
    code: "create_task",
    title: "Новая задача",
    dueInMinutes: 60,
    assignment: "unassigned",
  };
}

function conditionFieldLabel(field: string) {
  return (
    conditionFields.find((option) => option.value === field)?.label ??
    (field ? `Сохранённое поле: ${field}` : "Выберите поле")
  );
}

function conditionFieldOptions(conditions: Condition[]) {
  const known: Set<string> = new Set(
    conditionFields.map((option) => option.value),
  );
  const saved = conditions
    .map((condition) => condition.field)
    .filter((field) => field && !known.has(field));
  return [
    ...conditionFields,
    ...[...new Set(saved)].map((field) => ({
      value: field,
      label: conditionFieldLabel(field),
    })),
  ];
}

function isSimpleCondition(value: unknown): value is Condition {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.field !== "string" ||
    !["required", "equals"].includes(String(candidate.op))
  )
    return false;
  return Object.keys(candidate).every((key) =>
    ["field", "op", "value"].includes(key),
  );
}

function simpleConditions(value: unknown[]): value is Condition[] {
  return value.every(isSimpleCondition);
}

function stageOptionValue(stage: LeadStage) {
  return stage.recordID ?? `code:${stage.code}`;
}

function stageLabel(stage: LeadStage) {
  const state = stage.active ? "" : " · отключён";
  return `${stage.name || stage.code}${state}`;
}

function transitionIdentity(transition: LeadTransition, index: number) {
  return transition.recordID ?? `new-${index}`;
}

function transitionDisplayName(
  transition: LeadTransition,
  targetLabel: string,
) {
  return transition.name?.trim() || targetLabel || "Переход";
}

function newStage(index: number, usedCodes: Set<string>): LeadStage {
  let code = `stage_${index + 1}`;
  let suffix = 2;
  while (usedCodes.has(code)) code = `stage_${index + 1}_${suffix++}`;
  return {
    code,
    name: "Новый этап",
    color: "#64748b",
    sortOrder: String(index + 1),
    isInitial: false,
    isTerminal: false,
    occupiesSlot: false,
    countsAsAttended: false,
    active: true,
  };
}

function newTransition(stages: LeadStage[]): LeadTransition {
  const options = stages.map(stageOptionValue);
  return {
    fromStateId: options[0] ?? "",
    toStateId: options[1] ?? options[0] ?? "",
    allowedRoleIds: [],
    conditions: [],
    effectCodes: [],
    active: true,
  };
}

function conditionValueText(value: unknown) {
  if (typeof value === "string") return value;
  return value === undefined ? "" : formatJson(value);
}

function readStorage() {
  try {
    return typeof window === "undefined" ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

function isPipelineSnapshot(value: unknown): value is LeadPipeline {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.version === "string" &&
    Array.isArray(candidate.stages) &&
    candidate.stages.every(
      (stage) =>
        stage &&
        typeof stage === "object" &&
        typeof (stage as Record<string, unknown>).code === "string" &&
        typeof (stage as Record<string, unknown>).name === "string" &&
        typeof (stage as Record<string, unknown>).sortOrder === "string" &&
        typeof (stage as Record<string, unknown>).isInitial === "boolean" &&
        typeof (stage as Record<string, unknown>).isTerminal === "boolean" &&
        typeof (stage as Record<string, unknown>).active === "boolean",
    ) &&
    Array.isArray(candidate.transitions) &&
    candidate.transitions.every(
      (transition) =>
        transition &&
        typeof transition === "object" &&
        typeof (transition as Record<string, unknown>).fromStateId ===
          "string" &&
        typeof (transition as Record<string, unknown>).toStateId === "string" &&
        (!("name" in (transition as Record<string, unknown>)) ||
          typeof (transition as Record<string, unknown>).name === "string") &&
        Array.isArray((transition as Record<string, unknown>).allowedRoleIds) &&
        Array.isArray((transition as Record<string, unknown>).conditions) &&
        Array.isArray((transition as Record<string, unknown>).effectCodes) &&
        typeof (transition as Record<string, unknown>).active === "boolean",
    ) &&
    Array.isArray(candidate.roles) &&
    candidate.roles.every(
      (role) =>
        role &&
        typeof role === "object" &&
        typeof (role as Record<string, unknown>).roleID === "string" &&
        typeof (role as Record<string, unknown>).handle === "string" &&
        typeof (role as Record<string, unknown>).name === "string",
    )
  );
}

function isPipelineRequest(
  value: unknown,
  networkId: string,
): value is PipelineRequest {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate.networkId === networkId &&
    candidate.mode === "lead_pipeline" &&
    typeof candidate.expectedVersion === "string" &&
    Array.isArray(candidate.stages) &&
    Array.isArray(candidate.transitions) &&
    candidate.transitions.every(
      (transition) =>
        transition &&
        typeof transition === "object" &&
        (!("name" in transition) || typeof transition.name === "string"),
    )
  );
}

function PipelineNotice({ notice }: { notice: Notice }) {
  return (
    <Alert
      aria-live={notice.kind === "error" ? "assertive" : "polite"}
      variant={notice.kind === "error" ? "destructive" : "default"}
    >
      <AlertTitle>
        {notice.kind === "success"
          ? "Изменения применены"
          : notice.kind === "pending"
            ? "Операция обрабатывается"
            : "Не удалось сохранить воронку"}
      </AlertTitle>
      <AlertDescription>{notice.text}</AlertDescription>
    </Alert>
  );
}

function StageEditor({
  stages,
  busy,
  onAdd,
  onEdit,
  onRemove,
  onMove,
}: {
  stages: LeadStage[];
  busy: boolean;
  onAdd: () => void;
  onEdit: (index: number) => void;
  onRemove: (index: number) => void;
  onMove: (index: number, direction: -1 | 1) => void;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Этапы</CardTitle>
        <CardAction>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={onAdd}
          >
            <Plus data-icon="inline-start" />
            Добавить этап
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {stages.length ? (
          stages.map((stage, index) => {
            const stageId = stage.recordID ?? `new-stage-${index}`;
            return (
              <div
                key={stageId}
                className="flex min-w-0 flex-wrap items-center gap-3 rounded-lg border bg-background px-3 py-3"
              >
                <div className="flex min-w-0 flex-1 items-center gap-2">
                  <span className="text-muted-foreground">{index + 1}.</span>
                  <div className="min-w-0">
                    <div className="wrap-anywhere font-medium">
                      {stage.name || stage.code || "Новый этап"}
                    </div>
                    <div className="mt-0.5 truncate text-xs text-muted-foreground">
                      {stage.code || "Код не указан"}
                    </div>
                  </div>
                  <Badge variant="neutral">
                    {stage.pipelineName ?? "База клиентов"}
                  </Badge>
                  {stage.isInitial ? (
                    <Badge variant="info">Входящие</Badge>
                  ) : null}
                  {stage.isTerminal ? (
                    <Badge variant="neutral">Конечный</Badge>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => onEdit(index)}
                  >
                    Изменить
                  </Button>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`Поднять этап ${stage.name || stage.code}`}
                    disabled={busy || index === 0}
                    onClick={() => onMove(index, -1)}
                  >
                    <ArrowUp aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`Опустить этап ${stage.name || stage.code}`}
                    disabled={busy || index === stages.length - 1}
                    onClick={() => onMove(index, 1)}
                  >
                    <ArrowDown aria-hidden="true" />
                  </Button>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`Убрать этап ${stage.name || stage.code}`}
                    disabled={busy}
                    onClick={() => onRemove(index)}
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                </div>
              </div>
            );
          })
        ) : (
          <EmptyState
            title="Этапов нет"
            description="Добавьте хотя бы один входящий этап."
          />
        )}
      </CardContent>
    </Card>
  );
}

function ConditionsEditor({
  transition,
  transitionKey,
  busy,
  onChange,
}: {
  transition: LeadTransition;
  transitionKey: string;
  busy: boolean;
  onChange: (conditions: unknown[]) => void;
}) {
  const conditions = transition.conditions;
  if (!simpleConditions(conditions)) {
    return (
      <Field>
        <FieldLabel htmlFor={`${transitionKey}-conditions-json`}>
          Условия (JSON)
        </FieldLabel>
        <Badge variant="warning" className="self-start">
          Сложное условие сохраняется без изменений
        </Badge>
        <Textarea
          id={`${transitionKey}-conditions-json`}
          value={formatJson(conditions)}
          readOnly
          disabled={busy}
          className="font-mono text-xs"
        />
      </Field>
    );
  }
  const fields = conditionFieldOptions(conditions);
  return (
    <FieldSet className="gap-2 rounded-lg border p-3">
      <legend className="text-sm font-medium">Условия</legend>
      {conditions.map((condition, index) => (
        <div
          key={`${transitionKey}-condition-${index}`}
          className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_9rem_minmax(0,1fr)_auto]"
        >
          <NativeSelect
            aria-label={`Поле условия ${index + 1}`}
            value={condition.field}
            disabled={busy}
            onChange={(event) => {
              const next = [...conditions];
              next[index] = { ...condition, field: event.target.value };
              onChange(next);
            }}
          >
            <NativeSelectOption value="">Выберите поле</NativeSelectOption>
            {fields.map((option) => (
              <NativeSelectOption key={option.value} value={option.value}>
                {option.label}
              </NativeSelectOption>
            ))}
          </NativeSelect>
          <NativeSelect
            aria-label={`Оператор условия ${index + 1}`}
            value={condition.op}
            disabled={busy}
            onChange={(event) => {
              const next = [...conditions];
              const op = event.target.value as Condition["op"];
              next[index] =
                op === "required"
                  ? { field: condition.field, op }
                  : { ...condition, op };
              onChange(next);
            }}
          >
            <NativeSelectOption value="required">Заполнено</NativeSelectOption>
            <NativeSelectOption value="equals">Равно</NativeSelectOption>
          </NativeSelect>
          {condition.op === "equals" ? (
            <Input
              aria-label={`Значение условия ${index + 1}`}
              value={conditionValueText(condition.value)}
              disabled={busy}
              placeholder="Значение"
              onChange={(event) => {
                const next = [...conditions];
                next[index] = { ...condition, value: event.target.value };
                onChange(next);
              }}
            />
          ) : (
            <span className="flex items-center text-sm text-muted-foreground">
              Любое непустое значение
            </span>
          )}
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={`Удалить условие ${index + 1}`}
            disabled={busy}
            onClick={() =>
              onChange(conditions.filter((_, item) => item !== index))
            }
          >
            <Trash2 aria-hidden="true" />
          </Button>
        </div>
      ))}
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="self-start"
        disabled={busy}
        onClick={() =>
          onChange([
            ...conditions,
            { field: conditionFields[0].value, op: "required" },
          ])
        }
      >
        <Plus data-icon="inline-start" />
        Добавить условие
      </Button>
    </FieldSet>
  );
}

function EffectsEditor({
  effects,
  transitionKey,
  busy,
  onChange,
}: {
  effects: unknown[];
  transitionKey: string;
  busy: boolean;
  onChange: (effects: unknown[]) => void;
}) {
  return (
    <FieldSet className="gap-3 rounded-lg border p-3">
      <legend className="text-sm font-medium">Действия после перехода</legend>
      {effects.length ? (
        <div className="flex flex-col gap-3">
          {effects.map((effect, index) => {
            if (isCreateTaskEffect(effect)) {
              return (
                <div
                  key={`${transitionKey}-create-task-${index}`}
                  className="flex flex-col gap-3 rounded-lg border bg-background p-3"
                >
                  <div className="flex items-center justify-between gap-2">
                    <Badge variant="info">Создать задачу</Badge>
                    <Button
                      type="button"
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`Удалить действие ${index + 1}`}
                      disabled={busy}
                      onClick={() =>
                        onChange(effects.filter((_, item) => item !== index))
                      }
                    >
                      <Trash2 aria-hidden="true" />
                    </Button>
                  </div>
                  <FieldGroup className="gap-3">
                    <Field>
                      <FieldLabel
                        htmlFor={`${transitionKey}-effect-${index}-title`}
                      >
                        Название задачи
                      </FieldLabel>
                      <Input
                        id={`${transitionKey}-effect-${index}-title`}
                        value={effect.title}
                        disabled={busy}
                        onChange={(event) => {
                          const next = [...effects];
                          next[index] = {
                            ...effect,
                            title: event.target.value,
                          } satisfies CreateTaskEffect;
                          onChange(next);
                        }}
                      />
                    </Field>
                    <div className="grid gap-3 md:grid-cols-2">
                      <Field>
                        <FieldLabel
                          htmlFor={`${transitionKey}-effect-${index}-due`}
                        >
                          Срок (минуты)
                        </FieldLabel>
                        <Input
                          id={`${transitionKey}-effect-${index}-due`}
                          type="number"
                          min={0}
                          step={1}
                          value={effect.dueInMinutes}
                          disabled={busy}
                          onChange={(event) => {
                            const next = [...effects];
                            next[index] = {
                              ...effect,
                              dueInMinutes: Number(event.target.value),
                            } satisfies CreateTaskEffect;
                            onChange(next);
                          }}
                        />
                      </Field>
                      <Field>
                        <FieldLabel
                          htmlFor={`${transitionKey}-effect-${index}-assignment`}
                        >
                          Назначение
                        </FieldLabel>
                        <NativeSelect
                          id={`${transitionKey}-effect-${index}-assignment`}
                          value={effect.assignment}
                          disabled={busy}
                          onChange={(event) => {
                            const next = [...effects];
                            next[index] = {
                              ...effect,
                              assignment: event.target
                                .value as CreateTaskEffect["assignment"],
                            } satisfies CreateTaskEffect;
                            onChange(next);
                          }}
                        >
                          {taskAssignments.map((option) => (
                            <NativeSelectOption
                              key={option.value}
                              value={option.value}
                            >
                              {option.label}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </Field>
                    </div>
                  </FieldGroup>
                </div>
              );
            }

            if (typeof effect === "string") {
              return (
                <Field key={`${transitionKey}-legacy-effect-${index}`}>
                  <FieldLabel htmlFor={`${transitionKey}-effect-${index}`}>
                    Сохранённое действие {index + 1}
                  </FieldLabel>
                  <Input
                    id={`${transitionKey}-effect-${index}`}
                    value={effect}
                    readOnly
                    disabled={busy}
                  />
                </Field>
              );
            }

            return (
              <details key={`${transitionKey}-legacy-effect-${index}`}>
                <summary className="cursor-pointer text-sm font-medium">
                  Сохранённое действие {index + 1}
                </summary>
                <Textarea
                  value={formatJson(effect)}
                  readOnly
                  disabled={busy}
                  className="mt-2 font-mono text-xs"
                  aria-label={`Содержимое сохранённого действия ${index + 1}`}
                />
              </details>
            );
          })}
        </div>
      ) : (
        <span className="text-sm text-muted-foreground">Действий нет</span>
      )}
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="self-start"
        disabled={busy || effects.length >= 10}
        onClick={() => onChange([...effects, newCreateTaskEffect()])}
      >
        <Plus data-icon="inline-start" />
        Создать задачу
      </Button>
    </FieldSet>
  );
}

function TransitionEditor({
  transitions,
  stages,
  busy,
  onAdd,
  onEdit,
  onRemove,
}: {
  transitions: LeadTransition[];
  stages: LeadStage[];
  busy: boolean;
  onAdd: () => void;
  onEdit: (index: number) => void;
  onRemove: (index: number) => void;
}) {
  const options = stages.map((stage) => ({
    value: stageOptionValue(stage),
    label: stageLabel(stage),
  }));
  return (
    <Card>
      <CardHeader>
        <CardTitle>Переходы</CardTitle>
        <CardAction>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={onAdd}
          >
            <Plus data-icon="inline-start" />
            Добавить переход
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {transitions.length ? (
          transitions.map((transition, index) => {
            const key = transitionIdentity(transition, index);
            const stateOptions = [
              ...options,
              ...[transition.fromStateId, transition.toStateId]
                .filter(
                  (value) =>
                    value && !options.some((option) => option.value === value),
                )
                .map((value) => ({
                  value,
                  label: "Этап из текущего перехода",
                })),
            ];
            const fromLabel =
              stateOptions.find(
                (option) => option.value === transition.fromStateId,
              )?.label ?? transition.fromStateId;
            const toLabel =
              stateOptions.find(
                (option) => option.value === transition.toStateId,
              )?.label ?? transition.toStateId;
            const displayName = transitionDisplayName(transition, toLabel);
            const taskCount = transition.effectCodes.filter((effect) =>
              isCreateTaskEffect(effect),
            ).length;
            return (
              <div
                key={key}
                className="flex min-w-0 flex-wrap items-center gap-3 rounded-lg border bg-background px-3 py-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-medium">{displayName}</span>
                    {!transition.active ? (
                      <Badge variant="neutral">Отключён</Badge>
                    ) : null}
                    {transition.allowedRoleIds.length === 0 ? (
                      <Badge variant="warning">Доступ запрещён</Badge>
                    ) : null}
                  </div>
                  <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
                    <span className="wrap-anywhere">{fromLabel}</span>
                    <span aria-hidden="true">→</span>
                    <span className="wrap-anywhere">{toLabel}</span>
                    {transition.conditions.length ? (
                      <Badge variant="neutral">
                        Условия: {transition.conditions.length}
                      </Badge>
                    ) : null}
                    {transition.effectCodes.length ? (
                      <Badge variant="neutral">
                        Действия:{" "}
                        {taskCount
                          ? `Создать задачу ×${taskCount}`
                          : transition.effectCodes.length}
                      </Badge>
                    ) : null}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => onEdit(index)}
                  >
                    Изменить
                  </Button>
                  <Button
                    type="button"
                    size="icon-sm"
                    variant="ghost"
                    aria-label={`Убрать переход ${index + 1}`}
                    disabled={busy}
                    onClick={() => onRemove(index)}
                  >
                    <Trash2 aria-hidden="true" />
                  </Button>
                </div>
              </div>
            );
          })
        ) : (
          <EmptyState
            title="Переходов нет"
            description="Добавьте переход между этапами."
          />
        )}
      </CardContent>
    </Card>
  );
}

function StageSettingsSheet({
  sheet,
  stages,
  busy,
  onOpenChange,
  onChange,
  onSave,
}: {
  sheet: StageSheetState | null;
  stages: LeadStage[];
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (update: Partial<LeadStage>) => void;
  onSave: () => void;
}) {
  if (!sheet) return null;
  const { value: stage } = sheet;
  const stageId = sheet.isNew ? "new" : (stage.recordID ?? String(sheet.index));
  const codeLocked = Boolean(stage.recordID);
  return (
    <Sheet open onOpenChange={onOpenChange}>
      <FormSheetContent className="overflow-y-auto">
        <SheetHeader>
          <SheetTitle>
            {sheet.isNew ? "Новый этап" : `Этап · ${stage.name || stage.code}`}
          </SheetTitle>
          <SheetDescription className="sr-only">
            Настройка этапа воронки
          </SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-5 px-4 pb-6">
          <FieldGroup className="gap-3">
            <Field>
              <FieldLabel htmlFor={`lead-stage-${stageId}-pipeline`}>
                Воронка
              </FieldLabel>
              <NativeSelect
                id={`lead-stage-${stageId}-pipeline`}
                value={stage.pipelineCode ?? "default"}
                disabled={busy || !sheet.isNew}
                onChange={(event) => {
                  const selected = stages.find(
                    (item) =>
                      (item.pipelineCode ?? "default") === event.target.value,
                  );
                  onChange({
                    pipelineCode: event.target.value,
                    pipelineName: selected?.pipelineName ?? "База клиентов",
                  });
                }}
              >
                {[
                  ...new Map(
                    stages.map((item) => [
                      item.pipelineCode ?? "default",
                      item.pipelineName ?? "База клиентов",
                    ]),
                  ).entries(),
                ].map(([code, name]) => (
                  <NativeSelectOption key={code} value={code}>
                    {name}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </Field>
            <div className="grid gap-3 md:grid-cols-2">
              <Field>
                <FieldLabel htmlFor={`lead-stage-${stageId}-code`}>
                  Код
                </FieldLabel>
                <Input
                  id={`lead-stage-${stageId}-code`}
                  value={stage.code}
                  readOnly={codeLocked}
                  disabled={busy}
                  onChange={(event) => onChange({ code: event.target.value })}
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={`lead-stage-${stageId}-name`}>
                  Название
                </FieldLabel>
                <Input
                  id={`lead-stage-${stageId}-name`}
                  value={stage.name}
                  disabled={busy}
                  onChange={(event) => onChange({ name: event.target.value })}
                />
              </Field>
            </div>
            <Field>
              <FieldLabel htmlFor={`lead-stage-${stageId}-color`}>
                Цвет
              </FieldLabel>
              <div className="flex items-center gap-2">
                <input
                  id={`lead-stage-${stageId}-color-picker`}
                  type="color"
                  aria-label={`Цвет этапа ${stage.name || stage.code}`}
                  className="size-10 rounded-lg border border-input bg-transparent p-1"
                  value={
                    stage.color && /^#[0-9a-f]{6}$/i.test(stage.color)
                      ? stage.color
                      : "#64748b"
                  }
                  disabled={busy}
                  onChange={(event) => onChange({ color: event.target.value })}
                />
                <Input
                  id={`lead-stage-${stageId}-color`}
                  value={stage.color ?? ""}
                  placeholder="#64748b"
                  disabled={busy}
                  onChange={(event) =>
                    onChange({ color: event.target.value || null })
                  }
                />
              </div>
            </Field>
            <FieldSet className="gap-2 rounded-lg border p-3">
              <legend className="sr-only">Параметры этапа</legend>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="lead-initial-stage"
                  checked={stage.isInitial}
                  disabled={busy}
                  onChange={() => onChange({ isInitial: true })}
                />
                Входящий этап
              </label>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={stage.isTerminal}
                  disabled={busy || stage.isInitial}
                  onCheckedChange={(value) =>
                    onChange({ isTerminal: value === true })
                  }
                />
                Конечный этап
              </label>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={stage.active}
                  disabled={busy}
                  onCheckedChange={(value) =>
                    onChange({ active: value === true })
                  }
                />
                Этап активен
              </label>
            </FieldSet>
          </FieldGroup>
        </div>
        <SheetFooter className="border-t">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            Отмена
          </Button>
          <Button type="button" disabled={busy} onClick={onSave}>
            Применить этап
          </Button>
        </SheetFooter>
      </FormSheetContent>
    </Sheet>
  );
}

function TransitionSettingsSheet({
  sheet,
  stages,
  roles,
  busy,
  onOpenChange,
  onChange,
  onSave,
}: {
  sheet: TransitionSheetState | null;
  stages: LeadStage[];
  roles: LeadPipeline["roles"];
  busy: boolean;
  onOpenChange: (open: boolean) => void;
  onChange: (update: Partial<LeadTransition>) => void;
  onSave: () => void;
}) {
  if (!sheet) return null;
  const { value: transition } = sheet;
  const key = `lead-transition-${sheet.isNew ? "new" : (transition.recordID ?? sheet.index)}`;
  const options = stages.map((stage) => ({
    value: stageOptionValue(stage),
    label: stageLabel(stage),
  }));
  const stateOptions = [
    ...options,
    ...[transition.fromStateId, transition.toStateId]
      .filter(
        (value) => value && !options.some((option) => option.value === value),
      )
      .map((value) => ({
        value,
        label: "Этап из текущего перехода",
      })),
  ];
  const targetLabel =
    stateOptions.find((option) => option.value === transition.toStateId)
      ?.label ?? transition.toStateId;
  const displayName = transitionDisplayName(transition, targetLabel);
  const humanIds = new Set(roles.map((role) => role.roleID));
  const selectedHuman = transition.allowedRoleIds.filter((roleId) =>
    humanIds.has(roleId),
  );
  const legacyCount = transition.allowedRoleIds.length - selectedHuman.length;
  return (
    <Sheet open onOpenChange={onOpenChange}>
      <FormSheetContent className="overflow-y-auto">
        <SheetHeader>
          <SheetTitle>{sheet.isNew ? "Новый переход" : displayName}</SheetTitle>
          <SheetDescription className="sr-only">
            Настройка перехода между этапами
          </SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-5 px-4 pb-6">
          <FieldGroup className="gap-3">
            <Field>
              <FieldLabel htmlFor={`${key}-name`}>Название</FieldLabel>
              <Input
                id={`${key}-name`}
                value={transition.name ?? ""}
                disabled={busy}
                onChange={(event) => onChange({ name: event.target.value })}
              />
            </Field>
            <div className="grid gap-3 md:grid-cols-2">
              <Field>
                <FieldLabel htmlFor={`${key}-from`}>Из этапа</FieldLabel>
                <NativeSelect
                  id={`${key}-from`}
                  value={transition.fromStateId}
                  disabled={busy}
                  onChange={(event) =>
                    onChange({ fromStateId: event.target.value })
                  }
                >
                  <NativeSelectOption value="">
                    Выберите этап
                  </NativeSelectOption>
                  {stateOptions.map((option) => (
                    <NativeSelectOption
                      key={`from-${option.value}`}
                      value={option.value}
                    >
                      {option.label}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </Field>
              <Field>
                <FieldLabel htmlFor={`${key}-to`}>В этап</FieldLabel>
                <NativeSelect
                  id={`${key}-to`}
                  value={transition.toStateId}
                  disabled={busy}
                  onChange={(event) =>
                    onChange({ toStateId: event.target.value })
                  }
                >
                  <NativeSelectOption value="">
                    Выберите этап
                  </NativeSelectOption>
                  {stateOptions.map((option) => (
                    <NativeSelectOption
                      key={`to-${option.value}`}
                      value={option.value}
                    >
                      {option.label}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </Field>
            </div>
            <Field>
              <FieldLabel htmlFor={`${key}-action`}>Команда</FieldLabel>
              <Input
                id={`${key}-action`}
                readOnly
                value={transition.actionCode ?? "Создаётся автоматически"}
                aria-label={`Команда перехода ${sheet.index + 1}`}
              />
            </Field>
            <FieldSet className="gap-2 rounded-lg border p-3">
              <legend className="text-sm font-medium">Роли</legend>
              {roles.length ? (
                <div className="grid gap-2 sm:grid-cols-2">
                  {roles.map((role) => (
                    <label
                      key={role.roleID}
                      className="flex items-center gap-2 rounded-lg border px-3 py-2 text-sm"
                    >
                      <Checkbox
                        checked={selectedHuman.includes(role.roleID)}
                        disabled={busy}
                        onCheckedChange={(value) => {
                          const selected = new Set(selectedHuman);
                          if (value === true) selected.add(role.roleID);
                          else selected.delete(role.roleID);
                          const legacy = transition.allowedRoleIds.filter(
                            (roleId) => !humanIds.has(roleId),
                          );
                          onChange({
                            allowedRoleIds: [...legacy, ...selected],
                          });
                        }}
                      />
                      <span className="min-w-0 wrap-anywhere">
                        {role.name || role.handle}
                      </span>
                    </label>
                  ))}
                </div>
              ) : (
                <span className="text-sm text-muted-foreground">
                  Роли сети не найдены
                </span>
              )}
              {legacyCount > 0 ? (
                <Badge variant="neutral">
                  Сохранённых служебных ролей: {legacyCount}
                </Badge>
              ) : null}
              {transition.allowedRoleIds.length === 0 ? (
                <span className="text-sm text-muted-foreground">
                  Пустой список запрещает переход на уровне домена.
                </span>
              ) : null}
            </FieldSet>
            <ConditionsEditor
              transition={transition}
              transitionKey={key}
              busy={busy}
              onChange={(conditions) => onChange({ conditions })}
            />
            <EffectsEditor
              effects={transition.effectCodes}
              transitionKey={key}
              busy={busy}
              onChange={(effectCodes) => onChange({ effectCodes })}
            />
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                checked={transition.active}
                disabled={busy}
                onCheckedChange={(value) =>
                  onChange({ active: value === true })
                }
              />
              Переход активен
            </label>
          </FieldGroup>
        </div>
        <SheetFooter className="border-t">
          <Button
            type="button"
            variant="outline"
            disabled={busy}
            onClick={() => onOpenChange(false)}
          >
            Отмена
          </Button>
          <Button type="button" disabled={busy} onClick={onSave}>
            Применить переход
          </Button>
        </SheetFooter>
      </FormSheetContent>
    </Sheet>
  );
}

export function LeadSettingsPage() {
  const workspace = useWorkspace();
  const [tab, setTab] = useState("automation");
  const canManage =
    workspace.schema.permissions.actions.includes(PIPELINE_WORKFLOW);
  const pipelineKey = `/v1/lead-pipeline?networkId=${encodeURIComponent(workspace.networkId)}`;
  const pipeline = useSWR<LeadPipeline>(
    canManage ? pipelineKey : null,
    fetcher,
  );
  const [draft, setDraft] = useState<{
    stages: LeadStage[];
    transitions: LeadTransition[];
  } | null>(null);
  const [baseVersion, setBaseVersion] = useState("");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>();
  const [conflict, setConflict] = useState(false);
  const [storageReady, setStorageReady] = useState(false);
  const [storageError, setStorageError] = useState("");
  const [intent, setIntent] = useState<Intent | null>(null);
  const [stageSheet, setStageSheet] = useState<StageSheetState | null>(null);
  const [transitionSheet, setTransitionSheet] =
    useState<TransitionSheetState | null>(null);
  const scope = useMemo(
    () => ({
      userId: workspace.identity.userId,
      networkId: workspace.networkId,
      code: PIPELINE_WORKFLOW,
    }),
    [workspace.identity.userId, workspace.networkId],
  );
  const loadedScope = useRef("");
  const previousPipelineKey = useRef(pipelineKey);
  const mounted = useRef(true);
  const scopeIdentity = `${scope.userId}:${scope.networkId}`;
  const scopeIdentityRef = useRef(scopeIdentity);
  const scopeGeneration = useRef(0);
  if (scopeIdentityRef.current !== scopeIdentity) {
    scopeIdentityRef.current = scopeIdentity;
    scopeGeneration.current += 1;
  }
  const isCurrentScope = (generation: number, identity: string) =>
    mounted.current &&
    scopeGeneration.current === generation &&
    scopeIdentityRef.current === identity;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const storage = readStorage();
    setStorageReady(false);
    setStorageError("");
    setIntent(null);
    setBusy(false);
    setRefreshing(false);
    setNotice(undefined);
    setConflict(false);
    setDraft(null);
    setBaseVersion("");
    setDirty(false);
    setStageSheet(null);
    setTransitionSheet(null);
    loadedScope.current = "";
    if (!storage) {
      setStorageError(
        "Браузер не предоставил локальное хранилище для безопасного повтора.",
      );
      return;
    }
    try {
      setIntent(readIntent(storage, scope));
      setStorageReady(true);
    } catch (error) {
      setStorageError(
        error instanceof Error
          ? error.message
          : "Не удалось прочитать сохранённую операцию.",
      );
    }
  }, [pipelineKey, scope]);

  useEffect(() => {
    if (previousPipelineKey.current !== pipelineKey) {
      previousPipelineKey.current = pipelineKey;
      return;
    }
    if (!pipeline.data || !isPipelineSnapshot(pipeline.data)) return;
    const scopeVersion = `${scopeIdentity}:${pipeline.data.version}`;
    if (!draft || loadedScope.current === "") {
      setDraft(copyPipeline(pipeline.data));
      setBaseVersion(pipeline.data.version);
      setDirty(false);
      setConflict(false);
      loadedScope.current = scopeVersion;
      return;
    }
    if (!loadedScope.current.startsWith(`${scopeIdentity}:`)) return;
    if (pipeline.data.version === baseVersion) return;
    if (dirty) {
      setConflict(true);
      return;
    }
    setDraft(copyPipeline(pipeline.data));
    setBaseVersion(pipeline.data.version);
    setDirty(false);
    setConflict(false);
    loadedScope.current = scopeVersion;
  }, [baseVersion, dirty, draft, pipeline.data, pipelineKey, scopeIdentity]);

  const requestFor = (
    value: { stages: LeadStage[]; transitions: LeadTransition[] },
    version: string,
  ): PipelineRequest => ({
    networkId: workspace.networkId,
    mode: "lead_pipeline",
    expectedVersion: version,
    stages: value.stages.map((stage) => ({
      ...stage,
      ...(stage.recordID ? { recordID: stage.recordID } : {}),
    })),
    transitions: value.transitions.map((transition) => ({
      ...transition,
      ...(transition.recordID ? { recordID: transition.recordID } : {}),
      ...(transition.name !== undefined ? { name: transition.name } : {}),
      ...(transition.actionCode ? { actionCode: transition.actionCode } : {}),
      allowedRoleIds: [...transition.allowedRoleIds],
      conditions: structuredClone(transition.conditions),
      effectCodes: structuredClone(transition.effectCodes),
    })),
  });

  function openStageEditor(index: number) {
    const stage = draft?.stages[index];
    if (!stage) return;
    setStageSheet({
      index,
      isNew: false,
      value: { ...stage },
    });
  }

  function updateStageSheet(update: Partial<LeadStage>) {
    setStageSheet((current) => {
      if (!current) return current;
      const value = {
        ...current.value,
        ...update,
        ...(update.isInitial === true ? { isTerminal: false } : {}),
      };
      return { ...current, value };
    });
  }

  function saveStageSheet() {
    if (!stageSheet) return;
    const { index, isNew, value } = stageSheet;
    setDraft((current) => {
      if (!current) return current;
      if (isNew) {
        const stages = current.stages.map((stage) =>
          value.isInitial &&
          (stage.pipelineCode ?? "default") ===
            (value.pipelineCode ?? "default")
            ? { ...stage, isInitial: false }
            : stage,
        );
        return { ...current, stages: [...stages, { ...value }] };
      }
      const previous = current.stages[index];
      if (!previous) return current;
      const stages = current.stages.map((stage, item) => {
        if (item === index) {
          return {
            ...stage,
            ...value,
            ...(value.isInitial === true ? { isTerminal: false } : {}),
          };
        }
        return value.isInitial === true &&
          (stage.pipelineCode ?? "default") ===
            (value.pipelineCode ?? "default")
          ? { ...stage, isInitial: false }
          : stage;
      });
      if (value.code !== previous.code && !previous.recordID) {
        const oldRef = `code:${previous.code}`;
        const newRef = `code:${value.code}`;
        const transitions = current.transitions.map((transition) => ({
          ...transition,
          fromStateId:
            transition.fromStateId === oldRef ? newRef : transition.fromStateId,
          toStateId:
            transition.toStateId === oldRef ? newRef : transition.toStateId,
        }));
        return { stages, transitions };
      }
      return { ...current, stages };
    });
    setDirty(true);
    setStageSheet(null);
  }

  function addStage() {
    if (!draft) return;
    setStageSheet({
      index: draft.stages.length,
      isNew: true,
      value: newStage(
        draft.stages.length,
        new Set(draft.stages.map((item) => item.code)),
      ),
    });
  }

  function removeStage(index: number) {
    setDraft((current) =>
      current
        ? {
            ...current,
            stages: current.stages.filter((_, item) => item !== index),
          }
        : current,
    );
    setDirty(true);
  }

  function moveStage(index: number, direction: -1 | 1) {
    setDraft((current) => {
      if (!current) return current;
      const target = index + direction;
      if (target < 0 || target >= current.stages.length) return current;
      const stages = [...current.stages];
      [stages[index], stages[target]] = [stages[target], stages[index]];
      return { ...current, stages };
    });
    setDirty(true);
  }

  function openTransitionEditor(index: number) {
    const transition = draft?.transitions[index];
    if (!transition || !draft) return;
    const conditions = structuredClone(transition.conditions);
    setTransitionSheet({
      index,
      isNew: false,
      value: {
        ...transition,
        allowedRoleIds: [...transition.allowedRoleIds],
        conditions,
        effectCodes: structuredClone(transition.effectCodes),
      },
    });
  }

  function updateTransitionSheet(update: Partial<LeadTransition>) {
    setTransitionSheet((current) => {
      if (!current) return current;
      return {
        ...current,
        value: {
          ...current.value,
          ...update,
          ...(update.allowedRoleIds
            ? { allowedRoleIds: [...update.allowedRoleIds] }
            : {}),
          ...(update.conditions
            ? { conditions: structuredClone(update.conditions) }
            : {}),
          ...(update.effectCodes
            ? { effectCodes: structuredClone(update.effectCodes) }
            : {}),
        },
      };
    });
  }

  function saveTransitionSheet() {
    if (!transitionSheet) return;
    const { index, isNew, value } = transitionSheet;
    setDraft((current) => {
      if (!current) return current;
      const conditions = structuredClone(value.conditions);
      const next = {
        ...value,
        allowedRoleIds: [...value.allowedRoleIds],
        conditions,
        effectCodes: structuredClone(value.effectCodes),
      };
      return isNew
        ? { ...current, transitions: [...current.transitions, next] }
        : {
            ...current,
            transitions: current.transitions.map((transition, item) =>
              item === index ? next : transition,
            ),
          };
    });
    setDirty(true);
    setTransitionSheet(null);
  }

  function removeTransition(index: number) {
    setDraft((current) =>
      current
        ? {
            ...current,
            transitions: current.transitions.filter(
              (_, item) => item !== index,
            ),
          }
        : current,
    );
    setDirty(true);
  }

  function addTransition() {
    if (!draft) return;
    setTransitionSheet({
      index: draft.transitions.length,
      isNew: true,
      value: newTransition(draft.stages),
    });
  }

  async function sendRequest(
    request: PipelineRequest,
    previousIntent?: Intent | null,
  ) {
    if (!isPipelineRequest(request, workspace.networkId)) {
      setNotice({
        kind: "error",
        text: "Сохранённая операция имеет неподдерживаемый формат WF-24.",
      });
      return false;
    }
    const generation = scopeGeneration.current;
    const requestScope = scopeIdentity;
    const storage = readStorage();
    if (!storage) {
      setStorageError(
        "Браузер не предоставил локальное хранилище для безопасного повтора.",
      );
      return false;
    }
    const wasUnknown = intent?.state === "unknown";
    let currentIntent: Intent;
    try {
      currentIntent = prepareIntent(
        scope,
        request,
        previousIntent ?? intent,
        previousIntent?.key,
      );
      persistIntent(storage, currentIntent);
      setIntent(currentIntent);
    } catch (error) {
      setNotice({ kind: "error", text: accessErrorMessage(error) });
      return false;
    }
    setBusy(true);
    setConflict(false);
    setNotice({
      kind: "pending",
      text: "Проверяем версию и сохраняем порядок этапов.",
    });
    try {
      const outcome = await executeAction(
        PIPELINE_WORKFLOW,
        request,
        currentIntent.key,
        currentIntent.userId,
      );
      const result = outcome.result?.pipeline;
      if (!isCurrentScope(generation, requestScope)) return false;
      if (!isPipelineSnapshot(result)) {
        throw new ApiError(
          502,
          "WORKFLOW_RESULT_INVALID",
          "Сервер не вернул сохранённую воронку.",
        );
      }
      if (!isCurrentScope(generation, requestScope)) return false;
      if (!settleIntent(storage, currentIntent, "clear", true)) return false;
      setIntent(null);
      setDraft(copyPipeline(result));
      setBaseVersion(result.version);
      setDirty(false);
      setConflict(false);
      loadedScope.current = `${requestScope}:${result.version}`;
      setNotice({
        kind: "success",
        text: "Порядок этапов и переходы сохранены.",
      });
      await pipeline.mutate(result, { revalidate: false });
      if (!isCurrentScope(generation, requestScope)) return false;
      return true;
    } catch (error) {
      if (!isCurrentScope(generation, requestScope)) return false;
      if (retainsUnresolvedIntent(error, wasUnknown)) {
        // The persisted intent alert is the single recovery surface for an
        // uncertain result. Clear the transient pending/error notice so the
        // same failure is not announced twice.
        setNotice(undefined);
      } else {
        const rejected = { ...currentIntent, state: "rejected" as const };
        try {
          if (!settleIntent(storage, currentIntent, "rejected", true))
            return false;
          setIntent(rejected);
        } catch {
          setStorageError("Не удалось сохранить состояние ошибки операции.");
        }
        setConflict(isAccessConflict(error));
        setNotice({ kind: "error", text: accessErrorMessage(error) });
        if (isAccessConflict(error)) await pipeline.mutate();
      }
      return false;
    } finally {
      if (isCurrentScope(generation, requestScope)) setBusy(false);
    }
  }

  async function refreshPipeline() {
    if (busy || refreshing) return;
    const generation = scopeGeneration.current;
    const requestScope = scopeIdentity;
    setRefreshing(true);
    try {
      const latest = await pipeline.mutate();
      if (!isCurrentScope(generation, requestScope)) return;
      if (!latest || !isPipelineSnapshot(latest)) {
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не вернул актуальную воронку.",
        );
      }
      setDraft(copyPipeline(latest));
      setBaseVersion(latest.version);
      setDirty(false);
      setConflict(false);
      setNotice(undefined);
      loadedScope.current = `${requestScope}:${latest.version}`;
    } catch (error) {
      if (isCurrentScope(generation, requestScope))
        setNotice({ kind: "error", text: accessErrorMessage(error) });
    } finally {
      if (isCurrentScope(generation, requestScope)) setRefreshing(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (
      busy ||
      refreshing ||
      !draft ||
      !pipeline.data ||
      !baseVersion ||
      !storageReady ||
      storageError ||
      intent?.state === "unknown"
    )
      return;
    await sendRequest(requestFor(draft, baseVersion));
  }

  if (!canManage)
    return (
      <div className="flex flex-col gap-4">
        <PageHeader title="Воронка сделок">
          <Button variant="outline" size="sm" asChild>
            <Link href="/settings/decline_reasons">Причины отказа</Link>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link href="/settings">
              <ArrowLeft data-icon="inline-start" />
              Все настройки
            </Link>
          </Button>
        </PageHeader>
        <EmptyState
          title="Раздел недоступен"
          description="Для настройки воронки нужна роль с доступом к WF-24."
        />
      </div>
    );

  if (pipeline.error)
    return (
      <div className="flex flex-col gap-4">
        <PageHeader title="Воронка сделок" />
        <ErrorState
          error={accessErrorMessage(pipeline.error)}
          onRetry={() => void pipeline.mutate()}
        />
      </div>
    );
  if (pipeline.data && !isPipelineSnapshot(pipeline.data))
    return (
      <div className="flex flex-col gap-4">
        <PageHeader title="Воронка сделок" />
        <ErrorState
          error="Сервер вернул неполную конфигурацию воронки."
          onRetry={() => void pipeline.mutate()}
        />
      </div>
    );
  if (!pipeline.data || !draft)
    return <LoadingState label="Загружаем воронку сделок…" />;

  const unknownIntent = intent?.state === "unknown";
  const pendingIntentRequest =
    unknownIntent && isPipelineRequest(intent?.request, workspace.networkId)
      ? intent.request
      : undefined;
  const validUnknownIntent = Boolean(pendingIntentRequest);
  const editorBusy = busy || refreshing || Boolean(unknownIntent);
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageHeader title="Воронка сделок">
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy || refreshing}
            onClick={() => void refreshPipeline()}
          >
            <RefreshCw data-icon="inline-start" />
            {refreshing ? "Загружаем…" : "Загрузить актуальную версию"}
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link href="/settings/decline_reasons">Причины отказа</Link>
          </Button>
          <Button variant="outline" size="sm" asChild>
            <Link href="/settings">
              <ArrowLeft data-icon="inline-start" />
              Все настройки
            </Link>
          </Button>
        </div>
      </PageHeader>
      {storageError ? (
        <Alert variant="destructive">
          <AlertTitle>Безопасный повтор недоступен</AlertTitle>
          <AlertDescription>{storageError}</AlertDescription>
        </Alert>
      ) : null}
      {unknownIntent ? (
        <Alert variant="destructive">
          <AlertTitle>Итог сохранения неизвестен</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center gap-2">
            {validUnknownIntent
              ? "Проверьте результат операции перед новым изменением."
              : "Сохранённый запрос не относится к редактору воронки и не будет выполнен."}
            {validUnknownIntent ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy || !storageReady || refreshing}
                onClick={() => {
                  if (intent?.state === "unknown" && pendingIntentRequest)
                    void sendRequest(pendingIntentRequest, intent);
                }}
              >
                Повторить запрос
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
      {conflict ? (
        <Alert variant="destructive">
          <AlertTitle>Воронка уже изменена</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center gap-2">
            Обновите данные и повторите действие с актуальной версией.
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy || refreshing}
              onClick={() => void refreshPipeline()}
            >
              Загрузить актуальную версию
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      {notice ? <PipelineNotice notice={notice} /> : null}
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList aria-label="Настройки воронки">
          <TabsTrigger value="automation">Автоматизация</TabsTrigger>
          <TabsTrigger value="stages">Этапы</TabsTrigger>
          <TabsTrigger value="transitions">Переходы</TabsTrigger>
        </TabsList>
        <TabsContent
          value="automation"
          forceMount
          className="flex min-w-0 flex-col gap-4 data-[state=inactive]:hidden"
        >
          <AutomationRulesCard />
          <IncomingRulesCard stages={pipeline.data.stages} />
          <GiftSettings stages={pipeline.data.stages} />
        </TabsContent>
        <form
          className={tab === "automation" ? "hidden" : "flex flex-col gap-4"}
          onSubmit={submit}
        >
          <TabsContent value="stages" className="min-w-0">
            <StageEditor
              stages={draft.stages}
              busy={editorBusy}
              onAdd={addStage}
              onEdit={openStageEditor}
              onRemove={removeStage}
              onMove={moveStage}
            />
          </TabsContent>
          <TabsContent value="transitions" className="min-w-0">
            <TransitionEditor
              transitions={draft.transitions}
              stages={draft.stages}
              busy={editorBusy}
              onAdd={addTransition}
              onEdit={openTransitionEditor}
              onRemove={removeTransition}
            />
          </TabsContent>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Badge variant="neutral">
              Версия {pipeline.data.version.slice(0, 12)}
            </Badge>
            <Button
              type="submit"
              disabled={
                busy ||
                refreshing ||
                !dirty ||
                !storageReady ||
                Boolean(storageError) ||
                Boolean(unknownIntent)
              }
            >
              {busy ? "Сохраняем…" : "Сохранить воронку"}
            </Button>
          </div>
        </form>
      </Tabs>
      <StageSettingsSheet
        sheet={stageSheet}
        stages={draft.stages}
        busy={editorBusy}
        onOpenChange={(open) => {
          if (!open) setStageSheet(null);
        }}
        onChange={updateStageSheet}
        onSave={saveStageSheet}
      />
      <TransitionSettingsSheet
        sheet={transitionSheet}
        stages={draft.stages}
        roles={pipeline.data.roles}
        busy={editorBusy}
        onOpenChange={(open) => {
          if (!open) setTransitionSheet(null);
        }}
        onChange={updateTransitionSheet}
        onSave={saveTransitionSheet}
      />
    </div>
  );
}
