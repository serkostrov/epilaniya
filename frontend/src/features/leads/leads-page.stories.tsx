import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { LeadsBoard, type LeadBoardColumn } from "./lead-board";
import type { RecordData } from "@/lib/types";
import type { LeadBoardTransition } from "./lead-board";

const lead = (values: Record<string, unknown>): RecordData => ({
  recordID: String(values.recordID ?? "demo-lead"),
  module: "leads",
  revision: 1,
  ...values,
});

const columns: LeadBoardColumn[] = [
  {
    stage: lead({ recordID: "stage-new", name: "Новая", sort_order: "10" }),
    records: [
      lead({
        recordID: "1001",
        stage_id: "stage-new",
        client_id: "client-101",
        source_id: "source-site",
        responsible_employee_id: "employee-1",
        next_contact_at: "2026-09-12T10:00:00.000Z",
      }),
      lead({
        recordID: "1002",
        stage_id: "stage-new",
        client_id: "client-102",
        source_id: "source-phone",
        responsible_employee_id: "employee-2",
      }),
    ],
    total: 2,
    offset: 0,
    limit: 20,
    onPageChange: () => undefined,
  },
  {
    stage: lead({
      recordID: "stage-contact",
      name: "Связались",
      sort_order: "20",
    }),
    records: [
      lead({
        recordID: "1003",
        stage_id: "stage-contact",
        client_id: "client-103",
        source_id: "source-social",
        responsible_employee_id: "employee-1",
        preferred_service_id: "service-1",
      }),
    ],
    total: 1,
    offset: 0,
    limit: 20,
    onPageChange: () => undefined,
  },
  {
    stage: lead({ recordID: "stage-visit", name: "Записан", sort_order: "30" }),
    records: [],
    total: 0,
    offset: 0,
    limit: 20,
    onPageChange: () => undefined,
  },
];

const meta = {
  title: "Leads/Воронка",
  component: LeadsBoard,
  parameters: { layout: "fullscreen" },
  decorators: [
    (Story) => (
      <div className="h-[720px] min-h-0">
        <Story />
      </div>
    ),
  ],
  args: {
    columns,
    timeZone: "Europe/Moscow",
    labels: (item) => ({
      client: `Демо клиент ${String(item.client_id).slice(-3)}`,
      owner: item.responsible_employee_id === "employee-1" ? "Анна" : "Илья",
      source: item.source_id === "source-site" ? "Сайт" : "Телефон",
      service: item.preferred_service_id ? "Лазерная эпиляция" : undefined,
      branch: "Центр",
    }),
    canDropLead: (item, targetStageId) =>
      item.recordID === "1001" && targetStageId === "stage-contact"
        ? (lead({
            recordID: "transition-1",
            to_state_id: "stage-contact",
            action_code: "WF-03",
          }) as LeadBoardTransition)
        : undefined,
    onSelect: () => undefined,
    onDrop: () => undefined,
  },
} satisfies Meta<typeof LeadsBoard>;

export default meta;
type Story = StoryObj<typeof meta>;

export const Board: Story = {};

const emptyColumn: LeadBoardColumn = {
  stage: lead({ recordID: "stage-empty", name: "Новая", sort_order: "10" }),
  records: [],
  total: 0,
  offset: 0,
  limit: 20,
  onPageChange: () => undefined,
};

export const Empty: Story = {
  name: "Empty column",
  args: { columns: [emptyColumn] },
};

export const Loading: Story = {
  name: "Loading column",
  args: {
    columns: [{ ...emptyColumn, loading: true }],
  },
};

export const Error: Story = {
  name: "Error column",
  args: {
    columns: [
      {
        ...emptyColumn,
        error: "Не удалось загрузить сделки",
        onRetry: () => undefined,
      },
    ],
  },
};
