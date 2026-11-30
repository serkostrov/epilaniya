import { useState, type ComponentProps } from "react";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Input } from "@/components/ui/input";
import { ReferencePicker } from "@/features/records/reference-picker";
import { PayrollEditorFields } from "./payroll-editor-fields";
import { payrollDraftFromValues } from "./payroll-editor-model";

const meta = {
  title: "Тестовые данные/Премия или штраф",
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

function FakeReference({
  id,
  value,
  onChange,
  disabled,
}: ComponentProps<typeof ReferencePicker>) {
  return (
    <Input
      id={id}
      value={value}
      onChange={(event) => onChange(event.target.value)}
      disabled={disabled}
    />
  );
}

function AdjustmentFields() {
  const [draft, setDraft] = useState(() =>
    payrollDraftFromValues(
      {
        branchId: "Филиал 1",
        employeeId: "Сотрудник 1",
        kind: "bonus",
        amountMinor: "125050",
        occurredAt: "2026-11-10T09:00:00Z",
        reason: "Результат работы",
      },
      "Europe/Moscow",
    ),
  );
  return (
    <div className="max-w-2xl p-6">
      <PayrollEditorFields
        action="adjustment_save"
        draft={draft}
        onChange={setDraft}
        Reference={FakeReference}
      />
    </div>
  );
}
export const Adjustment: Story = { render: () => <AdjustmentFields /> };
