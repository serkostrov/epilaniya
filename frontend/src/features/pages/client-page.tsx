"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ClientWorkspaceContent } from "./client-workspace";

export function ClientPage({
  id,
  embedded = false,
  onUpdated,
}: {
  id: string;
  embedded?: boolean;
  onUpdated?: () => void;
}) {
  const params = useSearchParams();
  return (
    <div className="flex h-[calc(100dvh-5rem)] min-w-0 flex-col gap-3 min-[961px]:h-[calc(100dvh-2rem)]">
      {embedded ? null : (
        <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1">
          <Button variant="ghost" asChild>
            <Link href="/clients">
              <ArrowLeft aria-hidden="true" data-icon="inline-start" />
              Клиенты
            </Link>
          </Button>
          <h1 className="text-xl font-semibold">Карточка клиента</h1>
        </div>
      )}
      <ClientWorkspaceContent
        clientId={id}
        onUpdated={onUpdated}
        initialTab={embedded ? undefined : (params.get("tab") ?? undefined)}
      />
    </div>
  );
}
