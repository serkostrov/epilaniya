"use client";

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import useSWR, { useSWRConfig } from "swr";
import { ArrowLeft, LockKeyhole, Plus, RefreshCw } from "lucide-react";
import { ApiError, api, executeAction, fetcher } from "@/lib/api";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import {
  presentationActionLabel,
  presentationModuleLabel,
} from "@/features/records/presentation";
import {
  clearIntent,
  unknownOutcome,
  retainsUnresolvedIntent,
  settleIntent,
  type Intent,
  prepareIntent,
  persistIntent,
  readIntent,
} from "@/features/commands/intent";
import {
  ACCESS_WORKFLOW,
  accessChange,
  accessErrorMessage,
  actionCount,
  clonePermissions,
  isAccessConflict,
  roleDraft,
  toggleString,
  type AccessCatalog,
  type AccessChange,
  type AccessData,
  type AccessPermissions,
  type AccessRole,
  type AccessRoleDraft,
  type AccessUser,
  type PermissionValue,
} from "./access-utils";
import { PageHeader } from "@/components/shared/page-header";
import { FormSheetContent } from "@/components/shared/form-sheet";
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
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";

type AccessNotice = {
  kind: "error" | "success" | "pending";
  text: string;
};

type AccessViewProps = {
  data: AccessData;
  locked?: boolean;
  pendingStatus?: {
    changeId: string;
    onRefresh: () => void;
  };
  storageError?: string;
  unknownIntent?: boolean;
  retryDisabled?: boolean;
  onRetryUnknown?: () => void;
  notice?: AccessNotice;
  conflict?: boolean;
  onRefresh?: () => void;
  onRoleSave: (draft: AccessRoleDraft) => Promise<boolean>;
  onAssignRoles: (user: AccessUser, roleIds: string[]) => Promise<boolean>;
};

type RoleEditorState = {
  draft: AccessRoleDraft;
};

type AssignmentState = {
  user: AccessUser;
};

const permissionLabels: Record<PermissionValue, string> = {
  inherit: "По умолчанию",
  allow: "Разрешить",
  deny: "Запретить",
};

function roleLabel(role: AccessRole) {
  return role.name || "Роль без названия";
}

function statusTitle(kind: AccessNotice["kind"]) {
  if (kind === "success") return "Изменения применены";
  if (kind === "pending") return "Изменения обрабатываются";
  return "Не удалось изменить доступ";
}

const actionGroupLabels: Record<string, string> = {
  "React и публикация": "Конфигурация",
};

function actionGroupLabel(group: string) {
  return actionGroupLabels[group] || group;
}

function AccessNoticeView({ notice }: { notice: AccessNotice }) {
  if (notice.kind === "success")
    return (
      <Alert aria-live="polite">
        <AlertDescription>{notice.text}</AlertDescription>
      </Alert>
    );
  return (
    <Alert
      aria-live={notice.kind === "error" ? "assertive" : "polite"}
      variant={notice.kind === "error" ? "destructive" : "default"}
    >
      <AlertTitle>{statusTitle(notice.kind)}</AlertTitle>
      <AlertDescription>{notice.text}</AlertDescription>
    </Alert>
  );
}

function RoleCard({
  role,
  onOpen,
}: {
  role: AccessRole;
  onOpen: (role: AccessRole) => void;
}) {
  const allowed = actionCount(role.permissions, "allow");
  const readable = role.permissions.readableModules.length;
  return (
    <Card size="sm">
      <CardHeader className="gap-2">
        <CardTitle className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 wrap-anywhere">{roleLabel(role)}</span>
          {role.protected ? (
            <Badge variant="neutral">
              <LockKeyhole aria-hidden="true" />
              Служебная
            </Badge>
          ) : null}
        </CardTitle>
        <CardAction>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => onOpen(role)}
          >
            {role.protected ? "Просмотр" : "Изменить"}
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-2 text-sm">
        {role.description ? (
          <p className="wrap-anywhere text-muted-foreground">
            {role.description}
          </p>
        ) : null}
        <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
          <span>Действия: {allowed}</span>
          <span aria-hidden="true">·</span>
          <span>Разделы: {readable}</span>
        </div>
      </CardContent>
    </Card>
  );
}

function PermissionSelect({
  value,
  disabled,
  label,
  onChange,
}: {
  value: PermissionValue;
  disabled?: boolean;
  label: string;
  onChange: (value: PermissionValue) => void;
}) {
  return (
    <NativeSelect
      size="sm"
      aria-label={label}
      disabled={disabled}
      value={value}
      onChange={(event) => onChange(event.target.value as PermissionValue)}
      className="w-36 min-w-36 shrink-0"
    >
      <NativeSelectOption value="inherit">
        {permissionLabels.inherit}
      </NativeSelectOption>
      <NativeSelectOption value="allow">
        {permissionLabels.allow}
      </NativeSelectOption>
      <NativeSelectOption value="deny">
        {permissionLabels.deny}
      </NativeSelectOption>
    </NativeSelect>
  );
}

