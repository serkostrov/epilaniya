"use client";

import {
  useEffect,
  useId,
  useImperativeHandle,
  useRef,
  useState,
  type Ref,
} from "react";
import { api, executeAction } from "@/lib/api";
import { recordLabel } from "@/lib/format";
import type { RecordData } from "@/lib/types";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { canonical, readIntent, type Intent } from "@/features/commands/intent";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import {
  Empty,
  EmptyContent,
  EmptyHeader,
  EmptyTitle,
} from "@/components/ui/empty";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  assignedEmployeeServiceIds,
  employeeServicesAccess,
  employeeServicesContextKey,
  employeeServicesDelta,
  employeeServicesPath,
  initialEmployeeServiceBranch,
  validateEmployeeServicesSnapshot,
  type EmployeeServicesContext,
  type EmployeeServicesSnapshot,
} from "./employee-services-model";
import {
  dismissEmployeeServicesRejection,
  readEmployeeServicesIntent,
  saveEmployeeServices,
} from "./employee-services-session";
import {
  EmployeeServicesView,
  type EmployeeServicesNotice,
  type EmployeeServicesPhase,
} from "./employee-services-view";

type EditorState = {
  dirty: boolean;
  unresolved: boolean;
  pending: boolean;
  canSave: boolean;
};
const emptyEditorState: EditorState = {
  dirty: false,
  unresolved: false,
  pending: false,
  canSave: false,
};
type EditorHandle = {
  save: () => Promise<boolean>;
  discard: () => boolean;
};

export function EmployeeServicesTab({
  employeeId,
  branches,
  onAssignBranch,
  onSaved,
}: {
  employeeId: string;
  branches: RecordData[];
  onAssignBranch: () => void;
  onSaved?: () => void;
}) {
  const { identity, networkId, schema } = useWorkspace();
  const access = employeeServicesAccess(schema);
  const scope = canonical([
    identity.userId,
    networkId,
    employeeId,
    schema.actor,
    schema.permissions,
    branches.map((branch) => [
      branch.recordID,
      branch.revision,
      branch.timezone,
    ]),
  ]);
  const currentScope = useRef(scope);
  currentScope.current = scope;
  if (!access.canRead)
    return (
      <ErrorState
        title="Услуги недоступны"
        error="У вашей роли нет доступа к назначениям и каталогу услуг."
      />
    );
  if (branches.length === 0)
    return (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>Нет действующих филиалов</EmptyTitle>
        </EmptyHeader>
        <EmptyContent>
          <Button type="button" onClick={onAssignBranch}>
            Назначить филиал
          </Button>
        </EmptyContent>
      </Empty>
    );
  return (
    <EmployeeServicesContent
      key={scope}
      context={{ userId: identity.userId, networkId, employeeId }}
      branches={branches}
      canManage={access.canManage}
      isScopeCurrent={() => currentScope.current === scope}
      onSaved={onSaved}
    />
  );
}

