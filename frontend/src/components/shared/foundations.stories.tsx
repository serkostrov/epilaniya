import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { PageHeader } from "./page-header";
import { StatusBadge } from "./status-badge";

const meta = {
  title: "Основы/Палитра и элементы",
  parameters: { layout: "padded" },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

export const Palette: Story = {
  render: () => (
    <main className="story-container">
      <PageHeader
        title="Эпилания — визуальная система"
        description="Демонстрационные компоненты. Имена и данные в Storybook вымышлены."
      />
      <div className="flex flex-col gap-8">
        <div className="flex flex-wrap gap-4">
          {[
            "primary",
            "accent",
            "rose-soft",
            "success-soft",
            "warning-soft",
            "danger-soft",
          ].map((token) => (
            <div key={token} className="flex flex-col gap-2">
              <div
                className="h-20 w-32 rounded-xl border"
                style={{ background: `var(--${token})` }}
              />
              <span className="text-sm">{token}</span>
            </div>
          ))}
        </div>
        <div className="flex flex-wrap gap-3">
          <Button>
            <Plus data-icon="inline-start" aria-hidden="true" />
            Создать запись
          </Button>
          <Button variant="outline">Изменить</Button>
          <Button variant="secondary">Сохранить черновик</Button>
          <Button variant="ghost">Отмена</Button>
          <Button variant="destructive">Отменить запись</Button>
          <Button disabled>Сохранение…</Button>
        </div>
        <div className="flex flex-wrap gap-3">
          <StatusBadge tone="info" label="Запланирован" />
          <StatusBadge tone="success" label="Подтверждён" />
          <StatusBadge tone="warning" label="Ожидает оплаты" />
          <StatusBadge tone="danger" label="Отменён" />
          <StatusBadge label="Черновик" />
        </div>
        <FieldGroup className="max-w-sm">
          <Field>
            <FieldLabel htmlFor="story-name">Имя клиента</FieldLabel>
            <Input
              id="story-name"
              name="name"
              autoComplete="off"
              placeholder="Например, Анна…"
            />
          </Field>
        </FieldGroup>
      </div>
    </main>
  ),
};
