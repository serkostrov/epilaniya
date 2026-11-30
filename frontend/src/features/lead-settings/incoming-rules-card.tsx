"use client";

import { useEffect, useRef, useState } from "react";
import useSWR from "swr";
import { executeAction, fetcher } from "@/lib/api";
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
import { Button } from "@/components/ui/button";
import {
  FormSheetContent,
  formFieldGrid,
} from "@/components/shared/form-sheet";
import { Badge } from "@/components/ui/badge";
import {
  Card,
  CardHeader,
  CardTitle,
  CardAction,
  CardContent,
} from "@/components/ui/card";
import {
  Sheet,
  SheetHeader,
  SheetTitle,
  SheetFooter,
} from "@/components/ui/sheet";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { Alert, AlertDescription } from "@/components/ui/alert";
import type { LeadStage } from "./lead-settings-page";

type Effect = {
  code: "create_task";
  title: string;
  dueInMinutes: number;
  assignment: "lead_responsible" | "unassigned";
};
type Rule = {
  recordID?: string;
  fromStateId: string;
  toStateId: string;
  active: boolean;
  effectCodes: unknown[];
};
type Snapshot = { version: string; rules: Rule[] };

function isTaskEffect(value: unknown): value is Effect {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const effect = value as Record<string, unknown>;
  const dueInMinutes = effect.dueInMinutes;
  return (
    Object.keys(effect).every((key) =>
      ["code", "title", "dueInMinutes", "assignment"].includes(key),
    ) &&
    effect.code === "create_task" &&
    typeof effect.title === "string" &&
    effect.title.trim().length > 0 &&
    effect.title.length <= 500 &&
    typeof dueInMinutes === "number" &&
    Number.isInteger(dueInMinutes) &&
    dueInMinutes >= 0 &&
    dueInMinutes <= 525600 &&
    ["lead_responsible", "unassigned"].includes(String(effect.assignment))
  );
}

function isIncomingRuleRequest(request: Record<string, unknown>) {
  if (
    !Object.keys(request).every((key) =>
      ["networkId", "mode", "expectedVersion", "rules"].includes(key),
    ) ||
    request.mode !== "lead_incoming_rules" ||
    typeof request.expectedVersion !== "string" ||
    !request.expectedVersion ||
    !Array.isArray(request.rules) ||
    request.rules.length > 100
  )
    return false;
  return request.rules.every((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value))
      return false;
    const rule = value as Record<string, unknown>;
    if (
      !Object.keys(rule).every((key) =>
        [
          "recordID",
          "fromStateId",
          "toStateId",
          "effectCodes",
          "active",
        ].includes(key),
      ) ||
      ("recordID" in rule &&
        (typeof rule.recordID !== "string" || !/^\d+$/.test(rule.recordID))) ||
      typeof rule.fromStateId !== "string" ||
      !/^\d+$/.test(rule.fromStateId) ||
      typeof rule.toStateId !== "string" ||
      !/^\d+$/.test(rule.toStateId) ||
      typeof rule.active !== "boolean" ||
      !Array.isArray(rule.effectCodes) ||
      rule.effectCodes.length > 10
    )
      return false;
    return rule.effectCodes.every(isTaskEffect);
  });
}