function EmployeeServicesContent({
  context,
  branches,
  canManage,
  isScopeCurrent,
  onSaved,
}: {
  context: Omit<EmployeeServicesContext, "branchId">;
  branches: RecordData[];
  canManage: boolean;
  isScopeCurrent: () => boolean;
  onSaved?: () => void;
}) {
  const branchFieldId = useId();
  const [branchId, setBranchId] = useState(() =>
    initialEmployeeServiceBranch(branches, null, context),
  );
  const [switchTo, setSwitchTo] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [editorState, setEditorState] = useState<EditorState>(emptyEditorState);
  const editor = useRef<EditorHandle>(null);
  const currentBranch = useRef(branchId);
  currentBranch.current = branchId;
  useEffect(() => {
    try {
      const stored = readIntent(sessionStorage, { ...context, code: "WF-29" });
      const restored = initialEmployeeServiceBranch(branches, stored, context);
      if (restored) setBranchId(restored);
    } catch {
      // The editor reports unreadable or foreign stored actions after branch selection.
    }
  }, []);

  const changeBranch = (next: string) => {
    if (next === branchId || editorState.pending || switching) return;
    if (editorState.dirty || editorState.unresolved) setSwitchTo(next);
    else {
      setEditorState(emptyEditorState);
      setBranchId(next);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <FieldGroup>
        <Field className="max-w-sm">
          <FieldLabel htmlFor={branchFieldId}>Филиал</FieldLabel>
          <NativeSelect
            id={branchFieldId}
            name="employee-service-branch"
            value={branchId}
            disabled={editorState.pending || switching}
            onChange={(event) => changeBranch(event.target.value)}
            className="w-full"
          >
            {branches.length > 1 ? (
              <NativeSelectOption value="">Выберите филиал</NativeSelectOption>
            ) : null}
            {branches.map((branch) => (
              <NativeSelectOption key={branch.recordID} value={branch.recordID}>
                {recordLabel(branch)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
      </FieldGroup>
      {branchId ? (
        <EmployeeServicesEditor
          key={employeeServicesContextKey({ ...context, branchId })}
          ref={editor}
          context={{ ...context, branchId }}
          canManage={canManage}
          isScopeCurrent={() =>
            isScopeCurrent() && currentBranch.current === branchId
          }
          onStateChange={setEditorState}
          onSaved={onSaved}
        />
      ) : (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>Выберите филиал</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
      <Dialog
        open={switchTo !== null}
        onOpenChange={(open) => !open && !switching && setSwitchTo(null)}
      >
        <DialogContent
          aria-describedby={undefined}
          showCloseButton={!switching}
        >
          <DialogHeader>
            <DialogTitle>Сохранить изменения перед сменой филиала?</DialogTitle>
          </DialogHeader>
          <DialogFooter className="sm:flex-wrap">
            <Button
              type="button"
              variant="outline"
              disabled={switching}
              onClick={() => setSwitchTo(null)}
            >
              Остаться
            </Button>
            <Button
              type="button"
              variant="outline"
              disabled={
                switching || editorState.unresolved || editorState.pending
              }
              onClick={() => {
                if (switchTo !== null && editor.current?.discard()) {
                  setEditorState(emptyEditorState);
                  setBranchId(switchTo);
                  setSwitchTo(null);
                }
              }}
            >
              Не сохранять
            </Button>
            <Button
              type="button"
              disabled={switching || !editorState.canSave}
              onClick={async () => {
                if (switchTo === null || !editor.current) return;
                const target = switchTo;
                setSwitching(true);
                const saved = await editor.current.save();
                if (isScopeCurrent()) {
                  setSwitching(false);
                  setSwitchTo(null);
                  if (saved) {
                    setEditorState(emptyEditorState);
                    setBranchId(target);
                  }
                }
              }}
            >
              {switching ? "Сохраняем…" : "Сохранить"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function EmployeeServicesEditor({
  ref,
  context,
  canManage,
  isScopeCurrent,
  onStateChange,
  onSaved,
}: {
  ref: Ref<EditorHandle>;
  context: EmployeeServicesContext;
  canManage: boolean;
  isScopeCurrent: () => boolean;
  onStateChange: (state: EditorState) => void;
  onSaved?: () => void;
}) {
  const [snapshot, setSnapshot] = useState<EmployeeServicesSnapshot | null>(
    null,
  );
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [intent, setIntent] = useState<Intent | null>(null);
  const [blocked, setBlocked] = useState("");
  const [notice, setNotice] = useState<EmployeeServicesNotice | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const alive = useRef(false);
  const busy = useRef(false);
  const generation = useRef(0);
  const isCurrent = () => alive.current && isScopeCurrent();
  const phase: EmployeeServicesPhase = pending
    ? "saving"
    : blocked
      ? "blocked"
      : intent?.state === "unknown"
        ? "unknown"
        : intent?.state === "rejected"
          ? "rejected"
          : "ready";
  const delta = snapshot
    ? employeeServicesDelta(snapshot, selectedIds)
    : { added: 0, removed: 0 };
  const dirty = delta.added > 0 || delta.removed > 0;
  const unresolved = intent?.state === "unknown";
  const canSave =
    canManage &&
    !pending &&
    !loading &&
    !blocked &&
    (unresolved || (dirty && phase === "ready"));

  async function load(dismissRejected = false) {
    if (busy.current || !isCurrent()) return false;
    const requestGeneration = ++generation.current;
    const current = () =>
      isCurrent() && requestGeneration === generation.current;
    setLoading(true);
    let stored: Intent | null = null;
    let storageError = "";
    try {
      stored = readEmployeeServicesIntent(sessionStorage, context);
    } catch (failure) {
      storageError =
        failure instanceof Error
          ? failure.message
          : "Не удалось прочитать сохранённое действие.";
    }
    setIntent(stored);
    setBlocked(storageError);
    if (stored?.state === "unknown")
      setNotice({
        kind: "error",
        message:
          "Повторите сохранение с исходным выбором услуг. Сотрудник, филиал и запрос сохранены.",
      });
    else if (storageError) setNotice({ kind: "error", message: storageError });
    else if (stored?.state === "rejected" && !dismissRejected)
      setNotice({
        kind: "error",
        message:
          "Сохранённый запрос отклонён. Обновите список перед новым изменением.",
      });
    try {
      const fresh = validateEmployeeServicesSnapshot(
        await api(employeeServicesPath(context)),
        context,
      );
      if (!current()) return false;
      try {
        const latest = readEmployeeServicesIntent(sessionStorage, context);
        if (
          stored &&
          latest &&
          (stored.key !== latest.key ||
            canonical(stored.request) !== canonical(latest.request))
        )
          throw new Error(
            "Сохранённое действие изменилось. Обновите список в исходной карточке.",
          );
        stored = latest;
        setIntent(latest);
      } catch (failure) {
        setIntent(null);
        setBlocked(
          failure instanceof Error
            ? failure.message
            : "Сохранённое действие изменилось.",
        );
        throw failure;
      }
      if (dismissRejected && stored?.state === "rejected") {
        if (
          !dismissEmployeeServicesRejection(
            sessionStorage,
            context,
            stored,
            true,
          )
        )
          throw new Error(
            "Сохранённое действие изменилось. Проверьте его в исходной карточке.",
          );
        stored = null;
        setIntent(null);
      }
      setSnapshot(fresh);
      setSelectedIds(
        new Set(
          stored?.state === "unknown"
            ? (stored.request.serviceIds as string[])
            : assignedEmployeeServiceIds(fresh),
        ),
      );
      if (!stored && !storageError) setNotice(null);
      return !storageError;
    } catch (failure) {
      if (!current()) return false;
      setNotice({
        kind: "error",
        message:
          failure instanceof Error
            ? failure.message
            : "Не удалось загрузить услуги.",
      });
      return false;
    } finally {
      if (current()) setLoading(false);
    }
  }

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
      generation.current += 1;
    };
  }, []);
  useEffect(() => {
    onStateChange({ dirty, unresolved, pending: pending || loading, canSave });
  }, [dirty, unresolved, pending, loading, canSave, onStateChange]);
  useEffect(() => {
    if (!dirty && !unresolved) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [dirty, unresolved]);

  async function save() {
    if (busy.current || !canSave || !isCurrent()) return false;
    busy.current = true;
    setPending(true);
    setNotice(null);
    try {
      const result = await saveEmployeeServices({
        context,
        snapshot,
        selectedIds,
        storage: sessionStorage,
        isCurrent,
        execute: (operation) =>
          executeAction(
            "WF-29",
            operation.request,
            operation.key,
            operation.userId,
          ),
        read: (target) => api(employeeServicesPath(target)),
        onOperation: (operation) => {
          if (isCurrent()) setIntent(operation);
        },
      });
      if (!isCurrent() || result.state === "stale") return false;
      if (result.state === "saved" || result.state === "changed") {
        setSnapshot(result.snapshot);
        setSelectedIds(new Set(assignedEmployeeServiceIds(result.snapshot)));
        setIntent(null);
        setBlocked("");
        setNotice(
          result.state === "saved"
            ? { kind: "success", message: "Изменения сохранены" }
            : {
                kind: "conflict",
                message:
                  "После сохранения назначения или каталог изменились. Показан текущий список; проверьте выбор перед новым сохранением.",
              },
        );
        onSaved?.();
        return result.state === "saved";
      }
      if (result.state === "unknown" || result.state === "rejected") {
        setIntent(result.operation);
        setSelectedIds(
          new Set(result.operation.request.serviceIds as string[]),
        );
        setNotice({
          kind: result.versionConflict ? "conflict" : "error",
          message: result.versionConflict
            ? "Список изменился. Обновите его и выберите услуги заново; прежний выбор не будет перенесён."
            : result.error,
        });
      } else if (result.state === "blocked") {
        setIntent(null);
        setBlocked(result.error);
        setNotice({ kind: "error", message: result.error });
      }
      return false;
    } finally {
      busy.current = false;
      if (isCurrent()) setPending(false);
    }
  }

  function discard() {
    if (!isCurrent() || busy.current || unresolved) return false;
    if (intent?.state === "rejected") {
      try {
        if (
          !dismissEmployeeServicesRejection(
            sessionStorage,
            context,
            intent,
            true,
          )
        )
          return false;
        setIntent(null);
      } catch (failure) {
        setBlocked(
          failure instanceof Error
            ? failure.message
            : "Не удалось отклонить сохранённый запрос.",
        );
        return false;
      }
    }
    if (snapshot) setSelectedIds(new Set(assignedEmployeeServiceIds(snapshot)));
    if (!blocked) setNotice(null);
    return true;
  }
  useImperativeHandle(ref, () => ({ save, discard }));

  if (!snapshot)
    return (
      <div className="flex flex-col gap-3">
        {notice ? (
          <Alert variant="destructive">
            <AlertTitle>
              {unresolved
                ? "Итог сохранения неизвестен"
                : "Не удалось загрузить услуги"}
            </AlertTitle>
            <AlertDescription>{notice.message}</AlertDescription>
          </Alert>
        ) : null}
        {loading ? (
          <LoadingState label="Загружаем услуги…" />
        ) : (
          <Button
            type="button"
            variant="outline"
            className="self-start"
            onClick={() => void load(true)}
          >
            Обновить список
          </Button>
        )}
        {canManage && unresolved ? (
          <Button
            type="button"
            className="self-start"
            disabled={pending || Boolean(blocked)}
            onClick={() => void save()}
          >
            {pending ? "Сохраняем…" : "Повторить сохранение"}
          </Button>
        ) : null}
      </div>
    );
  return (
    <EmployeeServicesView
      snapshot={snapshot}
      selectedIds={selectedIds}
      onSelectionChange={(ids) => {
        if (!canManage || phase !== "ready" || loading) return;
        setSelectedIds(ids);
        setNotice(null);
      }}
      canManage={canManage}
      phase={loading ? "saving" : phase}
      notice={notice}
      onSave={() => void save()}
      onCancel={() => {
        if (intent?.state === "rejected") void load(true);
        else discard();
      }}
      onRefresh={() => void load(true)}
    />
  );
}
