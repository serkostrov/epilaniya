import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { fn } from "storybook/test";
import { WORKFLOW_INPUT_SCHEMAS } from "../../../../modules/domain/contracts.mjs";
import { CalendarBoard } from "@/features/calendar/calendar-board";
import { MessageTimeline } from "@/features/communications/message-timeline";
import {
  SchemaFields,
  type ReferenceControlProps,
} from "@/features/commands/schema-fields";
import { requestToDraft } from "@/features/commands/schema-model";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import type { JsonSchema } from "@/lib/types";
import {
  captureAppointments,
  captureDrafts,
  captureMessages,
  referenceChoices,
} from "./capture-fixtures";

function CaptureReference({
  module,
  id,
  label,
  value,
  onChange,
  disabled,
  invalid,
}: ReferenceControlProps) {
  return (
    <NativeSelect
      id={id}
      aria-label={label}
      value={value}
      disabled={disabled}
      aria-invalid={invalid}
      onChange={(event) => onChange(event.target.value)}
    >
      <NativeSelectOption value="">Выберите…</NativeSelectOption>
      {(referenceChoices[module] ?? []).map((choice) => (
        <NativeSelectOption key={choice.value} value={choice.value}>
          {choice.label}
        </NativeSelectOption>
      ))}
    </NativeSelect>
  );
}

function CaptureForm({ code }: { code: "WF-01" | "WF-04" }) {
  const fullSchema = (
    WORKFLOW_INPUT_SCHEMAS as unknown as Record<string, JsonSchema>
  )[code];
  // Capture only the real top-level field group. Integrated WF-04 service
  // fields use WorkspaceProvider to read duration/eligible packages and must
  // be captured separately after integration in an isolated TEST workspace.
  const schema =
    code === "WF-04"
      ? {
          ...fullSchema,
          properties: Object.fromEntries(
            Object.entries(fullSchema.properties ?? {}).filter(([name]) =>
              [
                "clientId",
                "branchId",
                "employeeId",
                "startsAt",
                "endsAt",
                "resourceId",
              ].includes(name),
            ),
          ),
        }
      : fullSchema;
  const [draft, setDraft] = useState(() =>
    requestToDraft(schema, captureDrafts[code], "Europe/Moscow", code),
  );
  return (
    <div
      data-instruction-capture
      className="mx-auto flex w-full max-w-2xl flex-col gap-6 bg-background p-6"
    >
      <h1 className="text-2xl font-semibold">
        {code === "WF-01" ? "Добавить клиента" : "Новая запись"}
      </h1>
      <SchemaFields
        schema={schema}
        value={draft}
        onChange={setDraft}
        layout="primary"
        environment={{
          code,
          root: draft,
          timeZone: "Europe/Moscow",
          errors: {},
          Reference: CaptureReference,
        }}
      />
    </div>
  );
}

const meta = {
  id: "instructions-components",
  title: "Инструкции/Компоненты",
  parameters: { layout: "fullscreen" },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

// These scenes render production React components with fictional inputs.
// They illustrate fields, not successful commands or live integration results.
export const NewVisit: Story = { render: () => <CaptureForm code="WF-04" /> };
export const ClientForm: Story = { render: () => <CaptureForm code="WF-01" /> };
export const Journal: Story = {
  render: () => (
    <div
      data-instruction-capture
      className="mx-auto w-full max-w-5xl bg-background p-6"
    >
      <h1 className="mb-6 text-2xl font-semibold">Журнал записи</h1>
      <CalendarBoard
        date="2026-09-30"
        view="day"
        timeZone="Europe/Moscow"
        appointments={captureAppointments}
        resources={[
          { id: "104", name: "Кабинет 1" },
          { id: "108", name: "Кабинет 2" },
        ]}
        employees={[
          { id: "103", name: "Ольга Миронова" },
          { id: "107", name: "Екатерина Орлова" },
        ]}
        onSlotClick={fn()}
        onAppointmentClick={fn()}
      />
    </div>
  ),
};
export const MessageHistory: Story = {
  render: () => (
    <div
      data-instruction-capture
      className="mx-auto flex w-full max-w-3xl flex-col gap-6 bg-background p-6"
    >
      <h1 className="text-2xl font-semibold">Анна Соколова · переписка</h1>
      <MessageTimeline messages={captureMessages} timeZone="Europe/Moscow" />
    </div>
  ),
};