export function IncomingRulesCard({ stages }: { stages: LeadStage[] }) {
  const workspace = useWorkspace();
  return (
    <IncomingRulesSession
      key={`${workspace.identity.userId}:${workspace.networkId}:${workspace.branchId}`}
      stages={stages}
    />
  );
}
function IncomingRulesSession({ stages }: { stages: LeadStage[] }) {
  const workspace = useWorkspace();
  const scope = {
    userId: workspace.identity.userId,
    networkId: workspace.networkId,
    code: "WF-24:lead_incoming_rules",
  };
  const data = useSWR<Snapshot>(
    `/v1/lead-message-rules?networkId=${workspace.networkId}`,
    fetcher,
  );
  const [editor, setEditor] = useState<{
    rule: Rule;
    index: number;
    version: string;
  }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [intent, setIntent] = useState<Intent | null>(null);
  const alive = useRef(true),
    sending = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const available = stages.filter(
    (stage) => stage.recordID && stage.active && !stage.isTerminal,
  );
  const stageName = (id: string) =>
    stages.find((stage) => stage.recordID === id)?.name ?? "Недоступный этап";
  const unknown = intent?.state === "unknown";
  const foreign = unknown && intent.request.mode !== "lead_incoming_rules";
  const unsupportedEffects =
    editor?.rule.effectCodes.filter((effect) => !isTaskEffect(effect)).length ??
    0;
  const editorDisabled = busy || unknown || unsupportedEffects > 0;
  function open(rule?: Rule, index = -1) {
    if (!data.data) return;
    try {
      setIntent(readIntent(sessionStorage, scope, isIncomingRuleRequest));
      setError("");
    } catch (failure) {
      setError((failure as Error).message);
      return;
    }
    setEditor({
      rule: rule
        ? structuredClone(rule)
        : {
            fromStateId: available[0]?.recordID ?? "",
            toStateId: available[1]?.recordID ?? available[0]?.recordID ?? "",
            active: true,
            effectCodes: [],
          },
      index,
      version: data.data.version,
    });
  }
  function edit(patch: Partial<Rule>) {
    if (!busy && !unknown)
      setEditor((current) =>
        current ? { ...current, rule: { ...current.rule, ...patch } } : current,
      );
  }
  async function save() {
    if (sending.current || !editor || !data.data || foreign) return;
    if (unsupportedEffects) {
      setError(
        "Сохранение отключено: правило содержит неизвестное действие. Обратитесь к администратору.",
      );
      return;
    }
    if (!unknown && data.data.version !== editor.version) {
      setError(
        "Правила уже изменены. Закройте форму и откройте актуальное правило.",
      );
      return;
    }
    const rules = [...data.data.rules];
    if (editor.index < 0) rules.push(editor.rule);
    else rules[editor.index] = editor.rule;
    sending.current = true;
    setBusy(true);
    setError("");
    const wasUnknown = intent?.state === "unknown";
    let operation: Intent | null = null;
    try {
      const request =
        unknown && intent
          ? intent.request
          : {
              networkId: workspace.networkId,
              mode: "lead_incoming_rules",
              expectedVersion: editor.version,
              rules,
            };
      operation = prepareIntent(scope, request, intent);
      persistIntent(sessionStorage, operation);
      setIntent(operation);
      const result = await executeAction(
        "WF-24",
        operation.request,
        operation.key,
        operation.userId,
      );
      const saved = result.result?.incomingRules as Snapshot | undefined;
      if (!result.ok || !saved?.version || !Array.isArray(saved.rules))
        throw new Error("Сервер не подтвердил сохранение правил");
      if (!alive.current) return;
      if (!settleIntent(sessionStorage, operation, "clear", true)) return;
      if (!alive.current) return;
      setIntent(null);
      await data.mutate(saved, false);
      setEditor(undefined);
    } catch (failure) {
      if (!alive.current) return;
      if (operation && !retainsUnresolvedIntent(failure, wasUnknown)) {
        const rejected = { ...operation, state: "rejected" as const };
        if (!settleIntent(sessionStorage, operation, "rejected", true)) return;
        if (alive.current) setIntent(rejected);
      }
      if (alive.current) setError((failure as Error).message);
    } finally {
      sending.current = false;
      if (alive.current) setBusy(false);
    }
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>При входящем сообщении</CardTitle>
        <CardAction>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!data.data || available.length === 0}
            onClick={() => open()}
          >
            Добавить правило
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {data.error ? (
          <ErrorState
            error={data.error?.message ?? String(data.error)}
            onRetry={() => void data.mutate()}
          />
        ) : !data.data ? (
          <LoadingState />
        ) : data.data.rules.length ? (
          data.data.rules.map((rule, index) => (
            <div
              key={rule.recordID ?? index}
              className="flex items-center justify-between gap-3 rounded-lg border p-3"
            >
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span>
                  {stageName(rule.fromStateId)} → {stageName(rule.toStateId)}
                </span>
                {!rule.active ? (
                  <Badge variant="secondary">Отключено</Badge>
                ) : null}
                {rule.effectCodes.length ? (
                  <Badge variant="outline">Создать задачу</Badge>
                ) : null}
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => open(rule, index)}
              >
                Редактировать
              </Button>
            </div>
          ))
        ) : (
          <p className="text-sm text-muted-foreground">Правила не настроены</p>
        )}
        {error && !editor ? <ErrorState error={error} /> : null}
      </CardContent>
      <Sheet
        open={!!editor}
        onOpenChange={(open) => {
          if (!open && !busy) setEditor(undefined);
        }}
      >
        <FormSheetContent
          className="overflow-y-auto"
          aria-describedby={undefined}
          showCloseButton={!busy}
          onEscapeKeyDown={(event) => {
            if (busy) event.preventDefault();
          }}
          onInteractOutside={(event) => {
            if (busy) event.preventDefault();
          }}
        >
          {editor ? (
            <form
              className="flex min-h-0 flex-1 flex-col"
              onSubmit={(event) => {
                event.preventDefault();
                void save();
              }}
            >
              <SheetHeader>
                <SheetTitle>
                  {editor.index < 0
                    ? "Новое правило входящего сообщения"
                    : "Правило входящего сообщения"}
                </SheetTitle>
              </SheetHeader>
              <div className="flex flex-col gap-4 px-4">
                {error ? <ErrorState error={error} /> : null}
                {unknown ? (
                  <Alert>
                    <AlertDescription>
                      {foreign
                        ? "Есть незавершённое сохранение этапов. Сначала повторите его в настройках воронки."
                        : "Результат сохранения неизвестен. Повтор отправит прежнее правило с тем же ключом."}
                    </AlertDescription>
                  </Alert>
                ) : null}
                <FieldGroup className={formFieldGrid}>
                  <Field>
                    <FieldLabel htmlFor="incoming-from">
                      Текущий этап сделки
                    </FieldLabel>
                    <NativeSelect
                      id="incoming-from"
                      disabled={editorDisabled}
                      value={editor.rule.fromStateId}
                      onChange={(event) =>
                        edit({ fromStateId: event.target.value })
                      }
                    >
                      {available.map((stage) => (
                        <NativeSelectOption
                          key={stage.recordID}
                          value={stage.recordID}
                        >
                          {stage.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </Field>
                  <Field>
                    <FieldLabel htmlFor="incoming-to">
                      Перевести на этап
                    </FieldLabel>
                    <NativeSelect
                      id="incoming-to"
                      disabled={editorDisabled}
                      value={editor.rule.toStateId}
                      onChange={(event) =>
                        edit({ toStateId: event.target.value })
                      }
                    >
                      {available.map((stage) => (
                        <NativeSelectOption
                          key={stage.recordID}
                          value={stage.recordID}
                        >
                          {stage.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </Field>
                  <Field orientation="horizontal">
                    <Checkbox
                      id="incoming-task"
                      disabled={editorDisabled}
                      checked={editor.rule.effectCodes.length > 0}
                      onCheckedChange={(checked) =>
                        edit({
                          effectCodes: checked
                            ? [
                                {
                                  code: "create_task",
                                  title: "Ответить клиенту",
                                  dueInMinutes: 30,
                                  assignment: "lead_responsible",
                                },
                              ]
                            : [],
                        })
                      }
                    />
                    <FieldLabel htmlFor="incoming-task">
                      Создать задачу
                    </FieldLabel>
                  </Field>
                  {unsupportedEffects ? (
                    <ErrorState
                      title="Действие не поддерживается"
                      error="В этом правиле есть старое или неизвестное действие. Его нельзя преобразовать в новое действие через эту форму."
                    />
                  ) : null}
                  {editor.rule.effectCodes.map((effect, index) => {
                    if (!isTaskEffect(effect)) return null;
                    const patchEffect = (patch: Partial<Effect>) =>
                      edit({
                        effectCodes: editor.rule.effectCodes.map((item, i) =>
                          i === index
                            ? { ...(item as Effect), ...patch }
                            : item,
                        ),
                      });
                    return (
                      <FieldGroup
                        key={index}
                        className="lg:col-span-2 lg:grid lg:grid-cols-2"
                      >
                        <Field>
                          <FieldLabel htmlFor={`incoming-title-${index}`}>
                            Название задачи
                          </FieldLabel>
                          <Input
                            id={`incoming-title-${index}`}
                            required
                            maxLength={500}
                            disabled={editorDisabled}
                            value={effect.title}
                            onChange={(event) =>
                              patchEffect({ title: event.target.value })
                            }
                          />
                        </Field>
                        <Field>
                          <FieldLabel htmlFor={`incoming-due-${index}`}>
                            Выполнить через, минут
                          </FieldLabel>
                          <Input
                            id={`incoming-due-${index}`}
                            type="number"
                            min={0}
                            max={525600}
                            required
                            disabled={editorDisabled}
                            step={1}
                            value={effect.dueInMinutes}
                            onChange={(event) => {
                              const value = Number(event.target.value);
                              if (
                                !Number.isInteger(value) ||
                                value < 0 ||
                                value > 525600
                              ) {
                                setError(
                                  "Срок задачи: укажите целое число от 0 до 525600 минут.",
                                );
                                return;
                              }
                              setError("");
                              patchEffect({ dueInMinutes: value });
                            }}
                          />
                        </Field>
                        <Field>
                          <FieldLabel htmlFor={`incoming-owner-${index}`}>
                            Ответственный
                          </FieldLabel>
                          <NativeSelect
                            id={`incoming-owner-${index}`}
                            disabled={editorDisabled}
                            value={effect.assignment}
                            onChange={(event) =>
                              patchEffect({
                                assignment: event.target
                                  .value as Effect["assignment"],
                              })
                            }
                          >
                            <NativeSelectOption value="lead_responsible">
                              Ответственный сделки
                            </NativeSelectOption>
                            <NativeSelectOption value="unassigned">
                              Без назначения
                            </NativeSelectOption>
                          </NativeSelect>
                        </Field>
                      </FieldGroup>
                    );
                  })}
                  <Field orientation="horizontal">
                    <Checkbox
                      id="incoming-active"
                      disabled={editorDisabled}
                      checked={editor.rule.active}
                      onCheckedChange={(checked) =>
                        edit({ active: checked === true })
                      }
                    />
                    <FieldLabel htmlFor="incoming-active">
                      Правило включено
                    </FieldLabel>
                  </Field>
                </FieldGroup>
              </div>
              <SheetFooter>
                <Button
                  type="button"
                  variant="outline"
                  disabled={busy}
                  onClick={() => setEditor(undefined)}
                >
                  Отмена
                </Button>
                <Button
                  type="submit"
                  disabled={busy || foreign || unsupportedEffects > 0}
                >
                  {busy
                    ? "Сохраняем…"
                    : unknown
                      ? "Повторить сохранённый запрос"
                      : "Сохранить правило"}
                </Button>
              </SheetFooter>
            </form>
          ) : null}
        </FormSheetContent>
      </Sheet>
    </Card>
  );
}
