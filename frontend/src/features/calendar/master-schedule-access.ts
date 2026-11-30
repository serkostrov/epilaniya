import type { Schema } from "@/lib/types";

/** Presentation switch only; the domain API enforces the actual schedule scope. */
export function isMasterScheduleOnly(schema: Schema) {
  const readable = schema.permissions.readableModules;
  return !schema.actor.superuser &&
    schema.actor.roles.includes("epilaniya-master") &&
    Array.isArray(readable) &&
    readable.length === 0;
}
