import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import type { RecordData } from "@/lib/types";
import {
  VisitClientSummaryCard,
  UnlinkedVisitClientCard,
} from "./visit-client-summary";

const client: RecordData = {
  recordID: "30",
  module: "clients",
  revision: 1,
  network_id: "1",
  full_name: "Демонстрационный клиент с длинным именем",
  birth_date: "1990-01-02",
  bonus_balance_minor: "12345",
  note: "Предпочитает запись в первой половине дня.\nПовторная консультация перед процедурой.",
};
const contacts: RecordData[] = [
  {
    recordID: "100",
    module: "client_contacts",
    revision: 1,
    network_id: "1",
    client_id: "30",
    active: true,
    kind: "phone",
    is_primary: true,
    normalized_value: "+15555550101",
    raw_value: "+1 (555) 555-0101",
  },
  {
    recordID: "101",
    module: "client_contacts",
    revision: 1,
    network_id: "1",
    client_id: "30",
    active: true,
    kind: "email",
    normalized_value: "long-demonstration-address@example.invalid",
    raw_value: "long-demonstration-address@example.invalid",
  },
];
const metrics: RecordData = {
  recordID: "200",
  module: "client_metrics",
  revision: 1,
  network_id: "1",
  client_id: "30",
  visits_count: 12,
  no_show_count: 1,
  last_visit_at: "2026-09-01T09:00:00Z",
  sold_minor: "4500000",
  paid_minor: "4400000",
  outstanding_minor: "100000",
  unallocated_credit_minor: "0",
  data_as_of: "2026-09-30T09:00:00Z",
};
const meta = {
  title: "Журнал/Клиент записи",
  component: VisitClientSummaryCard,
  decorators: [
    (Story) => (
      <div className="w-[320px] max-w-full p-2">
        <Story />
      </div>
    ),
  ],
  args: {
    clientId: "30",
    networkId: "1",
    timeZone: "Europe/Moscow",
    client: { value: client },
    contacts: { value: contacts },
    metrics: { value: metrics },
    onClientOpen: () => undefined,
  },
} satisfies Meta<typeof VisitClientSummaryCard>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Populated: Story = {};
export const ConfirmedSourceClient: Story = {
  args: { sourceClient: { onLink: () => undefined } },
};
export const UnlinkedSourceClient: Story = {
  render: () => (
    <div className="w-[320px] max-w-full p-2">
      <UnlinkedVisitClientCard
        record={{
          recordID: "400",
          module: "visits",
          revision: 1,
          client_name_snapshot: "Клиент исходной записи",
        }}
        block={{
          value: { kind: "unlinked", snapshot: "Клиент исходной записи" },
        }}
      />
    </div>
  ),
};
export const UnknownValues: Story = {
  args: {
    client: {
      value: {
        ...client,
        full_name: "",
        birth_date: undefined,
        bonus_balance_minor: undefined,
        note: "",
      },
    },
    contacts: { value: [] },
    metrics: { value: null },
  },
};
export const Loading: Story = {
  args: {
    client: { state: "loading" },
    contacts: { state: "loading" },
    metrics: { state: "loading" },
  },
};
export const ContactsFailure: Story = {
  args: {
    contacts: { error: "Не удалось загрузить данные.", retry: () => undefined },
  },
};
export const MetricsFailure: Story = {
  args: {
    metrics: { error: "Не удалось загрузить данные.", retry: () => undefined },
  },
};
export const NoAccess: Story = {
  args: {
    client: { state: "denied" },
    contacts: { state: "denied" },
    metrics: { state: "denied" },
  },
};
export const Mobile390: Story = {
  decorators: [
    (Story) => (
      <div className="w-[390px] max-w-full p-4">
        <Story />
      </div>
    ),
  ],
};
