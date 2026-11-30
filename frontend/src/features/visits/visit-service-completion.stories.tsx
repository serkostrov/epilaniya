import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { fn } from "storybook/test";
import { VisitItemsCards, VisitServiceLineState } from "./visit-items";
import type { RecordData } from "@/lib/types";
import type { ServiceCompletionLine } from "@/features/finance/visit-payment-context";
import { VisitServiceCompletionView } from "./visit-service-completion";

const meta = {
  component: VisitServiceCompletionView,
  args: {
    ready: true,
    pending: false,
    unknown: false,
    disabled: false,
    error: "",
    loadError: false,
    onSubmit: fn(),
  },
} satisfies Meta<typeof VisitServiceCompletionView>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Ready: Story = {
  args: {
    completion: {
      canComplete: true,
      completed: false,
      blockedReason: null,
      lines: [],
    },
  },
};
export const SaleRequired: Story = {
  args: {
    completion: {
      canComplete: false,
      completed: false,
      blockedReason: "Сначала оформите продажу обычной услуги",
      lines: [],
    },
  },
};
export const Unknown: Story = {
  args: {
    unknown: true,
    error: "Не удалось подтвердить результат",
    completion: null,
  },
};
export const Completed: Story = {
  args: {
    completion: {
      canComplete: false,
      completed: true,
      blockedReason: null,
      lines: [],
    },
  },
};

const mixedLines: ServiceCompletionLine[] = [
  {
    visitItemId: "11",
    serviceId: "21",
    kind: "procedure",
    state: "pending",
    requiredQuantity: "1.0000",
    deliveredQuantity: "0.0000",
  },
  {
    visitItemId: "12",
    serviceId: "22",
    kind: "unassigned",
    state: "pending",
    requiredQuantity: "1.0000",
    deliveredQuantity: "0.0000",
  },
];
const mixedItems = [
  {
    module: "visit_items",
    recordID: "11",
    revision: 1,
    name_snapshot: "Услуга по абонементу",
    quantity: "1",
    base_unit_price_minor: "50000",
    final_amount_minor: "50000",
    duration_minutes: 30,
  },
  {
    module: "visit_items",
    recordID: "12",
    revision: 1,
    name_snapshot: "Обычная услуга",
    quantity: "1",
    base_unit_price_minor: "50000",
    final_amount_minor: "50000",
    duration_minutes: 30,
  },
] as RecordData[];
export const MixedBeforeSale: Story = {
  render: (args) => (
    <div className="flex max-w-xl flex-col gap-3">
      <VisitItemsCards
        items={mixedItems}
        renderPackage={(item) => {
          const line = mixedLines.find(
            (row) => row.visitItemId === item.recordID,
          );
          return line ? <VisitServiceLineState line={line} /> : null;
        }}
      />
      <VisitServiceCompletionView
        {...args}
        completion={{
          canComplete: false,
          completed: false,
          blockedReason: "Сначала оформите продажу обычной услуги",
          lines: mixedLines,
        }}
      />
    </div>
  ),
};

const completedMixedLines = mixedLines.map<ServiceCompletionLine>((line) => ({
  ...line,
  kind: line.kind === "unassigned" ? "sale" : line.kind,
  state: "delivered",
  deliveredQuantity: line.requiredQuantity,
}));
export const MixedCompleted: Story = {
  render: (args) => (
    <div className="flex max-w-xl flex-col gap-3">
      <VisitItemsCards
        items={mixedItems}
        renderPackage={(item) => {
          const line = completedMixedLines.find(
            (row) => row.visitItemId === item.recordID,
          );
          return line ? <VisitServiceLineState line={line} /> : null;
        }}
      />
      <VisitServiceCompletionView
        {...args}
        completion={{
          canComplete: false,
          completed: true,
          blockedReason: null,
          lines: completedMixedLines,
        }}
      />
    </div>
  ),
};
