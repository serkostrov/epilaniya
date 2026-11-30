"use client";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { ApiError, executeAction, recordPath } from "@/lib/api";
import type { RecordData, RecordPage } from "@/lib/types";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import { ErrorState } from "@/components/shared/async-state";
import {
  readIntent,
  prepareIntent,
  persistIntent,
  unknownOutcome,
  type Intent,
} from "@/features/commands/intent";
import { validStoredRequest } from "@/features/commands/schema-model";
import { PayrollEditorFields } from "./payroll-editor-fields";
import {
  payrollEditorActions,
  payrollEditorTitles,
  payrollDraftFromValues,
  payrollValuesFromRecord,
  payrollEditorRequest,
  matchesPayrollIntent,
  finishPayrollIntent,
  validPayrollOutcome,
  canConfigurePayroll,
  type PayrollEditorRequest,
  type PayrollEditorAction,
} from "./payroll-editor-model";
import { usePayrollRead, usePayrollRefresh } from "./use-payroll-read";
import { PayrollRecords } from "./payroll-records";
import type { PayrollRecordDefinition } from "./payroll-catalog";

export function PayrollConfigRecords({
  tab,
}: {
  tab: PayrollRecordDefinition;
}) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const [selected, setSelected] = useState<RecordData | null | undefined>();
  const [refresh, setRefresh] = useState(0);
  const allowed = canConfigurePayroll(schema, tab.module);
  return (
    <div className="space-y-4">
      {allowed ? (
        <div className="flex justify-end">
          <Button onClick={() => setSelected(null)}>Добавить черновик</Button>
        </div>
      ) : null}
      <PayrollRecords
        key={refresh}
        tab={tab}
        onSelect={allowed ? setSelected : undefined}
      />
      {selected !== undefined && allowed ? (
        <PayrollConfigEditor
          key={JSON.stringify([
            identity.userId,
            networkId,
            branchId,
            tab.module,
            selected?.recordID,
          ])}
          module={tab.module}
          recordId={selected?.recordID}
          onClose={() => setSelected(undefined)}
          onSuccess={() => {
            setRefresh((value) => value + 1);
            setSelected(undefined);
          }}
        />
      ) : null}
    </div>
  );
}

