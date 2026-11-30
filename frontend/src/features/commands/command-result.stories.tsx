import type { Meta, StoryObj } from "@storybook/nextjs-vite";
import { CommandResult } from "./command-result";

const meta = {
  title: "Бизнес-формы/Результат действия",
  component: CommandResult,
  decorators: [
    (Story) => (
      <main className="mx-auto max-w-2xl">
        <h1 className="mb-6 text-2xl font-semibold">Результат действия</h1>
        <Story />
      </main>
    ),
  ],
  parameters: { layout: "padded" },
  args: {
    code: "WF-28",
    request: { networkId: "1" },
    onContinue: () => undefined,
    outcome: {
      ok: true,
      operationId: "101",
      result: {
        run: { recordID: "102", state: "succeeded" },
        report: {
          ok: true,
          issues: [],
          cash_balances: [{ name: "Учебная касса", balance_minor: "245000" }],
          checked_at: "2026-09-11T12:00:00Z",
        },
        tasks: [],
      },
    },
  },
} satisfies Meta<typeof CommandResult>;
export default meta;
type Story = StoryObj<typeof meta>;
export const Reconciliation: Story = { name: "Сверка без расхождений" };
export const Discrepancies: Story = {
  name: "Найдены расхождения",
  args: {
    outcome: {
      ok: true,
      operationId: "103",
      result: {
        report: {
          ok: false,
          issues: [
            {
              code: "RECEIVABLE_BALANCE_MISMATCH",
              entity: "receivables",
              message: "Остаток обязательства не совпадает с зачётами оплаты",
              expected: "120000",
              actual: "115000",
            },
          ],
          cash_balances: [],
        },
        tasks: [{ name: "Проверить расчёт клиента" }],
      },
    },
  },
};
export const PolicyPreview: Story = {
  name: "Сравнение перед применением",
  args: {
    code: "WF-25",
    request: { networkId: "1", mode: "preview" },
    outcome: {
      ok: true,
      operationId: "104",
      result: {
        run: {
          recordID: "105",
          source_watermark: "storybook-preview-proof",
          state: "succeeded",
        },
        difference: {
          revenue_minor: {
            before: "1000000",
            after: "1050000",
            delta: "50000",
          },
          expense_minor: { before: "500000", after: "500000", delta: "0" },
        },
      },
    },
  },
};
