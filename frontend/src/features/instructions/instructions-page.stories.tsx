import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { InstructionsPage } from "./instructions-page";

const meta = {
  id: "instructions-guide",
  title: "Инструкции/Справка",
  component: InstructionsPage,
  decorators: [
    (Story) => (
      <main className="mx-auto max-w-6xl p-6">
        <Story />
      </main>
    ),
  ],
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof InstructionsPage>;
export default meta;
type Story = StoryObj<typeof meta>;

export const NewVisit: Story = {};
export const MoveVisit: Story = { args: { guide: "edit-visit" } };
export const VisitStatus: Story = { args: { guide: "visit-status" } };
export const Clients: Story = { args: { guide: "clients" } };
export const Messages: Story = { args: { guide: "messages" } };
export const CardPayment: Story = { args: { guide: "card-payment" } };
export const CashPayment: Story = { args: { guide: "cash-payment" } };
export const PackagePayment: Story = { args: { guide: "package-payment" } };
export const EmployeeSchedule: Story = { args: { guide: "employee-schedule" } };
export const Mobile: Story = {
  globals: { viewport: { value: "mobile1", isRotated: false } },
};
