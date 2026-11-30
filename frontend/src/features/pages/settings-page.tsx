"use client";
import { canRunGenericCommand } from "@/features/commands/catalog";
import { useState } from "react";
import Link from "next/link";
import { ArrowRight, Search, Settings2, ShieldCheck } from "lucide-react";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { settingsGroups, actionLabels } from "@/features/records/catalog";
import { RecordList } from "@/features/records/record-list";
import {
  presentationActionVisibility,
  presentationFieldVisibility,
  presentationModuleLabel,
} from "@/features/records/presentation";
import { PageHeader } from "@/components/shared/page-header";
import { EmptyState } from "@/components/shared/async-state";
import {
  Card,
  CardHeader,
  CardTitle,
  CardContent,
  CardFooter,
} from "@/components/ui/card";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { CalendarScaleControl } from "@/features/calendar/calendar-scale";
import dynamic from "next/dynamic";
const WorkIntervalsPage = dynamic(() =>
  import("@/features/work-intervals/work-intervals-page").then(
    (module) => module.WorkIntervalsPage,
  ),
);
const CommandDialog = dynamic(
  () =>
    import("@/features/commands/command-dialog").then(
      (module) => module.CommandDialog,
    ),
  { ssr: false },
);

export function SettingsPage() {
  const { schema } = useWorkspace();
  const [query, setQuery] = useState("");
  return (
    <div className="flex flex-col gap-6">
      <PageHeader title="Настройки">
        <Button variant="outline" asChild>
          <Link href="/settings/actions">
            <Settings2 data-icon="inline-start" />
            Бизнес-действия
          </Link>
        </Button>
      </PageHeader>
      <InputGroup className="max-w-lg">
        <InputGroupAddon>
          <Search aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          aria-label="Найти настройку"
          type="search"
          placeholder="Найти настройку или справочник…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </InputGroup>
      {"журнал записи масштаб расписание".includes(
        query.trim().toLocaleLowerCase("ru"),
      ) && (
        <Card>
          <CardHeader>
            <CardTitle>Журнал записи</CardTitle>
          </CardHeader>
          <CardContent>
            <CalendarScaleControl />
          </CardContent>
        </Card>
      )}
      {schema.permissions.actions.includes("WF-29") &&
      schema.permissions.operations?.includes("manage_access") ? (
        <Card>
          <CardHeader>
            <CardTitle>Роли и доступ</CardTitle>
          </CardHeader>
          <CardContent>
            <Button
              variant="ghost"
              className="h-auto min-h-10 w-full justify-between gap-3 py-2 text-left whitespace-normal"
              asChild
            >
              <Link href="/settings/access">
                <span className="flex min-w-0 items-center gap-2 wrap-anywhere">
                  <ShieldCheck aria-hidden="true" />
                  Управление ролями и правами
                </span>
                <ArrowRight data-icon="inline-end" />
              </Link>
            </Button>
          </CardContent>
        </Card>
      ) : null}
      {schema.permissions.actions.includes("WF-24") ? (
        <Card>
          <CardHeader>
            <CardTitle>Сделки</CardTitle>
          </CardHeader>
          <CardContent>
            <Button variant="ghost" className="w-full justify-between" asChild>
              <Link href="/settings/leads">
                Этапы и переходы
                <ArrowRight aria-hidden="true" />
              </Link>
            </Button>
          </CardContent>
        </Card>
      ) : null}
      <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
        {settingsGroups.map((group) => {
          const modules = group.modules
            .map((h) => schema.modules.find((m) => m.handle === h))
            .filter(
              (m) =>
                m &&
                (!schema.permissions.readableModules ||
                  schema.permissions.readableModules.includes(m.handle)) &&
                `${group.title} ${m.label} ${presentationModuleLabel(m)}`
                  .toLocaleLowerCase("ru")
                  .includes(query.toLocaleLowerCase("ru")),
            );
          return modules.length ? (
            <Card key={group.title}>
              <CardHeader>
                <CardTitle>{group.title}</CardTitle>
              </CardHeader>
              <CardContent className="flex flex-col gap-1">
                {modules.map((module) => (
                  <Button
                    key={module!.handle}
                    variant="ghost"
                    className="h-auto min-h-10 justify-between gap-3 py-2 text-left whitespace-normal"
                    asChild
                  >
                    <Link href={`/settings/${module!.handle}`}>
                      <span className="min-w-0 wrap-anywhere">
                        {presentationModuleLabel(module!)}
                      </span>
                      <ArrowRight data-icon="inline-end" />
                    </Link>
                  </Button>
                ))}
              </CardContent>
            </Card>
          ) : null;
        })}
      </div>
    </div>
  );
}

