import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { Button } from "@/components/ui/button";
import { PageHeader } from "@/components/shared/page-header";
import { EmptyState } from "@/components/shared/async-state";
import { AppShell } from "./app-shell";

const meta = {
  title: "Оболочка/Рабочее пространство",
  component: AppShell,
  args: {
    pathname: "/calendar",
    identity: { userId: "demo-1", name: "Анна Примерова" },
    children: (
      <>
        <PageHeader title="Журнал">
          <Button>Создать запись</Button>
        </PageHeader>
        <EmptyState
          title="Демонстрационное пространство"
          description="Здесь представлены вымышленные данные для проверки оболочки."
        />
      </>
    ),
  },
} satisfies Meta<typeof AppShell>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Desktop: Story = {};
export const Collapsed: Story = {
  args: { identity: { userId: "demo-collapsed", name: "Анна Примерова" } },
  play: async ({ canvasElement }) => {
    canvasElement
      .querySelector<HTMLButtonElement>('button[aria-label="Свернуть меню"]')
      ?.click();
  },
};
export const WideLeads: Story = {
  args: {
    pathname: "/leads",
    identity: { userId: "demo-leads", name: "Анна Примерова" },
    children: <PageHeader title="Сделки" />,
  },
};
export const LimitedNavigation: Story = {
  args: { pathname: "/clients", allowedModules: ["clients", "visits"] },
};
export const Mobile: Story = {
  globals: { viewport: { value: "mobile1", isRotated: false } },
};
