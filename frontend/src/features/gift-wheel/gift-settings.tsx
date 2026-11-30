"use client";
import { useEffect, useState } from "react";
import useSWR from "swr";
import { fetcher } from "@/lib/api";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { ReferencePicker } from "@/features/records/reference-picker";
import type { LeadStage } from "@/features/lead-settings/lead-settings-page";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { useGiftCommand } from "./use-gift-command";

type Settings = {
  enabled: boolean;
  title: string;
  text: string;
  buttonText: string;
  prizes: { id: string; label: string; weight: number }[];
  validityDays: number;
  maxAttempts: number;
  attemptPeriod: "lifetime" | "rolling_days";
  attemptWindowDays: number;
  redisplayHours: number;
  delaySeconds: number;
  pages: string[];
  sourceId: string;
  initialStageId: string;
  responsibleEmployeeId: string | null;
  branchId: string | null;
  afterWinText: string;
  policyUrl: string;
  consents: { id: string; text: string; url?: string; required: boolean }[];
  legalReady: boolean;
  accentColor: string;
};
type Snapshot = { version: string; settings: Settings };
const validRequest = (r: Record<string, unknown>) =>
  r.mode === "gift_wheel_settings" &&
  typeof r.expectedVersion === "string" &&
  !!r.settings &&
  typeof r.settings === "object";