export function SettingsModule({ handle }: { handle: string }) {
  const { schema, networkId } = useWorkspace();
  const module = schema.modules.find((m) => m.handle === handle);
  if (!module) return <EmptyState title="Настройка не найдена" />;
  if (handle === "work_intervals") return <WorkIntervalsPage />;
  const preferred = [
    "name",
    "full_name",
    "code",
    "title",
    "policy_key",
    "version",
    "publication_state",
    "branch_id",
    "base_price_minor",
    "duration_minutes",
    "enabled",
    "active",
    "status",
    "occurred_at",
  ];
  const columns = [
    ...preferred.filter((name) => module.fields.some((f) => f.name === name)),
    ...module.fields
      .filter(
        (f) =>
          !["network_id", "secret_ref", "settings_json"].includes(f.name) &&
          presentationFieldVisibility(module, f, "settings") &&
          !["J", "FS"].includes(f.logical_type),
      )
      .map((f) => f.name),
  ];
  const chosen = [...new Set(columns)].slice(0, 6);
  const versioned = module.fields.some((f) => f.name === "publication_state");
  return (
    <RecordList
      key={`${networkId}:${handle}`}
      presentation="settings"
      definition={{
        module: handle,
        title: presentationModuleLabel(module),
        description: versioned
          ? "Создайте черновик, проверьте параметры и опубликуйте новую версию"
          : "Справочник и параметры вашей сети",
        columns: chosen,
        branchField: handle === "visit_categories" ? "branch_id" : undefined,
        statusField: module.fields.find((f) =>
          ["active", "enabled", "publication_state"].includes(f.name),
        )?.name,
        actions: versioned
          ? ["WF-24", "WF-25"]
          : handle === "integration_connections"
            ? ["WF-17"]
            : undefined,
        primaryAction: ["employees", "employee_branches"].includes(handle)
          ? "WF-29"
          : undefined,
      }}
    >
      <div>
        <Button variant="link" asChild>
          <Link href="/settings">← Все настройки</Link>
        </Button>
      </div>
    </RecordList>
  );
}

const actionGroups = [
  {
    title: "Клиенты и продажи",
    codes: [
      "WF-01",
      "WF-02",
      "WF-03",
      "WF-08",
      "WF-09",
      "WF-10",
      "WF-11",
      "WF-12",
      "WF-26",
    ],
  },
  {
    title: "Расписание и задачи",
    codes: ["WF-04", "WF-05", "WF-06", "WF-07", "WF-13", "WF-14", "WF-15"],
  },
  {
    title: "Коммуникации и источники",
    codes: ["WF-16", "WF-17", "WF-18", "WF-19", "WF-20", "WF-21"],
  },
  {
    title: "Команда, учёт и настройки",
    codes: [
      "WF-22",
      "WF-23",
      "WF-24",
      "WF-25",
      "WF-27",
      "WF-28",
      "WF-29",
      "WF-30",
      "WF-31",
      "WF-32",
      "WF-33",
    ],
  },
];
export function ActionsPage() {
  const { schema } = useWorkspace();
  const technical =
    schema.actor.superuser ||
    schema.actor.roles.some((role) =>
      [
        "owner",
        "configurator",
        "epilaniya-owner",
        "epilaniya-configurator",
      ].includes(role),
    );
  const technicalActions = new Set([
    "WF-12",
    "WF-13",
    "WF-15",
    "WF-17",
    "WF-20",
    "WF-21",
    "WF-24",
    "WF-25",
    "WF-27",
    "WF-28",
  ]);
  const [code, setCode] = useState("");
  const [query, setQuery] = useState("");
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Бизнес-действия"
        description="Доступные операции с учётом вашей роли"
      >
        <Button variant="outline" asChild>
          <Link href="/settings">Все настройки</Link>
        </Button>
      </PageHeader>
      <InputGroup className="max-w-lg">
        <InputGroupAddon>
          <Search aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          aria-label="Найти действие"
          placeholder="Название действия…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </InputGroup>
      {actionGroups.map((group) => {
        const codes = group.codes.filter(
          (code) =>
            presentationActionVisibility(code) &&
            canRunGenericCommand(schema, code) &&
            (technical || !technicalActions.has(code)) &&
            actionLabels[code]
              .toLocaleLowerCase("ru")
              .includes(query.toLocaleLowerCase("ru")),
        );
        return codes.length ? (
          <section key={group.title} className="flex flex-col gap-4">
            <h2 className="text-lg font-semibold">{group.title}</h2>
            <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
              {codes.map((code) => (
                <Card key={code}>
                  <CardHeader>
                    <CardTitle>{actionLabels[code]}</CardTitle>
                  </CardHeader>
                  <CardFooter>
                    <Button variant="outline" onClick={() => setCode(code)}>
                      Открыть
                      <ArrowRight data-icon="inline-end" />
                    </Button>
                  </CardFooter>
                </Card>
              ))}
            </div>
          </section>
        ) : null;
      })}
      {code ? (
        <CommandDialog
          code={code}
          open
          onOpenChange={(open) => {
            if (!open) setCode("");
          }}
        />
      ) : null}
    </div>
  );
}
