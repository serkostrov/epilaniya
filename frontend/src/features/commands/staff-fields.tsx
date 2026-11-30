"use client";

import { useId } from "react";
import type { RecordData } from "@/lib/types";
import { recordLabel } from "@/lib/format";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import {
  Field,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import type { Draft } from "./schema-model";
import {
  indefiniteStaffBranches,
  staffPositionChange,
  toggleStaffBranch,
  type StaffBranchDraft,
  type StaffPositionRole,
} from "./staff-fields-model";

export { indefiniteStaffBranches } from "./staff-fields-model";
export type { StaffBranchDraft, StaffPositionRole } from "./staff-fields-model";

export function StaffBranchesFields({
  value,
  onChange,
  branches,
  disabled,
}: {
  value: StaffBranchDraft[];
  onChange: (value: StaffBranchDraft[]) => void;
  branches: RecordData[];
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <FieldSet disabled={disabled}>
      <FieldLegend>Филиалы</FieldLegend>
      <FieldGroup data-slot="checkbox-group">
        {branches.map((branch) => (
          <Field
            key={branch.recordID}
            orientation="horizontal"
            data-disabled={disabled}
          >
            <Checkbox
              id={`${id}-${branch.recordID}`}
              disabled={disabled}
              checked={value.some((item) => item.branchId === branch.recordID)}
              onCheckedChange={(checked) =>
                onChange(
                  toggleStaffBranch(value, branch.recordID, checked === true),
                )
              }
            />
            <FieldLabel htmlFor={`${id}-${branch.recordID}`}>
              {recordLabel(branch)}
            </FieldLabel>
          </Field>
        ))}
      </FieldGroup>
    </FieldSet>
  );
}

export function StaffProfileFields({
  value,
  onChange,
  positions,
  roles,
  disabled,
}: {
  value: Draft;
  onChange: (value: Draft) => void;
  positions: RecordData[];
  roles: StaffPositionRole[];
  disabled?: boolean;
}) {
  const id = useId();
  const employee = (value.employee as Draft | undefined) ?? {};
  const set = (name: string, next: string) =>
    onChange({ ...value, employee: { ...employee, [name]: next } });
  const options = roles.filter((role) => !role.protected);
  const selectedRole = options.find(
    (role) => role.roleID === value.accessRoleId,
  );
  const selected = selectedRole?.roleID ?? "";
  return (
    <FieldGroup>
      <Field data-disabled={disabled}>
        <FieldLabel htmlFor={`${id}-name`}>ФИО</FieldLabel>
        <Input
          id={`${id}-name`}
          value={String(employee.full_name ?? "")}
          required
          disabled={disabled}
          autoComplete="name"
          onChange={(event) => set("full_name", event.target.value)}
        />
      </Field>
      <Field data-disabled={disabled}>
        <FieldLabel htmlFor={`${id}-position`}>Должность</FieldLabel>
        <NativeSelect
          id={`${id}-position`}
          value={selected}
          required
          disabled={disabled}
          onChange={(event) => {
            const role = options.find(
              (item) => item.roleID === event.target.value,
            );
            if (role) onChange(staffPositionChange(value, role));
          }}
        >
          <NativeSelectOption value="">
            {employee.position_id && !selected
              ? `${recordLabel(positions.find((item) => item.recordID === employee.position_id) ?? { recordID: String(employee.position_id), module: "positions", revision: 0 })} — выберите роль`
              : "Выберите должность"}
          </NativeSelectOption>
          {options.map((role) => (
            <NativeSelectOption key={role.roleID} value={role.roleID}>
              {role.name}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
      <Field data-disabled={disabled}>
        <FieldLabel htmlFor={`${id}-specialization`}>Специализация</FieldLabel>
        <NativeSelect
          id={`${id}-specialization`}
          disabled={disabled}
          value={String(employee.sales_specialization ?? "")}
          onChange={(event) => {
            const next = { ...employee };
            if (event.target.value)
              next.sales_specialization = event.target.value;
            else delete next.sales_specialization;
            onChange({ ...value, employee: next });
          }}
        >
          <NativeSelectOption value="">Не указана</NativeSelectOption>
          <NativeSelectOption value="lead">Лидоруб</NativeSelectOption>
          <NativeSelectOption value="farmer">Фермер</NativeSelectOption>
          <NativeSelectOption value="hunter">Хантер</NativeSelectOption>
          <NativeSelectOption value="master">Мастер</NativeSelectOption>
        </NativeSelect>
      </Field>
      {(
        [
          ["phone", "Телефон", "tel"],
          ["email", "Почта", "email"],
        ] as const
      ).map(([name, label, type]) => (
        <Field key={name} data-disabled={disabled}>
          <FieldLabel htmlFor={`${id}-${name}`}>{label}</FieldLabel>
          <Input
            id={`${id}-${name}`}
            type={type}
            disabled={disabled}
            value={String(employee[name] ?? "")}
            autoComplete={type}
            onChange={(event) => set(name, event.target.value)}
          />
        </Field>
      ))}
      <Field data-disabled={disabled}>
        <FieldLabel htmlFor={`${id}-status`}>Статус</FieldLabel>
        <NativeSelect
          id={`${id}-status`}
          disabled={disabled}
          value={String(employee.status ?? "active")}
          onChange={(event) => set("status", event.target.value)}
        >
          <NativeSelectOption value="active">Работает</NativeSelectOption>
          <NativeSelectOption value="inactive">Не работает</NativeSelectOption>
        </NativeSelect>
      </Field>
    </FieldGroup>
  );
}

export function StaffFields(props: {
  value: Draft;
  onChange: (value: Draft) => void;
  branches: RecordData[];
  positions: RecordData[];
  roles: StaffPositionRole[];
  disabled?: boolean;
}) {
  return (
    <FieldGroup>
      <StaffProfileFields {...props} />
      <StaffBranchesFields
        branches={props.branches}
        disabled={props.disabled}
        value={indefiniteStaffBranches(props.value.branches)}
        onChange={(branches) => props.onChange({ ...props.value, branches })}
      />
    </FieldGroup>
  );
}
