import type { Intent } from "./intent";

export type ContextCommandIntent = Intent & { contextKey?: string };

/** Keep one WF-01 storage slot while binding an embedded creation to its origin. */
export function commandIntentInContext(
  intent: ContextCommandIntent | null,
  contextKey?: string,
) {
  if (!intent || intent.state === "rejected") return intent;
  if (intent.contextKey !== contextKey)
    throw new Error(
      "Сохранена операция из другой формы. Вернитесь к исходной форме и проверьте её результат.",
    );
  return intent;
}

export function withCommandIntentContext(
  intent: Intent,
  contextKey?: string,
): ContextCommandIntent {
  return { ...intent, ...(contextKey ? { contextKey } : {}) };
}
