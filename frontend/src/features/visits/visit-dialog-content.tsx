"use client";

import type { ComponentProps } from "react";
import {
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";

type Props = ComponentProps<typeof DialogContent> & { title: string };

/** Shared card frame for a visit and its source record. */
export function VisitDialogContent({ title, children, ...props }: Props) {
  return (
    <DialogContent
      scrollMode="custom"
      aria-describedby={undefined}
      className="flex h-[calc(100dvh-1rem)] max-h-[960px] w-[96vw] max-w-[1440px] flex-col gap-0 overflow-hidden p-0 sm:h-[92dvh] sm:max-w-[1440px]"
      {...props}
    >
      <DialogHeader className="shrink-0 border-b px-4 py-4 pr-14 sm:px-6 sm:py-5">
        <DialogTitle className="text-xl font-semibold">{title}</DialogTitle>
      </DialogHeader>
      {children}
    </DialogContent>
  );
}
