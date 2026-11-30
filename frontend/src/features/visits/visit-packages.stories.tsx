import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import type { ClientPackageRow } from "@/features/pages/client-packages-model";
import { VisitPackageCards } from "./visit-packages";

const base: ClientPackageRow = {
  recordID: "demo-package-active",
  module: "client-package-view",
  revision: 1,
  title: "Комплексный абонемент: процедуры для нескольких зон",
  number: "ДЕМО-1001",
  purchaseDate: "2026-09-01",
  purchaseBranch: "Демонстрационный филиал",
  expiry: "2026-12-01",
  expiryPending: "",
  state: "active",
  status: "Активен",
  balances: [
    { label: "Руки полностью, подмышки", quantity: "4" },
    { label: "Ноги полностью", quantity: "2" },
  ],
  balancesUnavailable: false,
  sourceBalance: false,
};

const meta = {
  title: "Журнал/Абонементы в записи",
  component: VisitPackageCards,
  decorators: [
    (Story) => (
      <div className="w-full max-w-[650px] p-4">
        <Story />
      </div>
    ),
  ],
  args: {
    timeZone: "Europe/Moscow",
    rows: [
      base,
      {
        ...base,
        recordID: "demo-package-frozen",
        title: "Абонемент на консультации",
        number: "ДЕМО-1002",
        state: "frozen",
        status: "Заморожен",
        balances: [{ label: "Консультация", quantity: "3" }],
      },
      {
        ...base,
        recordID: "demo-package-source",
        title: "Абонемент из истории",
        number: "ДЕМО-1003",
        state: "pending_source",
        status: "Требует уточнения",
        expiry: null,
        expiryPending: "Срок уточняется",
        sourceBalance: true,
      },
    ],
  },
} satisfies Meta<typeof VisitPackageCards>;
export default meta;
type Story = StoryObj<typeof meta>;
export const StatesAndPools: Story = {};
export const Narrow: Story = {
  decorators: [
    (Story) => (
      <div className="w-[358px] max-w-full">
        <Story />
      </div>
    ),
  ],
};
export const BalancesRestricted: Story = {
  args: { rows: [{ ...base, balances: [], balancesUnavailable: true }] },
};