function RoleEditorDialog({
  editor,
  catalog,
  busy,
  onClose,
  onSave,
}: {
  editor: RoleEditorState | null;
  catalog: AccessCatalog;
  busy: boolean;
  onClose: () => void;
  onSave: (draft: AccessRoleDraft) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<AccessRoleDraft | null>(
    editor?.draft ?? null,
  );
  const [validation, setValidation] = useState("");

  useEffect(() => {
    setDraft(editor?.draft ?? null);
    setValidation("");
  }, [editor]);

  if (!editor || !draft) return null;
  const readOnly = draft.protected;
  const disabled = busy || readOnly;
  const grouped = new Map<string, AccessCatalog["actions"]>();
  for (const action of catalog.actions) {
    const group = action.group || "Действия";
    grouped.set(group, [...(grouped.get(group) ?? []), action]);
  }

  function updatePermissions(
    update: (value: AccessPermissions) => AccessPermissions,
  ) {
    setDraft((current) =>
      current
        ? { ...current, permissions: update(current.permissions) }
        : current,
    );
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (readOnly || busy) return;
    if (!draft) return;
    const currentDraft: AccessRoleDraft = draft;
    if (!currentDraft.name.trim()) {
      setValidation("Укажите название роли.");
      return;
    }
    setValidation("");
    if (await onSave({ ...currentDraft, name: currentDraft.name.trim() }))
      onClose();
  }

  return (
    <Sheet
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <FormSheetContent className="overflow-y-auto overscroll-contain px-6 pb-6">
        <SheetHeader className="-mx-6 border-b px-6 py-4 pr-12">
          <SheetTitle>
            {readOnly ? "Роль" : draft.roleID ? "Изменить роль" : "Новая роль"}
          </SheetTitle>
          <SheetDescription className="sr-only">
            Права и область действия роли
          </SheetDescription>
        </SheetHeader>
        <form onSubmit={submit} className="flex min-h-0 flex-1 flex-col gap-4">
          <FieldGroup className="gap-3">
            <Field>
              <FieldLabel htmlFor="access-role-name">Название</FieldLabel>
              <Input
                id="access-role-name"
                name="roleName"
                autoComplete="off"
                value={draft.name}
                disabled={disabled}
                onChange={(event) =>
                  setDraft((current) =>
                    current
                      ? { ...current, name: event.target.value }
                      : current,
                  )
                }
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="access-role-description">
                Описание
              </FieldLabel>
              <Textarea
                id="access-role-description"
                name="roleDescription"
                autoComplete="off"
                value={draft.description}
                disabled={disabled}
                onChange={(event) =>
                  setDraft((current) =>
                    current
                      ? { ...current, description: event.target.value }
                      : current,
                  )
                }
              />
            </Field>
          </FieldGroup>

          <Tabs defaultValue="actions" className="min-w-0">
            <TabsList className="w-full sm:w-auto">
              <TabsTrigger value="actions">Действия</TabsTrigger>
              <TabsTrigger value="modules">Разделы</TabsTrigger>
              <TabsTrigger value="operations">Дополнительные права</TabsTrigger>
            </TabsList>
            <TabsContent value="actions" className="mt-3 flex flex-col gap-4">
              {[...grouped.entries()].map(([group, actions]) => (
                <fieldset key={group} className="flex flex-col gap-2">
                  <legend className="text-sm font-medium">
                    {actionGroupLabel(group)}
                  </legend>
                  <div className="grid gap-2">
                    {actions.map((action) => {
                      const value =
                        draft.permissions.actions[action.code] ?? "inherit";
                      const label =
                        presentationActionLabel(action) ||
                        "Действие без названия";
                      return (
                        <div
                          key={action.code}
                          className="flex min-w-0 items-start gap-3 rounded-lg border px-3 py-2"
                        >
                          <span className="min-w-0 flex-1 break-words text-sm">
                            {label}
                            <span className="sr-only">Код {action.code}</span>
                          </span>
                          <PermissionSelect
                            value={value}
                            label={`${label}: право`}
                            disabled={disabled}
                            onChange={(next) =>
                              updatePermissions((permissions) => ({
                                ...permissions,
                                actions: {
                                  ...permissions.actions,
                                  [action.code]: next,
                                },
                              }))
                            }
                          />
                        </div>
                      );
                    })}
                  </div>
                </fieldset>
              ))}
              {!catalog.actions.length ? (
                <EmptyState title="Действия не настроены" description="" />
              ) : null}
            </TabsContent>
            <TabsContent value="modules" className="mt-3">
              {!catalog.modules.length ? (
                <EmptyState title="Разделы не настроены" description="" />
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Раздел</TableHead>
                      <TableHead className="text-center">Чтение</TableHead>
                      <TableHead className="text-center">Изменение</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {catalog.modules.map((module) => {
                      const canRead =
                        draft.permissions.readableModules.includes(
                          module.handle,
                        );
                      const canEdit =
                        draft.permissions.editableModules.includes(
                          module.handle,
                        );
                      return (
                        <TableRow key={module.handle}>
                          <TableCell className="whitespace-normal">
                            <span>
                              {presentationModuleLabel(module) ||
                                "Раздел без названия"}
                            </span>
                            <span className="sr-only">
                              Код раздела {module.handle}
                            </span>
                          </TableCell>
                          <TableCell className="text-center">
                            <Checkbox
                              aria-label={`${presentationModuleLabel(module) || "Раздел без названия"}: чтение`}
                              checked={canRead}
                              disabled={disabled}
                              onCheckedChange={(checked) =>
                                updatePermissions((permissions) => ({
                                  ...permissions,
                                  readableModules: toggleString(
                                    permissions.readableModules,
                                    module.handle,
                                    checked === true,
                                  ),
                                }))
                              }
                            />
                          </TableCell>
                          <TableCell className="text-center">
                            <Checkbox
                              aria-label={`${presentationModuleLabel(module) || "Раздел без названия"}: изменение`}
                              checked={canEdit}
                              disabled={disabled || !module.editable}
                              onCheckedChange={(checked) =>
                                updatePermissions((permissions) => ({
                                  ...permissions,
                                  readableModules:
                                    checked === true
                                      ? toggleString(
                                          permissions.readableModules,
                                          module.handle,
                                          true,
                                        )
                                      : permissions.readableModules,
                                  editableModules: toggleString(
                                    permissions.editableModules,
                                    module.handle,
                                    checked === true,
                                  ),
                                }))
                              }
                            />
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              )}
            </TabsContent>
            <TabsContent
              value="operations"
              className="mt-3 flex flex-col gap-4"
            >
              <fieldset className="flex flex-col gap-2">
                <legend className="text-sm font-medium">Операции</legend>
                {catalog.operations.length ? (
                  <div className="grid gap-2 sm:grid-cols-2">
                    {catalog.operations.map((operation) => (
                      <label
                        key={operation.key}
                        className="flex items-center gap-2 rounded-lg border px-3 py-2 text-sm"
                      >
                        <Checkbox
                          checked={draft.permissions.operations.includes(
                            operation.key,
                          )}
                          disabled={disabled}
                          onCheckedChange={(checked) =>
                            updatePermissions((permissions) => ({
                              ...permissions,
                              operations: toggleString(
                                permissions.operations,
                                operation.key,
                                checked === true,
                              ),
                            }))
                          }
                        />
                        <span className="min-w-0 wrap-anywhere">
                          {operation.label || operation.key}
                        </span>
                      </label>
                    ))}
                  </div>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    Операции не настроены
                  </p>
                )}
              </fieldset>
              <fieldset className="flex flex-col gap-2">
                <legend className="text-sm font-medium">
                  Область действия
                </legend>
                {(
                  [
                    ["allBranches", "Все филиалы"],
                    ["allEmployees", "Все сотрудники"],
                    ["ownEmployeeOnly", "Только свои записи сотрудника"],
                  ] as const
                ).map(([key, label]) => (
                  <label key={key} className="flex items-center gap-2 text-sm">
                    <Checkbox
                      checked={draft.permissions[key]}
                      disabled={
                        disabled ||
                        (key === "allEmployees" &&
                          draft.permissions.ownEmployeeOnly) ||
                        (key === "ownEmployeeOnly" &&
                          draft.permissions.allEmployees)
                      }
                      onCheckedChange={(checked) =>
                        updatePermissions((permissions) => ({
                          ...permissions,
                          [key]: checked === true,
                        }))
                      }
                    />
                    {label}
                  </label>
                ))}
              </fieldset>
            </TabsContent>
          </Tabs>

          {validation ? (
            <p className="text-sm text-destructive" role="alert">
              {validation}
            </p>
          ) : null}
          <SheetFooter className="-mx-6 -mb-6 border-t px-6 py-4 sm:flex-row sm:justify-end">
            <Button type="button" variant="outline" onClick={onClose}>
              Закрыть
            </Button>
            {!readOnly ? (
              <Button type="submit" disabled={busy}>
                {busy ? "Сохраняем…" : "Сохранить"}
              </Button>
            ) : null}
          </SheetFooter>
        </form>
      </FormSheetContent>
    </Sheet>
  );
}

function AssignmentDialog({
  editor,
  roles,
  busy,
  onClose,
  onSave,
}: {
  editor: AssignmentState | null;
  roles: AccessRole[];
  busy: boolean;
  onClose: () => void;
  onSave: (roleIds: string[]) => Promise<boolean>;
}) {
  const [roleIds, setRoleIds] = useState<string[]>(editor?.user.roles ?? []);
  useEffect(() => setRoleIds(editor?.user.roles ?? []), [editor]);
  if (!editor) return null;
  const assignableRoles = roles.filter((role) => !role.protected);
  const knownRoleIds = new Set(assignableRoles.map((role) => role.roleID));
  const selected = roleIds.filter((roleId) => knownRoleIds.has(roleId));
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="w-full overflow-y-auto overscroll-contain px-6 pb-6 sm:max-w-lg">
        <SheetHeader className="-mx-6 border-b px-6 py-4 pr-12">
          <SheetTitle>Роли пользователя</SheetTitle>
          <SheetDescription className="sr-only">
            Назначение ролей для {editor.user.name}
          </SheetDescription>
        </SheetHeader>
        <form
          className="flex min-h-0 flex-1 flex-col gap-4"
          onSubmit={async (event) => {
            event.preventDefault();
            if (busy) return;
            if (await onSave(selected)) onClose();
          }}
        >
          <div className="rounded-lg border bg-muted/30 px-3 py-2">
            <div className="font-medium">{editor.user.name}</div>
            {editor.user.email ? (
              <div className="text-sm text-muted-foreground">
                {editor.user.email}
              </div>
            ) : null}
          </div>
          <fieldset className="flex flex-col gap-2">
            <legend className="text-sm font-medium">Роли</legend>
            {assignableRoles.length ? (
              assignableRoles.map((role) => {
                const checked = roleIds.includes(role.roleID);
                return (
                  <label
                    key={role.roleID}
                    className="flex items-center gap-2 rounded-lg border px-3 py-2 text-sm"
                  >
                    <Checkbox
                      checked={checked}
                      disabled={busy || role.protected}
                      onCheckedChange={(value) =>
                        setRoleIds((current) =>
                          toggleString(current, role.roleID, value === true),
                        )
                      }
                    />
                    <span className="min-w-0 wrap-anywhere">
                      {roleLabel(role)}
                    </span>
                  </label>
                );
              })
            ) : (
              <EmptyState title="Ролей нет" description="" />
            )}
          </fieldset>
          <SheetFooter className="-mx-6 -mb-6 border-t px-6 py-4 sm:flex-row sm:justify-end">
            <Button type="button" variant="outline" onClick={onClose}>
              Закрыть
            </Button>
            <Button type="submit" disabled={busy}>
              {busy ? "Сохраняем…" : "Сохранить"}
            </Button>
          </SheetFooter>
        </form>
      </SheetContent>
    </Sheet>
  );
}

export function AccessView({
  data,
  locked = false,
  pendingStatus,
  storageError,
  unknownIntent = false,
  retryDisabled = false,
  onRetryUnknown,
  notice,
  conflict = false,
  onRefresh,
  onRoleSave,
  onAssignRoles,
}: AccessViewProps) {
  const [query, setQuery] = useState("");
  const [roleEditor, setRoleEditor] = useState<RoleEditorState | null>(null);
  const [assignment, setAssignment] = useState<AssignmentState | null>(null);
  const normalizedQuery = query.trim().toLocaleLowerCase("ru");
  const roles = useMemo(
    () =>
      data.roles.filter((role) =>
        `${role.name} ${role.handle}`
          .toLocaleLowerCase("ru")
          .includes(normalizedQuery),
      ),
    [data.roles, normalizedQuery],
  );
  const users = useMemo(
    () =>
      data.users.filter((user) =>
        `${user.name} ${user.email ?? ""} ${user.employeeId ?? ""}`
          .toLocaleLowerCase("ru")
          .includes(normalizedQuery),
      ),
    [data.users, normalizedQuery],
  );
  const roleById = new Map(data.roles.map((role) => [role.roleID, role]));

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <PageHeader title="Роли и доступ">
        <Button variant="outline" size="sm" asChild>
          <Link href="/settings">
            <ArrowLeft data-icon="inline-start" />
            Все настройки
          </Link>
        </Button>
      </PageHeader>
      {storageError ? (
        <Alert variant="destructive">
          <AlertTitle>Сохранённые операции недоступны</AlertTitle>
          <AlertDescription>{storageError}</AlertDescription>
        </Alert>
      ) : null}
      {unknownIntent ? (
        <Alert variant="destructive">
          <AlertTitle>Итог сохранения неизвестен</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center gap-2">
            Проверьте результат операции перед изменением данных.
            {onRetryUnknown ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={retryDisabled}
                onClick={onRetryUnknown}
              >
                <RefreshCw data-icon="inline-start" />
                Повторить запрос
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
      {conflict ? (
        <Alert variant="destructive">
          <AlertTitle>Данные роли изменились</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center gap-2">
            Обновите список и повторите действие с актуальной версией.
            {onRefresh ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={onRefresh}
              >
                <RefreshCw data-icon="inline-start" />
                Обновить данные
              </Button>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}
      {notice ? <AccessNoticeView notice={notice} /> : null}
      {pendingStatus ? (
        <Alert aria-live="polite">
          <AlertTitle>Операция ещё выполняется</AlertTitle>
          <AlertDescription className="flex flex-wrap items-center gap-2">
            Сохранённая операция {pendingStatus.changeId} ожидает подтверждения.
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={pendingStatus.onRefresh}
            >
              <RefreshCw data-icon="inline-start" />
              Обновить статус
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <Input
          type="search"
          aria-label="Найти роль или пользователя"
          name="accessSearch"
          autoComplete="off"
          placeholder="Поиск роли или пользователя"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="max-w-md"
        />
      </div>
      <Tabs defaultValue="roles" className="min-w-0">
        <TabsList>
          <TabsTrigger value="roles">Роли</TabsTrigger>
          <TabsTrigger value="users">Сотрудники</TabsTrigger>
        </TabsList>
        <TabsContent value="roles" className="mt-3 flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <h2 className="text-base font-medium">Роли</h2>
            <Button
              type="button"
              size="sm"
              disabled={locked}
              onClick={() =>
                setRoleEditor({ draft: roleDraft(undefined, data.catalog) })
              }
            >
              <Plus data-icon="inline-start" />
              Новая роль
            </Button>
          </div>
          {roles.length ? (
            <div className="grid gap-3 lg:grid-cols-2">
              {roles.map((role) => (
                <RoleCard
                  key={role.roleID}
                  role={role}
                  onOpen={(selectedRole) =>
                    setRoleEditor({
                      draft: roleDraft(selectedRole, data.catalog),
                    })
                  }
                />
              ))}
            </div>
          ) : (
            <EmptyState
              title={normalizedQuery ? "Роли не найдены" : "Ролей нет"}
              description=""
            >
              {!normalizedQuery ? (
                <Button
                  type="button"
                  size="sm"
                  disabled={locked}
                  onClick={() =>
                    setRoleEditor({ draft: roleDraft(undefined, data.catalog) })
                  }
                >
                  <Plus data-icon="inline-start" />
                  Создать роль
                </Button>
              ) : null}
            </EmptyState>
          )}
        </TabsContent>
        <TabsContent value="users" className="mt-3">
          {users.length ? (
            <Card size="sm">
              <CardContent className="p-0">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Пользователь</TableHead>
                      <TableHead>Роли</TableHead>
                      <TableHead className="text-right">Действие</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {users.map((user) => (
                      <TableRow key={user.userId}>
                        <TableCell className="whitespace-normal">
                          <div className="font-medium">{user.name}</div>
                          {user.email ? (
                            <div className="text-xs text-muted-foreground">
                              {user.email}
                            </div>
                          ) : null}
                        </TableCell>
                        <TableCell className="whitespace-normal">
                          <div className="flex flex-wrap gap-1">
                            {user.roles
                              .map((roleId) => roleById.get(roleId))
                              .filter((role): role is AccessRole =>
                                Boolean(role),
                              )
                              .map((role) => (
                                <Badge key={role.roleID} variant="outline">
                                  {roleLabel(role)}
                                </Badge>
                              ))}
                            {!user.roles.some((roleId) =>
                              roleById.has(roleId),
                            ) ? (
                              <span className="text-muted-foreground">
                                Нет ролей
                              </span>
                            ) : null}
                          </div>
                        </TableCell>
                        <TableCell className="text-right">
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            disabled={locked}
                            onClick={() => setAssignment({ user })}
                          >
                            Назначить роли
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </CardContent>
            </Card>
          ) : (
            <EmptyState
              title={
                normalizedQuery ? "Пользователи не найдены" : "Сотрудников нет"
              }
              description=""
            />
          )}
        </TabsContent>
      </Tabs>
      <RoleEditorDialog
        editor={roleEditor}
        catalog={data.catalog}
        busy={locked}
        onClose={() => setRoleEditor(null)}
        onSave={onRoleSave}
      />
      <AssignmentDialog
        editor={assignment}
        roles={data.roles}
        busy={locked}
        onClose={() => setAssignment(null)}
        onSave={(roleIds) =>
          assignment
            ? onAssignRoles(assignment.user, roleIds)
            : Promise.resolve(false)
        }
      />
    </div>
  );
}

function isPendingState(change: AccessChange | null) {
  return change?.state === "pending" || change?.state === "applying";
}

function browserStorage() {
  return typeof window === "undefined" ? null : window.sessionStorage;
}

function EmployeeRoles({
  data,
  employeeId,
  locked,
  notice,
  storageError,
  pendingStatus,
  unknownIntent,
  onRetryUnknown,
  onRefresh,
  onAssignRoles,
}: {
  data: AccessData;
  employeeId: string;
  locked: boolean;
  notice?: AccessNotice;
  storageError?: string;
  pendingStatus?: { changeId: string; onRefresh: () => void };
  unknownIntent: boolean;
  onRetryUnknown: () => void;
  onRefresh: () => void;
  onAssignRoles: (user: AccessUser, roleIds: string[]) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const user = data.users.find((item) => item.employeeId === employeeId);
  const roleById = new Map(data.roles.map((role) => [role.roleID, role]));
  return (
    <section className="flex min-w-0 flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-semibold">Роли доступа</h3>
        {user ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={locked}
            onClick={() => setEditing(true)}
          >
            Изменить роли
          </Button>
        ) : null}
      </div>
      {notice ? <AccessNoticeView notice={notice} /> : null}
      {storageError ? <ErrorState error={storageError} /> : null}
      {pendingStatus ? (
        <Button
          type="button"
          variant="outline"
          onClick={pendingStatus.onRefresh}
        >
          Проверить изменение
        </Button>
      ) : null}
      {unknownIntent ? (
        <Button type="button" variant="outline" onClick={onRetryUnknown}>
          Повторить прежний запрос
        </Button>
      ) : null}
      {user ? (
        <>
          <div className="flex flex-wrap gap-2">
            {user.roles.length ? (
              user.roles.map((id) => (
                <Badge key={id} variant="secondary">
                  {roleById.get(id)?.name ?? "Роль недоступна"}
                </Badge>
              ))
            ) : (
              <span className="text-sm text-muted-foreground">Ролей нет</span>
            )}
          </div>
          <p className="text-sm text-muted-foreground">{user.name}</p>
        </>
      ) : (
        <EmptyState title="Учётная запись недоступна" description="" />
      )}
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="self-start"
        onClick={onRefresh}
      >
        <RefreshCw data-icon="inline-start" />
        Обновить
      </Button>
      <AssignmentDialog
        editor={editing && user ? { user } : null}
        roles={data.roles}
        busy={locked}
        onClose={() => setEditing(false)}
        onSave={(roleIds) =>
          user ? onAssignRoles(user, roleIds) : Promise.resolve(false)
        }
      />
    </section>
  );
}

export function AccessPage({
  focusEmployeeId,
}: { focusEmployeeId?: string } = {}) {
  const workspace = useWorkspace();
  const { mutate } = useSWRConfig();
  const canManage =
    workspace.schema.permissions.actions.includes(ACCESS_WORKFLOW) &&
    workspace.schema.permissions.operations?.includes("manage_access");
  const accessKey = `/v1/access?networkId=${encodeURIComponent(workspace.networkId)}`;
  const access = useSWR<AccessData>(canManage ? accessKey : null, fetcher);
  const [storageReady, setStorageReady] = useState(false);
  const [storageError, setStorageError] = useState("");
  const [intent, setIntent] = useState<Intent | null>(null);
  const [busy, setBusy] = useState(false);
  const [pendingChange, setPendingChange] = useState<AccessChange | null>(null);
  const pendingScopeRef = useRef<string | null>(null);
  const [pollTimedOut, setPollTimedOut] = useState(false);
  const [pollRefreshToken, setPollRefreshToken] = useState(0);
  const [notice, setNotice] = useState<AccessNotice | undefined>();
  const [conflict, setConflict] = useState(false);
  const scope = useMemo(
    () => ({
      userId: workspace.identity.userId,
      networkId: workspace.networkId,
      code: ACCESS_WORKFLOW,
    }),
    [workspace.identity.userId, workspace.networkId],
  );
  const scopeIdentity = `${scope.userId}:${scope.networkId}`;
  const scopeRef = useRef(scope);
  const scopeGenerationRef = useRef(0);
  if (
    scopeRef.current.userId !== scope.userId ||
    scopeRef.current.networkId !== scope.networkId
  ) {
    scopeRef.current = scope;
    scopeGenerationRef.current += 1;
  }
  const isCurrentScope = (generation: number, identity: string) =>
    scopeGenerationRef.current === generation && scopeIdentity === identity;

  useEffect(() => {
    setStorageReady(false);
    setStorageError("");
    setIntent(null);
    pendingScopeRef.current = null;
    setPendingChange(null);
    setPollTimedOut(false);
    setPollRefreshToken(0);
    setBusy(false);
    setNotice(undefined);
    setConflict(false);
    const storage = browserStorage();
    if (!storage) {
      setStorageReady(true);
      return;
    }
    try {
      setIntent(readIntent(storage, scope));
    } catch (error) {
      setStorageError(accessErrorMessage(error));
    } finally {
      setStorageReady(true);
    }
  }, [scope]);

  const refresh = () => {
    void access.mutate();
    void mutate(
      `/v1/schema?networkId=${encodeURIComponent(workspace.networkId)}`,
    );
    setConflict(false);
  };

  function setRejected(
    current: Intent,
    message: string,
    conflictValue = false,
  ) {
    const storage = browserStorage();
    const rejected = { ...current, state: "rejected" as const };
    if (storage) {
      try {
        if (!settleIntent(storage, current, "rejected", true)) return;
      } catch (error) {
        setStorageError(accessErrorMessage(error));
      }
    }
    setIntent(rejected);
    setConflict(conflictValue);
    setNotice({ kind: "error", text: message });
  }

  async function refreshAfterApplied(generation: number, identity: string) {
    if (!isCurrentScope(generation, identity)) return;
    await Promise.allSettled([
      access.mutate(),
      mutate(`/v1/schema?networkId=${encodeURIComponent(workspace.networkId)}`),
    ]);
  }

  async function send(request: Record<string, unknown>): Promise<boolean> {
    const generation = scopeGenerationRef.current;
    const requestScope = scopeIdentity;
    const requestScopeValue = scope;
    const storage = browserStorage();
    if (!storage) {
      setNotice({
        kind: "error",
        text: "Браузер не поддерживает безопасное сохранение операции.",
      });
      return false;
    }
    let current: Intent;
    let wasUnknown = false;
    try {
      const previous = intent ?? readIntent(storage, scope);
      wasUnknown = previous?.state === "unknown";
      current = prepareIntent(scope, request, previous);
      persistIntent(storage, current);
    } catch (error) {
      setNotice({ kind: "error", text: accessErrorMessage(error) });
      return false;
    }
    setIntent(current);
    setNotice(undefined);
    setConflict(false);
    setBusy(true);
    try {
      const outcome = await executeAction(
        ACCESS_WORKFLOW,
        current.request,
        current.key,
        current.userId,
      );
      if (outcome?.ok !== true)
        throw new ApiError(
          502,
          "INVALID_RESPONSE",
          "Сервер не подтвердил результат. Повторите сохранённый запрос.",
        );
      const change = accessChange(outcome);
      if (!change)
        throw new ApiError(
          502,
          "WORKFLOW_RESULT_MISSING",
          "Сервер не вернул статус изменения. Повторите сохранённый запрос.",
        );
      if (!isCurrentScope(generation, requestScope)) return false;
      if (isPendingState(change)) {
        pendingScopeRef.current = requestScope;
        setPendingChange(change);
        setPollTimedOut(false);
        setPollRefreshToken(0);
        setNotice({
          kind: "pending",
          text: "Запрос принят. Дождитесь применения изменений.",
        });
        return true;
      }
      if (change?.state === "failed") {
        setRejected(current, accessErrorMessage(change.error), false);
        return false;
      }
      try {
        if (!settleIntent(storage, current, "clear", true)) return false;
      } catch (error) {
        setStorageError(accessErrorMessage(error));
      }
      setIntent(null);
      setNotice({ kind: "success", text: "Изменения сохранены." });
      await refreshAfterApplied(generation, requestScope);
      return true;
    } catch (error) {
      if (!isCurrentScope(generation, requestScope)) return false;
      if (retainsUnresolvedIntent(error, wasUnknown)) {
        setIntent(current);
        setNotice({
          kind: "error",
          text: `${accessErrorMessage(error)} Итог запроса неизвестен. Повторите его с теми же данными.`,
        });
      } else {
        setRejected(
          current,
          accessErrorMessage(error),
          isAccessConflict(error),
        );
      }
      return false;
    } finally {
      if (isCurrentScope(generation, requestScope)) setBusy(false);
    }
  }

  useEffect(() => {
    if (!pendingChange?.changeId || pendingScopeRef.current !== scopeIdentity)
      return;
    const generation = scopeGenerationRef.current;
    const pollingScope = scope;
    const pollingScopeIdentity = scopeIdentity;
    const changeId = pendingChange.changeId;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    const startedAt = Date.now();
    const delays = [1000, 2000, 5000, 10000] as const;
    const active = () =>
      !cancelled && isCurrentScope(generation, pollingScopeIdentity);
    const schedule = (poll: () => void) => {
      if (!active()) return;
      const remaining = 60_000 - (Date.now() - startedAt);
      if (remaining <= 0) {
        setPollTimedOut(true);
        setNotice(undefined);
        return;
      }
      const delay = Math.min(
        delays[Math.min(attempt, delays.length - 1)],
        remaining,
      );
      timer = setTimeout(poll, delay);
    };
    const poll = async () => {
      if (!active()) return;
      try {
        const response = await api<unknown>(
          `/v1/access/changes/${encodeURIComponent(changeId)}?networkId=${encodeURIComponent(pollingScope.networkId)}`,
        );
        const change = accessChange(response);
        if (!change) throw new Error("Сервер вернул неполный статус операции.");
        if (!active()) return;
        if (change.state === "applied") {
          const storage = browserStorage();
          if (storage) {
            try {
              if (!intent || !settleIntent(storage, intent, "clear", true))
                return;
            } catch (error) {
              setStorageError(accessErrorMessage(error));
            }
          }
          setIntent(null);
          pendingScopeRef.current = null;
          setPendingChange(null);
          setPollTimedOut(false);
          setNotice({ kind: "success", text: "Изменения применены." });
          await refreshAfterApplied(generation, pollingScopeIdentity);
          return;
        }
        if (change.state === "failed") {
          pendingScopeRef.current = null;
          setPendingChange(null);
          setPollTimedOut(false);
          if (intent) setRejected(intent, accessErrorMessage(change.error));
          else
            setNotice({
              kind: "error",
              text: accessErrorMessage(change.error),
            });
          return;
        }
        setPendingChange(change);
        attempt += 1;
        schedule(poll);
      } catch (error) {
        if (!active()) return;
        setNotice({
          kind: "pending",
          text:
            accessErrorMessage(error) +
            " Повторная проверка продолжится автоматически.",
        });
        attempt += 1;
        schedule(poll);
      }
    };
    void poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [pendingChange?.changeId, scopeIdentity, scope, intent, pollRefreshToken]);

  if (!canManage)
    return (
      <div className="flex flex-col gap-4">
        <PageHeader title="Роли и доступ">
          <Button variant="outline" size="sm" asChild>
            <Link href="/settings">
              <ArrowLeft data-icon="inline-start" />
              Все настройки
            </Link>
          </Button>
        </PageHeader>
        <EmptyState title="Раздел недоступен" description="" />
      </div>
    );
  if (access.error)
    return (
      <div className="flex flex-col gap-4">
        <PageHeader title="Роли и доступ" />
        <ErrorState
          error={accessErrorMessage(access.error)}
          onRetry={() => void access.mutate()}
        />
      </div>
    );
  if (!access.data) return <LoadingState label="Загружаем роли и доступ…" />;

  if (focusEmployeeId)
    return (
      <EmployeeRoles
        key={`${scopeIdentity}:${focusEmployeeId}`}
        data={access.data}
        employeeId={focusEmployeeId}
        locked={
          !storageReady ||
          Boolean(storageError) ||
          busy ||
          Boolean(pendingChange) ||
          intent?.state === "unknown"
        }
        notice={notice}
        storageError={storageError || undefined}
        unknownIntent={intent?.state === "unknown"}
        pendingStatus={
          pollTimedOut && pendingChange
            ? {
                changeId: pendingChange.changeId,
                onRefresh: () => {
                  setPollTimedOut(false);
                  setPollRefreshToken((value) => value + 1);
                },
              }
            : undefined
        }
        onRetryUnknown={() => {
          if (intent?.state === "unknown") void send(intent.request);
        }}
        onRefresh={refresh}
        onAssignRoles={(user, roleIds) =>
          send({
            mode: "access_assign_roles",
            networkId: workspace.networkId,
            userId: user.userId,
            roleIds,
            expectedVersion: user.version,
          })
        }
      />
    );

  return (
    <AccessView
      key={scopeIdentity}
      data={access.data}
      pendingStatus={
        pollTimedOut && pendingChange
          ? {
              changeId: pendingChange.changeId,
              onRefresh: () => {
                setPollTimedOut(false);
                setNotice({
                  kind: "pending",
                  text: "Проверяем статус сохранённой операции…",
                });
                setPollRefreshToken((value) => value + 1);
              },
            }
          : undefined
      }
      locked={
        !storageReady ||
        Boolean(storageError) ||
        busy ||
        Boolean(pendingChange) ||
        intent?.state === "unknown"
      }
      storageError={storageError || undefined}
      unknownIntent={intent?.state === "unknown"}
      retryDisabled={
        busy || Boolean(pendingChange) || !storageReady || Boolean(storageError)
      }
      onRetryUnknown={() => {
        if (intent?.state === "unknown") void send(intent.request);
      }}
      notice={notice}
      conflict={conflict}
      onRefresh={refresh}
      onRoleSave={(draft) =>
        send({
          mode: "access_role_save",
          networkId: workspace.networkId,
          ...(draft.roleID
            ? { roleId: draft.roleID, expectedVersion: draft.version }
            : {}),
          name: draft.name,
          description: draft.description,
          permissions: clonePermissions(
            draft.permissions,
            access.data!.catalog,
          ),
        })
      }
      onAssignRoles={(user, roleIds) =>
        send({
          mode: "access_assign_roles",
          networkId: workspace.networkId,
          userId: user.userId,
          roleIds,
          expectedVersion: user.version,
        })
      }
    />
  );
}
