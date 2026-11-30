import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Button } from "@/components/ui/button";
import { VisitCommentField } from "./visit-comment";
const meta = {
  title: "Журнал/Комментарий записи",
  component: VisitCommentField,
  decorators: [
    (Story) => (
      <div className="w-[240px] max-w-full p-3">
        <Story />
      </div>
    ),
  ],
  args: {
    note: "Демонстрационный комментарий к записи. Уточнить удобное время следующего визита.",
    onChange: () => undefined,
    onSave: () => undefined,
  },
} satisfies Meta<typeof VisitCommentField>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Editable: Story = {
  render: function EditableComment(args) {
    const [note, setNote] = useState(args.note);
    return <VisitCommentField {...args} note={note} onChange={setNote} />;
  },
};
export const Empty: Story = { args: { note: "" } };
export const UnknownResult: Story = {
  args: {
    error: "Сервер временно недоступен",
    textareaDisabled: true,
    saveLabel: "Повторить сохранение",
  },
};
export const VersionConflict: Story = {
  args: {
    error: "Запись изменилась",
    recovery: <Button variant="outline">Перечитать запись</Button>,
  },
};
