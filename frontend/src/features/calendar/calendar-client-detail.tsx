"use client";

import dynamic from "next/dynamic";
import { useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { LoadingState } from "@/components/shared/async-state";

const ClientWorkspaceContent = dynamic(
  () =>
    import("@/features/pages/client-workspace").then(
      (module) => module.ClientWorkspaceContent,
    ),
  { ssr: false, loading: () => <LoadingState /> },
);

export function CalendarClientDetail({
  clientId,
  currentLeadId,
  onClientRelinked,
  onClose,
  onRefresh,
  onBack,
  backLabel,
  onReturnFocus,
}: {
  clientId: string;
  currentLeadId?: string;
  onClientRelinked?: (clientId: string) => void;
  onClose: () => void;
  onRefresh?: () => void;
  onBack?: () => void;
  backLabel?: string;
  onReturnFocus?: () => void;
}) {
  const [linkLocked, setLinkLocked] = useState(false);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !linkLocked) onClose();
      }}
    >
      <DialogContent
        showCloseButton={!linkLocked}
        onEscapeKeyDown={(event) => {
          if (linkLocked) event.preventDefault();
        }}
        onInteractOutside={(event) => {
          if (linkLocked) event.preventDefault();
        }}
        scrollMode="custom"
        aria-describedby={undefined}
        onCloseAutoFocus={
          onReturnFocus
            ? (event) => {
                event.preventDefault();
                onReturnFocus();
              }
            : undefined
        }
        className="client-card-dialog flex h-[calc(100dvh-1rem)] max-h-[960px] w-[calc(100vw-1rem)] max-w-[1440px] flex-col gap-0 overflow-hidden p-0 sm:h-[min(92dvh,960px)] sm:w-[94vw] sm:max-w-[1440px]"
      >
        <DialogHeader className="shrink-0 border-b px-4 py-4 pr-14 sm:px-6">
          <DialogTitle>Карточка клиента</DialogTitle>
        </DialogHeader>
        <div
          data-slot="client-dialog-body"
          className="min-h-0 min-w-0 flex-1 overflow-hidden p-3 pb-[max(1rem,env(safe-area-inset-bottom))] sm:p-5"
        >
          <ClientWorkspaceContent
            clientId={clientId}
            currentLeadId={currentLeadId}
            onClientRelinked={onClientRelinked}
            onRelinkLockChange={setLinkLocked}
            onUpdated={onRefresh}
            onBack={onBack}
            backLabel={backLabel}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}
