"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import useSWR from "swr";
import type { RecordData } from "@/lib/types";
import { fetcher } from "@/lib/api";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { ErrorState, LoadingState } from "@/components/shared/async-state";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  clientPackageSaleInitial,
  type ClientPackageSaleContext,
  type ClientTemplateKind,
} from "./client-package-sale-model";

const CommandDialog = dynamic(
  () =>
    import("@/features/commands/command-dialog").then(
      (module) => module.CommandDialog,
    ),
  { ssr: false },
);

export type PackageSaleDialogProps = {
  clientId: string;
  kind?: ClientTemplateKind;
  onClose: () => void;
  onSuccess: () => void;
};

/** The generic WF-08 session retains its original request, context and operation key. */
export function PackageSaleDialog({
  clientId,
  kind = "package",
  onClose,
  onSuccess,
}: PackageSaleDialogProps) {
  const { identity, networkId, branchId, schema } = useWorkspace();
  const context: ClientPackageSaleContext = {
    userId: identity.userId,
    networkId,
    branchId,
    clientId,
    kind,
  };
  const scope = JSON.stringify([context, schema.actor, schema.permissions]);
  if (!schema.permissions.actions.includes("WF-08")) return null;
  return (
    <ScopedPackageSaleDialog
      key={scope}
      context={context}
      scope={scope}
      onClose={onClose}
      onSuccess={onSuccess}
    />
  );
}

function ScopedPackageSaleDialog({
  context,
  scope,
  onClose,
  onSuccess,
}: {
  context: ClientPackageSaleContext;
  scope: string;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const title =
    context.kind === "package" ? "Продать абонемент" : "Продать сертификат";
  const result = useSWR<RecordData>(
    ["client-package-sale-client", scope],
    () =>
      fetcher<RecordData>(
        `/v1/records/clients/${encodeURIComponent(context.clientId)}?networkId=${encodeURIComponent(context.networkId)}`,
      ),
    {
      keepPreviousData: false,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
    },
  );
  if (result.data)
    return (
      <ReadyPackageSaleDialog
        key={scope}
        client={result.data}
        context={context}
        scope={scope}
        title={title}
        onClose={onClose}
        onSuccess={onSuccess}
      />
    );
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {result.error ? (
          <ErrorState
            error={result.error.message}
            onRetry={() => void result.mutate()}
          />
        ) : (
          <LoadingState />
        )}
      </DialogContent>
    </Dialog>
  );
}

function ReadyPackageSaleDialog({
  client,
  context,
  scope,
  title,
  onClose,
  onSuccess,
}: {
  client: RecordData;
  context: ClientPackageSaleContext;
  scope: string;
  title: string;
  onClose: () => void;
  onSuccess: () => void;
}) {
  // A revalidation must not replace an edited draft with a fresh personal discount.
  const [starting] = useState(() => {
    try {
      return { initial: clientPackageSaleInitial(client, context), error: "" };
    } catch (error) {
      return {
        initial: undefined,
        error:
          error instanceof Error
            ? error.message
            : "Карточка клиента недоступна",
      };
    }
  });
  if (!starting.initial)
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
          </DialogHeader>
          <ErrorState error={starting.error} />
        </DialogContent>
      </Dialog>
    );
  return (
    <CommandDialog
      code="WF-08"
      open
      initial={starting.initial}
      contextKey={scope}
      titleOverride={title}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      onSuccess={onSuccess}
    />
  );
}
