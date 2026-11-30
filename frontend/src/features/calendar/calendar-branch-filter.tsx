"use client";

import { recordLabel } from "@/lib/format";
import type { RecordData } from "@/lib/types";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

/** The journal always has one branch; the list contains only authorized branches. */
export function CalendarBranchFilter({
  branches,
  branchId,
  onChange,
}: {
  branches: RecordData[];
  branchId: string;
  onChange?: (branchId: string) => void;
}) {
  if (branches.length <= 1) return null;
  return (
    <div className="min-w-0">
      <Select value={branchId} onValueChange={onChange} disabled={!onChange}>
        <SelectTrigger
          size="sm"
          aria-label="Филиал журнала"
          className="min-w-36 max-w-64"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {branches.map((branch) => (
              <SelectItem key={branch.recordID} value={branch.recordID}>
                {recordLabel(branch)}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </div>
  );
}
