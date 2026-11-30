import type { FilterField } from "@/components/shared/filter-bar";

export const clientVisitFilterFields: FilterField[] = [
  {
    id: "visitHistory",
    type: "select",
    label: "Записывались, ни разу не пришли",
    className: "min-w-[min(100%,300px)]! max-w-[360px]! flex-[1_1_300px]!",
    options: [
      { value: "", label: "Все клиенты" },
      { value: "no_show", label: "Были неявки, посещений нет" },
      { value: "booked", label: "Были записи, посещений нет" },
    ],
  },
  { id: "withoutFuture", type: "switch", label: "Без будущей записи" },
];
