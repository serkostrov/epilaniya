import { api } from "@/lib/api";
import type { RecordData, Schema } from "@/lib/types";
import { referenceIds } from "@/features/records/reference-options";

export function strictLeadId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  try {
    referenceIds([value]);
    return true;
  } catch {
    return false;
  }
}
export function canReadVisitLeads(schema: Schema) {
  return (
    schema.modules.some((module) => module.handle === "leads") &&
    Boolean(schema.permissions.readableModules?.includes("leads"))
  );
}
export async function validateSelectedVisitLead(
  networkId: string,
  branchId: string,
  clientId: string,
  leadId: string,
  read: (path: string) => Promise<RecordData> = api,
) {
  if (![networkId, branchId, clientId, leadId].every(strictLeadId))
    throw new Error("Выберите клиента и сделку");
  const lead = await read(`/v1/records/leads/${leadId}?networkId=${networkId}`);
  if (
    lead.module !== "leads" ||
    lead.recordID !== leadId ||
    lead.network_id !== networkId ||
    lead.client_id !== clientId ||
    !Number.isSafeInteger(lead.revision) ||
    lead.revision < 1
  )
    throw new Error("Сделка не относится к клиенту записи");
  return lead;
}
export class VisitLeadSelection {
  private active = true;
  private pending = false;
  constructor(
    private networkId: string,
    private branchId: string,
    private clientId: string,
    private read?: (path: string) => Promise<RecordData>,
  ) {}
  stop() {
    this.active = false;
  }
  async choose(
    leadId: string,
  ): Promise<{ record: RecordData } | { ignored: true }> {
    if (!this.active || this.pending) return { ignored: true };
    this.pending = true;
    try {
      const record = await validateSelectedVisitLead(
        this.networkId,
        this.branchId,
        this.clientId,
        leadId,
        this.read,
      );
      return this.active ? { record } : { ignored: true };
    } catch (error) {
      if (!this.active) return { ignored: true };
      throw error;
    } finally {
      this.pending = false;
    }
  }
}
