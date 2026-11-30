"use client";
import { useId, type ComponentProps, type ComponentType } from "react";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { NativeSelect } from "@/components/ui/native-select";
import { Checkbox } from "@/components/ui/checkbox";
import { Button } from "@/components/ui/button";
import { Field, FieldLabel } from "@/components/ui/field";
import { ReferencePicker } from "@/features/records/reference-picker";
import {
  deductionLabels,
  type PayrollEditorDraft,
  type PayrollEditorAction,
  type RewardDraft,
  type ExceptionDraft,
} from "./payroll-editor-model";

export function PayrollEditorFields({
  action,
  draft,
  onChange,
  disabled,
  fixedBranch,
  Reference = ReferencePicker,
}: {
  action: PayrollEditorAction;
  draft: PayrollEditorDraft;
  onChange: (value: PayrollEditorDraft) => void;
  disabled?: boolean;
  fixedBranch?: boolean;
  Reference?: ComponentType<ComponentProps<typeof ReferencePicker>>;
}) {
  const prefix = useId();
  const edit = (key: keyof PayrollEditorDraft, value: string) =>
    onChange({ ...draft, [key]: value });
  const text = (
    name: string,
    label: string,
    value: string,
    change: (value: string) => void,
    decimal = false,
  ) => (
    <Field key={name}>
      <FieldLabel htmlFor={`${prefix}-${name}`}>{label}</FieldLabel>
      <Input
        id={`${prefix}-${name}`}
        value={value}
        onChange={(event) => change(event.target.value)}
        inputMode={decimal ? "decimal" : undefined}
        disabled={disabled}
      />
    </Field>
  );
  const select = (
    name: string,
    label: string,
    value: string,
    options: string[][],
    change: (value: string) => void,
  ) => (
    <Field key={name}>
      <FieldLabel htmlFor={`${prefix}-${name}`}>{label}</FieldLabel>
      <NativeSelect
        id={`${prefix}-${name}`}
        value={value}
        onChange={(event) => change(event.target.value)}
        disabled={disabled}
        className="w-full"
      >
        {options.map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </NativeSelect>
    </Field>
  );
  const rule = draft.rule;
  const editRule = (patch: Partial<typeof rule>) =>
    onChange({ ...draft, rule: { ...rule, ...patch } });
  const rewardFields = (
    name: string,
    label: string,
    value: RewardDraft,
    change: (value: RewardDraft) => void,
  ) => (
    <div className="grid gap-3 sm:grid-cols-2">
      {select(
        `${name}-type`,
        label,
        value.type,
        [
          ["percentage", "Процент"],
          ["fixed", "Фиксированная сумма"],
        ],
        (type) => change({ ...value, type: type as RewardDraft["type"] }),
      )}
      {text(
        `${name}-value`,
        value.type === "percentage" ? "Ставка, %" : "Сумма, ₽",
        value.value,
        (input) => change({ ...value, value: input }),
        true,
      )}
    </div>
  );
  const exceptionFields = (
    kind: "serviceExceptions" | "goodsExceptions",
    title: string,
  ) => {
    const rows = rule[kind];
    const update = (index: number, patch: Partial<ExceptionDraft>) =>
      editRule({
        [kind]: rows.map((row, position) =>
          position === index ? { ...row, ...patch } : row,
        ),
      });
    return (
      <fieldset className="space-y-3 rounded-lg border p-3">
        <legend className="px-1 font-medium">{title}</legend>
        {rows.map((row, index) => (
          <div className="space-y-3 border-b pb-3 last:border-b-0" key={index}>
            <div className="grid gap-3 sm:grid-cols-2">
              {text(
                `${kind}-${index}-category`,
                "ID категории YCLIENTS",
                row.categoryId,
                (categoryId) => update(index, { categoryId }),
              )}
              {text(
                `${kind}-${index}-item`,
                "ID позиции YCLIENTS",
                row.itemId,
                (itemId) => update(index, { itemId }),
              )}
            </div>
            {rewardFields(
              `${kind}-${index}`,
              "Вознаграждение",
              row.reward,
              (reward) => update(index, { reward }),
            )}
            <Button
              type="button"
              variant="outline"
              disabled={disabled}
              onClick={() =>
                editRule({
                  [kind]: rows.filter((_, position) => position !== index),
                })
              }
            >
              Удалить исключение {index + 1}
            </Button>
          </div>
        ))}
        <Button
          type="button"
          variant="outline"
          disabled={disabled}
          onClick={() =>
            editRule({
              [kind]: [
                ...rows,
                {
                  categoryId: "",
                  itemId: "",
                  reward: { type: "percentage", value: "0.00", original: {} },
                  original: {},
                },
              ],
            })
          }
        >
          Добавить исключение
        </Button>
      </fieldset>
    );
  };
  const reference = (name: "standardRuleId", label: string, module: string) => (
    <Field>
      <FieldLabel htmlFor={`${prefix}-${name}`}>{label}</FieldLabel>
      <Reference
        id={`${prefix}-${name}`}
        module={module}
        label={label}
        value={draft[name]}
        onChange={(value) => edit(name, value)}
        disabled={disabled}
        filters={{ "filter.branch_id": draft.branchId }}
      />
    </Field>
  );
  return (
    <div className="space-y-5">
      <div className="grid gap-3 sm:grid-cols-2">
        {action !== "adjustment_save"
          ? text("name", "Название", draft.name, (value) => edit("name", value))
          : null}
        <Field>
          <FieldLabel htmlFor={`${prefix}-branch`}>Филиал</FieldLabel>
          <Reference
            id={`${prefix}-branch`}
            module="branches"
            label="Филиал"
            value={draft.branchId}
            onChange={(branchId) =>
              onChange({
                ...draft,
                branchId,
                ...(action === "adjustment_save" ? { employeeId: "" } : {}),
                standardRuleId: "",
                conditionalLinks: [],
              })
            }
            disabled={disabled || fixedBranch}
          />
        </Field>
      </div>
      {action === "adjustment_save" ? (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor={`${prefix}-employee`}>Сотрудник</FieldLabel>
              <Reference
                id={`${prefix}-employee`}
                module="employees"
                label="Сотрудник"
                value={draft.employeeId}
                onChange={(value) => edit("employeeId", value)}
                disabled={disabled}
                allowCreate={false}
              />
            </Field>
            {select(
              "kind",
              "Вид",
              draft.kind,
              [
                ["bonus", "Премия"],
                ["penalty", "Штраф"],
              ],
              (value) => edit("kind", value),
            )}
            {text(
              "amount",
              "Сумма, ₽",
              draft.amount,
              (value) => edit("amount", value),
              true,
            )}
            <Field>
              <FieldLabel htmlFor={`${prefix}-occurredAt`}>
                Дата и время
              </FieldLabel>
              <Input
                id={`${prefix}-occurredAt`}
                type="datetime-local"
                value={draft.occurredAt}
                onChange={(event) => edit("occurredAt", event.target.value)}
                disabled={disabled}
              />
            </Field>
          </div>
          <Field>
            <FieldLabel htmlFor={`${prefix}-reason`}>Причина</FieldLabel>
            <Textarea
              id={`${prefix}-reason`}
              value={draft.reason}
              onChange={(event) => edit("reason", event.target.value)}
              disabled={disabled}
            />
          </Field>
        </>
      ) : null}
      {action === "rule_draft_save" ? (
        <>
          <fieldset className="grid gap-3 rounded-lg border p-3 sm:grid-cols-2">
            <legend className="px-1 font-medium">Фиксированная часть</legend>
            {text(
              "fixed",
              "Сумма, ₽",
              rule.fixed,
              (fixed) => editRule({ fixed }),
              true,
            )}
            {select(
              "unit",
              "За период",
              rule.unit,
              [
                ["hour", "Час"],
                ["day", "День"],
                ...(rule.unit === "month" ? [["month", "Месяц"]] : []),
              ],
              (unit) => editRule({ unit }),
            )}
          </fieldset>
          <fieldset className="space-y-3 rounded-lg border p-3">
            <legend className="px-1 font-medium">Услуги</legend>
            {rewardFields(
              "services",
              "Вознаграждение",
              rule.services,
              (services) => editRule({ services }),
            )}
          </fieldset>
          {exceptionFields("serviceExceptions", "Исключения по услугам")}
          <fieldset className="space-y-3 rounded-lg border p-3">
            <legend className="px-1 font-medium">Товары</legend>
            {rewardFields("goods", "Вознаграждение", rule.goods, (goods) =>
              editRule({ goods }),
            )}
          </fieldset>
          {exceptionFields("goodsExceptions", "Исключения по товарам")}
          <fieldset className="grid gap-3 rounded-lg border p-3 sm:grid-cols-2">
            <legend className="px-1 font-medium">Вычеты из базы</legend>
            {Object.entries(deductionLabels).map(([key, label]) => (
              <Field key={key} orientation="horizontal">
                <Checkbox
                  id={`${prefix}-deduction-${key}`}
                  checked={rule.deductions[key as keyof typeof deductionLabels]}
                  disabled={disabled}
                  onCheckedChange={(value) =>
                    editRule({
                      deductions: { ...rule.deductions, [key]: value === true },
                    })
                  }
                />
                <FieldLabel htmlFor={`${prefix}-deduction-${key}`}>
                  {label}
                </FieldLabel>
              </Field>
            ))}
          </fieldset>
        </>
      ) : null}
      {action === "criterion_draft_save" ? (
        <div className="grid gap-3 sm:grid-cols-3">
          {select(
            "metric",
            "Показатель",
            draft.metric,
            [
              ["services_revenue", "Выручка услуг"],
              ["goods_revenue", "Выручка товаров"],
              ["hours", "Часы"],
            ],
            (value) => edit("metric", value),
          )}
          {select(
            "op",
            "Условие",
            draft.op,
            [
              ["eq", "Равно"],
              ["gte", "Не меньше"],
              ["lte", "Не больше"],
            ],
            (value) => edit("op", value),
          )}
          {text(
            "threshold",
            draft.metric === "hours" ? "Порог, часы" : "Порог, ₽",
            draft.threshold,
            (value) => edit("threshold", value),
            true,
          )}
        </div>
      ) : null}
      {action === "scheme_draft_save" ? (
        <>
          {reference("standardRuleId", "Стандартное правило", "payroll_rules")}
          <fieldset className="space-y-3 rounded-lg border p-3">
            <legend className="px-1 font-medium">Условные правила</legend>
            {draft.conditionalLinks.map((link, index) => (
              <div
                key={index}
                className="grid gap-3 rounded-lg border p-3 sm:grid-cols-2"
              >
                {(["ruleId", "criterionId"] as const).map((key) => (
                  <Field key={key}>
                    <FieldLabel htmlFor={`${prefix}-link-${index}-${key}`}>
                      {key === "ruleId" ? "Правило" : "Критерий"}
                    </FieldLabel>
                    <Reference
                      id={`${prefix}-link-${index}-${key}`}
                      module={
                        key === "ruleId" ? "payroll_rules" : "payroll_criteria"
                      }
                      label={key === "ruleId" ? "Правило" : "Критерий"}
                      value={link[key]}
                      disabled={disabled}
                      filters={{ "filter.branch_id": draft.branchId }}
                      onChange={(value) =>
                        onChange({
                          ...draft,
                          conditionalLinks: draft.conditionalLinks.map(
                            (entry, position) =>
                              position === index
                                ? { ...entry, [key]: value }
                                : entry,
                          ),
                        })
                      }
                    />
                  </Field>
                ))}
                <Button
                  type="button"
                  variant="outline"
                  disabled={disabled}
                  onClick={() =>
                    onChange({
                      ...draft,
                      conditionalLinks: draft.conditionalLinks.filter(
                        (_, position) => position !== index,
                      ),
                    })
                  }
                >
                  Удалить условие {index + 1}
                </Button>
              </div>
            ))}
            <Button
              type="button"
              variant="outline"
              disabled={disabled}
              onClick={() =>
                onChange({
                  ...draft,
                  conditionalLinks: [
                    ...draft.conditionalLinks,
                    { ruleId: "", criterionId: "" },
                  ],
                })
              }
            >
              Добавить условие
            </Button>
          </fieldset>
        </>
      ) : null}
    </div>
  );
}
