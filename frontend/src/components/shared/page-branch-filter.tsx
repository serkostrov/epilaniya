"use client";

import { useId } from "react";
import { recordLabel } from "@/lib/format";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { cn } from "@/lib/utils";

/** A page-owned branch scope, kept separate from the global app shell. */
export function PageBranchFilter({
  className,
  showForSingleBranch = false,
}: {
  className?: string;
  showForSingleBranch?: boolean;
}) {
  const { branches, branchId, setBranchId } = useWorkspace();
  const id = useId();

  if (branches.length === 0 || (branches.length === 1 && !showForSingleBranch))
    return null;

  return (
    <div className={cn("flex items-center gap-2", className)}>
      <label
        htmlFor={id}
        className="shrink-0 text-xs font-medium text-muted-foreground"
      >
        Филиал
      </label>
      <NativeSelect
        id={id}
        name="branch"
        size="sm"
        className="min-w-0 flex-1"
        value={branchId}
        disabled={!setBranchId}
        onChange={(event) => setBranchId?.(event.target.value)}
      >
        <NativeSelectOption value="">Все филиалы</NativeSelectOption>
        {branches.map((branch) => (
          <NativeSelectOption key={branch.recordID} value={branch.recordID}>
            {recordLabel(branch)}
          </NativeSelectOption>
        ))}
      </NativeSelect>
    </div>
  );
}
