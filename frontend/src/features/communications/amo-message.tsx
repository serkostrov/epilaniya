"use client";
import { memo } from "react";
import { Check, CheckCheck, CircleAlert, Clock3 } from "lucide-react";
import {
  Message,
  MessageContent,
  MessageFooter,
  MessageHeader,
} from "@/components/ui/message";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import { AmoAttachmentView } from "./amo-attachment";
import { dateLabel } from "@/lib/format";
import { deliveryLabels } from "./message-timeline";
import type { AmoMessage } from "./amo-inbox-model";

export const AmoMessageItem = memo(function AmoMessageItem({
  message,
  timeZone,
}: {
  message: AmoMessage;
  timeZone: string;
}) {
  const outgoing = message.direction === "out";
  const Icon =
    message.delivery === "read" || message.delivery === "delivered"
      ? CheckCheck
      : message.delivery === "failed" || message.delivery === "unknown"
        ? CircleAlert
        : message.delivery === "sent"
          ? Check
          : Clock3;
  return (
    <Message align={outgoing ? "end" : "start"}>
      <MessageContent className="max-w-[92%] sm:max-w-[80%]">
        <MessageHeader>
          {message.authorName}
          {message.authorOrigin
            ? ` · ${message.authorOrigin === "amocrm" ? "amoCRM" : "CRM"}`
            : ""}
        </MessageHeader>
        {message.text ? (
          <Bubble
            align={outgoing ? "end" : "start"}
            variant={
              message.delivery === "failed"
                ? "destructive"
                : outgoing
                  ? "secondary"
                  : "muted"
            }
          >
            <BubbleContent className="whitespace-pre-wrap wrap-anywhere">
              {message.text}
            </BubbleContent>
          </Bubble>
        ) : null}
        {message.attachments?.map((file) => (
          <AmoAttachmentView
            key={`${file.id}:${file.url ?? ""}:${file.kind ?? ""}`}
            file={file}
          />
        ))}
        <MessageFooter className="flex-wrap gap-x-2 gap-y-1">
          <time dateTime={message.createdAt}>
            {dateLabel(message.createdAt, timeZone, true)}
          </time>
          {outgoing && message.delivery ? (
            <span className="inline-flex items-center gap-1">
              <Icon className="size-3" aria-hidden="true" />
              {deliveryLabels[message.delivery]}
            </span>
          ) : null}
          {message.error ? <span>{message.error}</span> : null}
        </MessageFooter>
      </MessageContent>
    </Message>
  );
});
