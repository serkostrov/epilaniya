import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { VisitPackageCards } from "./visit-packages";
const meta = {
  title: "Журнал/Сертификаты записи",
  component: VisitPackageCards,
  decorators: [
    (Story) => (
      <div className="w-[320px] max-w-full p-3">
        <Story />
      </div>
    ),
  ],
  args: {
    timeZone: "Europe/Moscow",
    rows: [
      {
        recordID: "demo-certificate",
        module: "client-package-view",
        revision: 1,
        title: "Подарочный сертификат",
        number: "ДЕМО-С1001",
        purchaseDate: "2026-09-01",
        purchaseBranch: "",
        expiry: "2026-12-01",
        expiryPending: "",
        status: "Активен",
        state: "active",
        balances: [{ label: "Номинал", amountMinor: "125000" }],
        balancesUnavailable: false,
        sourceBalance: false,
      },
    ],
  },
} satisfies Meta<typeof VisitPackageCards>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Active: Story = {};
export const ReadRestricted: Story = {
  args: {
    rows: [{ ...meta.args.rows[0], balances: [], balancesUnavailable: true }],
  },
};
