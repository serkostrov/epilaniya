import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Button } from "@/components/ui/button";
import { useValidationFocus } from "@/components/shared/use-validation-focus";
import type { ModuleDefinition } from "@/lib/types";
import { SchemaFields } from "@/features/commands/schema-fields";
import {
  buildRequest,
  requestToDraft,
  type FieldErrors,
} from "@/features/commands/schema-model";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { recordFormSchema } from "./record-editor";

const moduleDefinition: ModuleDefinition = {
  handle: "services",
  label: "Услуги",
  writeMode: "config",
  fields: [
    {
      name: "network_id",
      label: "Сеть",
      logical_type: "R:networks",
      read_only: true,
    },
    { name: "name", label: "Название", logical_type: "S", required: true },
    {
      name: "base_price_minor",
      label: "Базовая цена, ₽",
      logical_type: "M",
      required: true,
    },
    {
      name: "duration_minutes",
      label: "Длительность, минут",
      logical_type: "N",
      required: true,
    },
    {
      name: "active",
      label: "Доступна для записи",
      logical_type: "B",
      required: true,
    },
  ],
};
function RecordEditorStory() {
  const [schema] = useState(() => recordFormSchema(moduleDefinition, false));
  const [draft, setDraft] = useState(() =>
    requestToDraft(
      schema,
      {
        name: "Лазерная эпиляция",
        base_price_minor: "250000",
        duration_minutes: "30",
        active: true,
      },
      "Europe/Moscow",
      "CRUD",
    ),
  );
  const [errors, setErrors] = useState<FieldErrors>({});
  const formRef = useValidationFocus(errors);
  return (
    <form
      ref={formRef}
      className="mx-auto flex max-w-xl flex-col gap-6 p-6"
      onSubmit={(event) => {
        event.preventDefault();
        setErrors(buildRequest(schema, draft, "Europe/Moscow", "CRUD").errors);
      }}
    >
      <h1 className="text-2xl font-semibold">Добавить услугу</h1>
      <SchemaFields
        schema={schema}
        value={draft}
        onChange={setDraft}
        environment={{
          code: "CRUD",
          root: draft,
          timeZone: "Europe/Moscow",
          errors,
          Reference: (props) => (
            <NativeSelect
              value={props.value}
              onChange={(event) => props.onChange(event.target.value)}
              aria-label={props.label}
            >
              <NativeSelectOption value="">Выберите…</NativeSelectOption>
            </NativeSelect>
          ),
        }}
      />
      <Button type="submit">Проверить поля</Button>
    </form>
  );
}
const meta = {
  title: "Бизнес-формы/Справочник",
  component: RecordEditorStory,
  decorators: [
    (Story) => (
      <main>
        <Story />
      </main>
    ),
  ],
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof RecordEditorStory>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Service: Story = { name: "Услуга" };