export function PayrollConfigEditor({
  module,
  recordId,
  onClose,
  onSuccess,
}: {
  module: string;
  recordId?: string;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const workspace = useWorkspace();
  const context = JSON.stringify([
    workspace.identity.userId,
    workspace.networkId,
    workspace.branchId,
    module,
    recordId,
  ]);
  const current = usePayrollRead<RecordData>(
    context,
    recordId
      ? `/v1/records/${module}/${recordId}?networkId=${workspace.networkId}`
      : null,
  );
  const links = usePayrollRead<RecordPage>(
    context,
    module === "motivation_schemes" && recordId
      ? recordPath("payroll_scheme_rules", workspace.networkId, {
          "filter.scheme_id": recordId,
          limit: 200,
          sort: "sort_order",
          direction: "asc",
        })
      : null,
  );
  const [reload, setReload] = useState(0);
  const needLinks = module === "motivation_schemes" && Boolean(recordId);
  const loading =
    Boolean(recordId && !current.data && !current.error) ||
    (needLinks && !links.data && !links.error);
  const incompleteGraph =
    needLinks && links.data && links.data.total !== links.data.records.length;
  const privateField =
    module === "payroll_rules"
      ? "rule_json"
      : module === "payroll_criteria"
        ? "criterion_json"
        : null;
  const unreadable =
    privateField &&
    (!workspace.schema.modules
      .find((item) => item.handle === module)
      ?.fields.some((field) => field.name === privateField) ||
      (recordId &&
        current.data &&
        (!current.data[privateField] ||
          typeof current.data[privateField] !== "object" ||
          Array.isArray(current.data[privateField]) ||
          Object.keys(current.data[privateField] as Record<string, unknown>)
            .length === 0)));
  const error =
    current.error?.message ??
    links.error?.message ??
    (incompleteGraph
      ? "Не все связи схемы доступны. Редактирование заблокировано."
      : unreadable
        ? "Поля настройки недоступны вашей роли."
        : "");
  const action =
    payrollEditorActions[module as keyof typeof payrollEditorActions];
  if (!action || !canConfigurePayroll(workspace.schema, module)) return null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="max-h-[90dvh] overflow-y-auto sm:max-w-3xl"
        aria-describedby={undefined}
      >
        {loading || error ? (
          <>
            <DialogHeader>
              <DialogTitle>{payrollEditorTitles[action]}</DialogTitle>
            </DialogHeader>
            {loading ? (
              <p role="status">Загрузка…</p>
            ) : (
              <ErrorState
                title="Настройка недоступна"
                error={error}
                onRetry={() => {
                  void current.mutate();
                  void links.mutate();
                }}
              />
            )}
          </>
        ) : (
          <PayrollConfigSession
            key={reload}
            action={action}
            module={module}
            record={current.data}
            links={links.data?.records ?? []}
            onClose={onClose}
            onSuccess={onSuccess}
            onReload={async () => {
              await Promise.all([current.mutate(), links.mutate()]);
              setReload((value) => value + 1);
            }}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function PayrollConfigSession({
  action,
  module,
  record,
  links,
  onClose,
  onSuccess,
  onReload,
}: {
  action: PayrollEditorAction;
  module: string;
  record?: RecordData;
  links: RecordData[];
  onClose: () => void;
  onSuccess: () => void;
  onReload: () => Promise<void>;
}) {
  const workspace = useWorkspace();
  const refreshPayroll = usePayrollRefresh();
  const scope = {
    userId: workspace.identity.userId,
    networkId: workspace.networkId,
    code: "WF-41",
  };
  const workflow = workspace.schema.workflows.find(
    (item) => item.code === "WF-41",
  )!;
  const [starting] = useState(() => {
    let intent: Intent | null = null,
      error = "",
      blocked = false;
    try {
      if (typeof window !== "undefined")
        intent = readIntent(sessionStorage, scope, (request) =>
          validStoredRequest(workflow.inputSchema, request),
        );
      if (
        intent &&
        !matchesPayrollIntent(intent, {
          networkId: workspace.networkId,
          action,
          recordId: record?.recordID,
          branchId: workspace.branchId || String(record?.branch_id ?? ""),
        })
      ) {
        blocked = true;
        error =
          "В этой сети сохранён запрос другой настройки. Откройте исходную настройку и получите результат перед новым сохранением.";
      }
    } catch (failure) {
      blocked = true;
      error = (failure as Error).message;
    }
    return {
      intent,
      error,
      blocked,
      draft: payrollDraftFromValues(
        !blocked && intent?.state === "unknown"
          ? (intent.request.values as Record<string, unknown>)
          : payrollValuesFromRecord(record, workspace.branchId, links),
        workspace.timeZone,
      ),
    };
  });
  const [draft, setDraft] = useState(starting.draft);
  const [intent, setIntent] = useState(starting.intent);
  const [error, setError] = useState(starting.error);
  const [pending, setPending] = useState(false);
  const [conflict, setConflict] = useState(false);
  const busy = useRef(false),
    alive = useRef(true),
    form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  useEffect(() => {
    if (error)
      form.current?.querySelector<HTMLElement>('[role="alert"]')?.focus();
  }, [error]);
  const unknown = intent?.state === "unknown";
  const disabled = pending || unknown || starting.blocked;
  async function save() {
    if (busy.current || starting.blocked || conflict) return;
    busy.current = true;
    setPending(true);
    setError("");
    let operation: Intent | null = null;
    try {
      const zone = String(
        workspace.branches.find((branch) => branch.recordID === draft.branchId)
          ?.timezone ?? workspace.timeZone,
      );
      const request = unknown
        ? (intent.request as PayrollEditorRequest)
        : payrollEditorRequest(
            action,
            workspace.networkId,
            draft,
            zone,
            record,
          );
      if (!validStoredRequest(workflow.inputSchema, request))
        throw new Error("Проверьте название, филиал и ссылки настройки.");
      const existing = readIntent(sessionStorage, scope, (request) =>
        validStoredRequest(workflow.inputSchema, request),
      );
      if (
        existing &&
        !matchesPayrollIntent(existing, {
          networkId: workspace.networkId,
          action,
          recordId: record?.recordID,
          branchId: draft.branchId,
        })
      )
        throw new Error(
          "Сохранён запрос другой настройки. Завершите его в исходной форме.",
        );
      operation = prepareIntent(scope, request, existing);
      persistIntent(sessionStorage, operation);
      setIntent(operation);
      const outcome = await executeAction(
        "WF-41",
        operation.request,
        operation.key,
      );
      if (!validPayrollOutcome(outcome, request))
        throw new ApiError(
          502,
          "WORKFLOW_RESULT_INVALID",
          "Сервер не подтвердил сохранённый черновик. Повторите исходный запрос.",
        );
      const cleared = finishPayrollIntent(sessionStorage, scope, operation.key);
      if (!alive.current) return;
      setIntent(null);
      if (!cleared)
        toast.warning(
          "Черновик сохранён. В браузере остался другой запрос настройки.",
        );
      toast.success("Черновик сохранён");
      await refreshPayroll();
      if (!alive.current) return;
      onSuccess();
    } catch (failure) {
      if (operation && !unknownOutcome(failure)) {
        const rejected = { ...operation, state: "rejected" as const };
        try {
          finishPayrollIntent(sessionStorage, scope, operation.key, rejected);
        } catch {
          /* Retained unknown request remains safe to replay. */
        }
        if (alive.current) setIntent(rejected);
      }
      if (alive.current) {
        setError(
          failure instanceof Error
            ? failure.message
            : "Не удалось сохранить черновик",
        );
        setConflict(
          failure instanceof ApiError && failure.code === "REVISION_CONFLICT",
        );
      }
    } finally {
      busy.current = false;
      if (alive.current) setPending(false);
    }
  }
  return (
    <form
      ref={form}
      className="space-y-5"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <DialogHeader>
        <DialogTitle>{payrollEditorTitles[action]}</DialogTitle>
      </DialogHeader>
      {error ? (
        <div role="alert" tabIndex={-1} className="text-sm text-destructive">
          {error}
        </div>
      ) : null}
      {unknown && !starting.blocked ? (
        <Alert>
          <AlertTitle>Результат сохранения неизвестен</AlertTitle>
          <AlertDescription>
            Повтор отправит исходную настройку с прежним ключом операции.
          </AlertDescription>
        </Alert>
      ) : null}
      {record?.publication_state === "published" ? (
        <Alert>
          <AlertTitle>Будет сохранена новая версия черновика</AlertTitle>
        </Alert>
      ) : null}
      <PayrollEditorFields
        action={action}
        draft={draft}
        onChange={(value) => {
          if (!disabled) {
            setDraft(value);
            setError("");
          }
        }}
        disabled={disabled}
        fixedBranch={Boolean(workspace.branchId || record)}
      />
      {conflict ? (
        <Alert>
          <AlertTitle>Запись изменена другим сотрудником</AlertTitle>
          <AlertDescription>
            <Button
              type="button"
              variant="outline"
              onClick={() =>
                void onReload().catch((failure) =>
                  setError(
                    failure instanceof Error
                      ? failure.message
                      : "Не удалось перечитать запись",
                  ),
                )
              }
            >
              Перечитать запись и заменить форму
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          disabled={pending}
          onClick={onClose}
        >
          Закрыть
        </Button>
        <Button
          type="submit"
          disabled={pending || starting.blocked || conflict}
        >
          {pending
            ? "Сохраняем…"
            : unknown
              ? "Повторить исходный запрос"
              : "Сохранить черновик"}
        </Button>
      </DialogFooter>
    </form>
  );
}