export function GiftSettings({ stages }: { stages: LeadStage[] }) {
  const w = useWorkspace();
  return (
    <GiftSettingsSession
      key={`${w.identity.userId}:${w.networkId}:${w.branchId}`}
      stages={stages}
    />
  );
}
function GiftSettingsSession({ stages }: { stages: LeadStage[] }) {
  const w = useWorkspace();
  const data = useSWR<Snapshot>(
    `/v1/gift-wheel/settings?${new URLSearchParams({ networkId: w.networkId })}`,
    fetcher,
  );
  const [draft, setDraft] = useState<Settings>();
  const [version, setVersion] = useState("");
  const command = useGiftCommand(
    "WF-24",
    "gift_wheel_settings",
    validRequest,
    async () => {
      const latest = await data.mutate();
      if (latest) {
        setDraft(structuredClone(latest.settings));
        setVersion(latest.version);
      }
    },
  );
  useEffect(() => {
    if (data.data && !version) {
      setDraft(structuredClone(data.data.settings));
      setVersion(data.data.version);
    }
  }, [data.data, version]);
  if (data.error)
    return (
      <Alert variant="destructive">
        <AlertDescription>
          Не удалось загрузить настройки колеса.{" "}
          <Button
            variant="outline"
            size="sm"
            onClick={() => void data.mutate()}
          >
            Повторить
          </Button>
        </AlertDescription>
      </Alert>
    );
  if (!draft)
    return (
      <Card>
        <CardContent>Загружаем настройки колеса…</CardContent>
      </Card>
    );
  const unknown = command.intent?.state === "unknown";
  const disabled = command.busy || !!unknown || !command.ready;
  function edit(p: Partial<Settings>) {
    setDraft((current) => (current ? { ...current, ...p } : current));
  }
  const textField = (
    key:
      | "title"
      | "text"
      | "buttonText"
      | "afterWinText"
      | "policyUrl"
      | "accentColor",
    label: string,
    multiline = false,
  ) => (
    <Field>
      <FieldLabel htmlFor={`gift-${key}`}>{label}</FieldLabel>
      {multiline ? (
        <Textarea
          id={`gift-${key}`}
          value={draft[key]}
          disabled={disabled}
          onChange={(e) => edit({ [key]: e.target.value })}
        />
      ) : (
        <Input
          id={`gift-${key}`}
          value={draft[key]}
          disabled={disabled}
          onChange={(e) => edit({ [key]: e.target.value })}
        />
      )}
    </Field>
  );
  const numberField = (
    key:
      | "validityDays"
      | "maxAttempts"
      | "attemptWindowDays"
      | "redisplayHours"
      | "delaySeconds",
    label: string,
  ) => (
    <Field>
      <FieldLabel htmlFor={`gift-${key}`}>{label}</FieldLabel>
      <Input
        id={`gift-${key}`}
        type="number"
        min={0}
        step={1}
        value={draft[key]}
        disabled={disabled}
        onChange={(e) => edit({ [key]: Number(e.target.value) })}
      />
    </Field>
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle>Колесо подарков</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {command.error && (
          <Alert variant="destructive">
            <AlertDescription>{command.error}</AlertDescription>
          </Alert>
        )}
        {unknown && (
          <Alert variant="destructive">
            <AlertDescription>
              Результат сохранения неизвестен. Повторите тот же запрос.{" "}
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={command.busy}
                onClick={() => void command.retry()}
              >
                Повторить запрос
              </Button>
            </AlertDescription>
          </Alert>
        )}
        <label className="flex items-center gap-2">
          <Checkbox
            checked={draft.enabled}
            disabled={disabled}
            onCheckedChange={(v) => edit({ enabled: v === true })}
          />{" "}
          Включить колесо
        </label>
        <div className="grid gap-4 md:grid-cols-2">
          {textField("title", "Заголовок")}
          {textField("buttonText", "Текст кнопки")}
          {textField("text", "Текст виджета", true)}
          {textField("afterWinText", "Текст после выигрыша", true)}
          {textField("policyUrl", "Ссылка на политику")}
          {textField("accentColor", "Цвет акцента (#hex)")}
          {numberField("validityDays", "Срок подарка, дней")}
          {numberField("maxAttempts", "Количество попыток")}
          {numberField("attemptWindowDays", "Период попыток, дней")}
          {numberField("redisplayHours", "Повторный показ, часов")}
          {numberField("delaySeconds", "Задержка показа, секунд")}
          <Field>
            <FieldLabel htmlFor="gift-period">Период попыток</FieldLabel>
            <NativeSelect
              id="gift-period"
              value={draft.attemptPeriod}
              disabled={disabled}
              onChange={(e) =>
                edit({
                  attemptPeriod: e.target.value as Settings["attemptPeriod"],
                })
              }
            >
              <NativeSelectOption value="lifetime">
                За всё время
              </NativeSelectOption>
              <NativeSelectOption value="rolling_days">
                За период
              </NativeSelectOption>
            </NativeSelect>
          </Field>
          <Field>
            <FieldLabel htmlFor="gift-pages">
              Страницы показа, по одной на строке
            </FieldLabel>
            <Textarea
              id="gift-pages"
              value={draft.pages.join("\n")}
              disabled={disabled}
              onChange={(e) => edit({ pages: e.target.value.split("\n") })}
            />
          </Field>
          <Field>
            <FieldLabel>Источник</FieldLabel>
            <ReferencePicker
              module="channels"
              label="Источник"
              value={draft.sourceId || ""}
              disabled={disabled}
              allowCreate={false}
              onChange={(v) => edit({ sourceId: v })}
            />
          </Field>
          <Field>
            <FieldLabel htmlFor="gift-stage">Начальный этап</FieldLabel>
            <NativeSelect
              id="gift-stage"
              value={draft.initialStageId || ""}
              disabled={disabled}
              onChange={(e) => edit({ initialStageId: e.target.value })}
            >
              <NativeSelectOption value="">Выберите этап</NativeSelectOption>
              {stages
                .filter((s) => s.recordID && s.active)
                .map((s) => (
                  <NativeSelectOption key={s.recordID} value={s.recordID!}>
                    {s.name}
                  </NativeSelectOption>
                ))}
            </NativeSelect>
          </Field>
          <Field>
            <FieldLabel>Ответственный</FieldLabel>
            <ReferencePicker
              module="employees"
              label="Ответственный"
              value={draft.responsibleEmployeeId || ""}
              disabled={disabled}
              allowCreate={false}
              onChange={(v) => edit({ responsibleEmployeeId: v || null })}
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled || !draft.responsibleEmployeeId}
              onClick={() => edit({ responsibleEmployeeId: null })}
            >
              Не назначать
            </Button>
          </Field>
          <Field>
            <FieldLabel>Филиал</FieldLabel>
            <ReferencePicker
              module="branches"
              label="Филиал"
              value={draft.branchId || ""}
              disabled={disabled}
              allowCreate={false}
              onChange={(v) => edit({ branchId: v || null })}
            />
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={disabled || !draft.branchId}
              onClick={() => edit({ branchId: null })}
            >
              Не назначать
            </Button>
          </Field>
        </div>
        <div className="flex flex-col gap-2">
          <div className="font-medium">Подарки и веса</div>
          {draft.prizes.map((p, i) => (
            <div className="flex flex-wrap gap-2" key={i}>
              <Input
                aria-label={`ID подарка ${i + 1}`}
                className="w-36"
                placeholder="ID"
                value={p.id}
                disabled={disabled}
                onChange={(e) =>
                  edit({
                    prizes: draft.prizes.map((x, j) =>
                      i === j ? { ...x, id: e.target.value } : x,
                    ),
                  })
                }
              />
              <Input
                aria-label={`Название подарка ${i + 1}`}
                className="min-w-40 flex-1"
                placeholder="Название"
                value={p.label}
                disabled={disabled}
                onChange={(e) =>
                  edit({
                    prizes: draft.prizes.map((x, j) =>
                      i === j ? { ...x, label: e.target.value } : x,
                    ),
                  })
                }
              />
              <Input
                aria-label={`Вес подарка ${i + 1}`}
                type="number"
                min={0}
                step={1}
                className="w-24"
                value={p.weight}
                disabled={disabled}
                onChange={(e) =>
                  edit({
                    prizes: draft.prizes.map((x, j) =>
                      i === j ? { ...x, weight: Number(e.target.value) } : x,
                    ),
                  })
                }
              />
              <Button
                type="button"
                variant="outline"
                disabled={disabled}
                onClick={() =>
                  edit({ prizes: draft.prizes.filter((_, j) => j !== i) })
                }
              >
                Удалить
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            className="self-start"
            disabled={disabled}
            onClick={() =>
              edit({
                prizes: [
                  ...draft.prizes,
                  { id: crypto.randomUUID(), label: "", weight: 1 },
                ],
              })
            }
          >
            Добавить подарок
          </Button>
        </div>
        <div className="flex flex-col gap-2">
          <div className="font-medium">Согласия</div>
          {draft.consents.map((c, i) => (
            <div className="flex flex-col gap-2 rounded border p-3" key={i}>
              <Input
                aria-label={`ID согласия ${i + 1}`}
                placeholder="ID"
                value={c.id}
                disabled={disabled}
                onChange={(e) =>
                  edit({
                    consents: draft.consents.map((x, j) =>
                      i === j ? { ...x, id: e.target.value } : x,
                    ),
                  })
                }
              />
              <Textarea
                aria-label={`Текст согласия ${i + 1}`}
                placeholder="Текст согласия"
                value={c.text}
                disabled={disabled}
                onChange={(e) =>
                  edit({
                    consents: draft.consents.map((x, j) =>
                      i === j ? { ...x, text: e.target.value } : x,
                    ),
                  })
                }
              />
              <Input
                aria-label={`Ссылка согласия ${i + 1}`}
                placeholder="Ссылка (необязательно)"
                value={c.url || ""}
                disabled={disabled}
                onChange={(e) =>
                  edit({
                    consents: draft.consents.map((x, j) =>
                      i === j ? { ...x, url: e.target.value || undefined } : x,
                    ),
                  })
                }
              />
              <label className="flex items-center gap-2">
                <Checkbox
                  checked={c.required}
                  disabled={disabled}
                  onCheckedChange={(v) =>
                    edit({
                      consents: draft.consents.map((x, j) =>
                        i === j ? { ...x, required: v === true } : x,
                      ),
                    })
                  }
                />{" "}
                Обязательное
              </label>
              <Button
                type="button"
                variant="outline"
                className="self-start"
                disabled={disabled}
                onClick={() =>
                  edit({ consents: draft.consents.filter((_, j) => j !== i) })
                }
              >
                Удалить
              </Button>
            </div>
          ))}
          <Button
            type="button"
            variant="outline"
            className="self-start"
            disabled={disabled}
            onClick={() =>
              edit({
                consents: [
                  ...draft.consents,
                  { id: crypto.randomUUID(), text: "", required: true },
                ],
              })
            }
          >
            Добавить согласие
          </Button>
        </div>
        <label className="flex items-center gap-2">
          <Checkbox
            checked={draft.legalReady}
            disabled={disabled}
            onCheckedChange={(v) => edit({ legalReady: v === true })}
          />{" "}
          Тексты и условия согласованы
        </label>
        <div className="flex flex-wrap justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={disabled}
            onClick={() =>
              void data.mutate().then((latest) => {
                if (latest) {
                  setDraft(structuredClone(latest.settings));
                  setVersion(latest.version);
                }
              })
            }
          >
            Загрузить актуальную версию
          </Button>
          <Button
            type="button"
            disabled={disabled}
            onClick={() =>
              void command.send({
                networkId: w.networkId,
                mode: "gift_wheel_settings",
                expectedVersion: version,
                settings: draft,
              })
            }
          >
            Сохранить настройки
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
