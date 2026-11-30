import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { WORKFLOW_INPUT_SCHEMAS } from "../../../../modules/domain/contracts.mjs";
import type { JsonSchema } from "@/lib/types";
import { Button } from "@/components/ui/button";
import { useValidationFocus } from "@/components/shared/use-validation-focus";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import { SchemaFields, type ReferenceControlProps } from "./schema-fields";
import {
  buildRequest,
  requestToDraft,
  type Draft,
  type FieldErrors,
} from "./schema-model";
import { initialRequest } from "./catalog";

const schemas = WORKFLOW_INPUT_SCHEMAS as unknown as Record<string, JsonSchema>;
function StoryReference({
  value,
  onChange,
  label,
  id,
  disabled,
  invalid,
}: ReferenceControlProps) {
  return (
    <NativeSelect
      id={id}
      aria-label={label}
      aria-invalid={invalid}
      disabled={disabled}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      <NativeSelectOption value="">Выберите…</NativeSelectOption>
      <NativeSelectOption value="1">
        Тестовый вариант: {label.toLowerCase()}
      </NativeSelectOption>
      <NativeSelectOption value="2">
        Второй вариант: {label.toLowerCase()}
      </NativeSelectOption>
    </NativeSelect>
  );
}
function CommandFormStory({
  code,
  initial = {},
}: {
  code: string;
  initial?: Draft;
}) {
  const schema = schemas[code],
    [draft, setDraft] = useState(() =>
      requestToDraft(
        schema,
        initialRequest(code, "1", "1", initial),
        "Europe/Moscow",
        code,
      ),
    );
  const [errors, setErrors] = useState<FieldErrors>({}),
    [valid, setValid] = useState(false);
  const formRef = useValidationFocus(errors);
  return (
    <form
      ref={formRef}
      className="mx-auto flex max-w-xl flex-col gap-6 p-6"
      onSubmit={(event) => {
        event.preventDefault();
        const result = buildRequest(schema, draft, "Europe/Moscow", code);
        setErrors(result.errors);
        setValid(!Object.keys(result.errors).length);
      }}
    >
      <h1 className="text-2xl font-semibold">{schema.title}</h1>
      <SchemaFields
        schema={schema}
        value={draft}
        onChange={setDraft}
        layout="primary"
        environment={{
          code,
          root: draft,
          timeZone: "Europe/Moscow",
          errors,
          Reference: StoryReference,
        }}
      />
      <Button type="submit">Проверить форму</Button>
      {valid ? (
        <Alert>
          <AlertTitle>Форма заполнена корректно</AlertTitle>
          <AlertDescription>
            В Storybook запрос не отправляется.
          </AlertDescription>
        </Alert>
      ) : null}
    </form>
  );
}
const meta = {
  title: "Бизнес-формы/Действия",
  component: CommandFormStory,
  decorators: [
    (Story) => (
      <main>
        <Story />
      </main>
    ),
  ],
  parameters: { layout: "fullscreen" },
  args: { code: "WF-01" },
} satisfies Meta<typeof CommandFormStory>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Client: Story = { name: "Новый клиент" };
export const Visit: Story = {
  name: "Запись на услугу",
  args: { code: "WF-04" },
};
export const Sale: Story = { name: "Продажа", args: { code: "WF-08" } };
export const Payment: Story = {
  name: "Оплата",
  args: { code: "WF-09", initial: { amountMinor: "125050" } },
};
export const Attendance: Story = {
  name: "Табель",
  args: { code: "WF-22", initial: { mode: "record_attendance" } },
};
export const PolicyComparison: Story = {
  name: "Сравнение правил",
  args: { code: "WF-25", initial: { mode: "preview", family: "accounting" } },
};
