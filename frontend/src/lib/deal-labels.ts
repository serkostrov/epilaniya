import type { Schema } from "./types";

const forms: Record<string, string> = {
  заявка: "сделка",
  заявки: "сделки",
  заявке: "сделке",
  заявку: "сделку",
  заявкой: "сделкой",
  заявкою: "сделкою",
  заявкам: "сделкам",
  заявками: "сделками",
  заявках: "сделках",
  заявок: "сделок",
};

/** Presentation only: never apply to record values or protocol identifiers. */
export function dealLabel(label: string): string {
  return label
    .replace(
      /(^|[^А-Яа-яЁё])(заявками|заявках|заявкам|заявкой|заявкою|заявка|заявки|заявке|заявку|заявок)(?=$|[^А-Яа-яЁё])/gi,
      (_match, prefix: string, word: string) => {
        const next = forms[word.toLowerCase()];
        return (
          prefix +
          (word === word.toUpperCase()
            ? next.toUpperCase()
            : word[0] === word[0].toUpperCase()
              ? next[0].toUpperCase() + next.slice(1)
              : next)
        );
      },
    )
    .replace(
      /(^|[^А-Яа-яЁё])([Сс]) (?=сделк[а-яё]*(?:$|[^А-Яа-яЁё]))/gi,
      "$1$2о ",
    );
}

export function dealSchemaLabels(schema: Schema): Schema {
  return {
    ...schema,
    modules: schema.modules.map((module) => ({
      ...module,
      label: dealLabel(module.label),
      fields: module.fields.map((field) => ({
        ...field,
        label: dealLabel(field.label),
      })),
    })),
    workflows: schema.workflows.map((workflow) => ({
      ...workflow,
      title: dealLabel(workflow.title),
    })),
  };
}
