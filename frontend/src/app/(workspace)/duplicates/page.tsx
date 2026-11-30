"use client";
import { RecordList } from "@/features/records/record-list";
export default function Page() {
  return (
    <RecordList
      definition={{
        module: "duplicate_cases",
        title: "Дубли клиентов",
        description: "",
        columns: ["client_ids", "state", "canonical_client_id", "reviewed_at"],
        statusField: "state",
        primaryAction: "WF-26",
      }}
    />
  );
}
