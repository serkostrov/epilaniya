import { useState } from "react";
import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { BookingMapFields } from "./booking-map-fields";

const initial = JSON.stringify(
  {
    widget: {
      published: false,
      branchIds: ["10", "11"],
      serviceIds: ["20"],
      maps: {
        "10": "https://yandex.ru/map-widget/v1/-/TEST_POINT",
      },
      mapPoints: { "10": "37.62007, 55.75363" },
    },
  },
  null,
  2,
);

function BookingMapStory() {
  const [value, setValue] = useState(initial);
  return (
    <main className="mx-auto flex max-w-2xl flex-col gap-6 p-6">
      <h1 className="text-2xl font-semibold">Карты онлайн-записи</h1>
      <BookingMapFields
        value={value}
        branches={[
          {
            recordID: "10",
            module: "branches",
            revision: 1,
            name: "TEST — филиал А",
          },
          {
            recordID: "11",
            module: "branches",
            revision: 1,
            name: "TEST — филиал Б",
          },
        ]}
        disabled={false}
        onChange={setValue}
      />
      <pre className="overflow-auto rounded-md border p-4 text-xs">{value}</pre>
    </main>
  );
}

const meta = {
  title: "Бизнес-формы/Карты онлайн-записи",
  component: BookingMapStory,
  parameters: { layout: "fullscreen" },
} satisfies Meta<typeof BookingMapStory>;
export default meta;
type Story = StoryObj<typeof meta>;
export const TwoBranches: Story = { name: "Два филиала" };
