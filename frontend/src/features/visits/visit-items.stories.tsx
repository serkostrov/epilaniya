import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import type { RecordData } from "@/lib/types";
import { VisitItemsCards } from "./visit-items";

const items: RecordData[] = [
  {
    recordID: "demo-service-1",
    module: "visit_items",
    revision: 1,
    name_snapshot:
      "Комплексная процедура с длинным названием услуги и дополнительной зоной",
    quantity: 1,
    base_unit_price_minor: "550000",
    final_amount_minor: "499900",
    duration_minutes: 90,
  },
  {
    recordID: "demo-service-2",
    module: "visit_items",
    revision: 1,
    name_snapshot: "Консультация",
    quantity: 1,
    base_unit_price_minor: "0",
    final_amount_minor: "0",
    duration_minutes: 15,
  },
];

const meta = {
  title: "Журнал/Услуги записи",
  component: VisitItemsCards,
  decorators: [
    (Story) => (
      <section className="w-full max-w-[592px] p-4">
        <Story />
      </section>
    ),
  ],
  args: { items },
} satisfies Meta<typeof VisitItemsCards>;

export default meta;
type Story = StoryObj<typeof meta>;

export const KnownAmounts: Story = {};

export const UnknownFields: Story = {
  args: {
    items: [
      {
        ...items[0],
        quantity: null,
        duration_minutes: null,
        base_unit_price_minor: "550000",
        final_amount_minor: "499900",
      },
      {
        ...items[1],
        quantity: null,
        duration_minutes: null,
        base_unit_price_minor: null,
        final_amount_minor: null,
      },
    ],
  },
};

export const Narrow: Story = {
  decorators: [
    (Story) => (
      <div className="w-[320px] max-w-full">
        <Story />
      </div>
    ),
  ],
};
