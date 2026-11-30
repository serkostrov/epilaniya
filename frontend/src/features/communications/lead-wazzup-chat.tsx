"use client";

import { useState } from "react";
import { MessageCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { WazzupChats } from "./wazzup-chats";

export function LeadWazzupChat({
  networkId,
  userId,
  leadId,
  onClosed,
}: {
  networkId: string;
  userId: string;
  leadId: string;
  onClosed?: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) onClosed?.();
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          <MessageCircle data-icon="inline-start" />
          Чат Wazzup
        </Button>
      </DialogTrigger>
      <DialogContent
        scrollMode="custom"
        aria-describedby={undefined}
        className="h-[90dvh] w-[calc(100%-2rem)] max-w-none grid-rows-[auto_minmax(0,1fr)] sm:max-w-6xl"
      >
        <DialogHeader>
          <DialogTitle>Чат сделки</DialogTitle>
        </DialogHeader>
        {open ? (
          <WazzupChats
            networkId={networkId}
            userId={userId}
            leadId={leadId}
            className="flex h-full min-h-0 flex-col [&_iframe]:h-full [&_iframe]:min-h-0"
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
