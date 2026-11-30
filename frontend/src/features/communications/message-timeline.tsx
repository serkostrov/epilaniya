"use client";
import type { RecordData } from "@/lib/types";
import { dateLabel } from "@/lib/format";
import {
  Message,
  MessageContent,
  MessageFooter,
} from "@/components/ui/message";
import { Bubble, BubbleContent } from "@/components/ui/bubble";
import {
  MessageScrollerProvider,
  MessageScroller,
  MessageScrollerViewport,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerButton,
} from "@/components/ui/message-scroller";
import {
  Attachment,
  AttachmentContent,
  AttachmentTitle,
} from "@/components/ui/attachment";
import { EmptyState } from "@/components/shared/async-state";

export const deliveryLabels: Record<string, string> = {
  queued: "В очереди",
  accepted: "Принято провайдером",
  sent: "Отправлено",
  delivered: "Доставлено",
  read: "Прочитано",
  failed: "Ошибка отправки",
  unknown: "Результат неизвестен",
};
export function MessageTimeline({
  messages,
  timeZone,
  className = "h-[360px] min-h-48",
}: {
  messages: RecordData[];
  timeZone: string;
  className?: string;
}) {
  if (!messages.length)
    return <EmptyState title="В диалоге пока нет сообщений" />;
  return (
    <MessageScrollerProvider autoScroll defaultScrollPosition="end">
      <MessageScroller className={className}>
        <MessageScrollerViewport
          role="region"
          aria-label="История переписки"
          tabIndex={0}
        >
          <MessageScrollerContent className="p-3">
            {messages.map((message) => (
              <MessageScrollerItem
                key={message.recordID}
                messageId={message.recordID}
              >
                <MessageItem message={message} timeZone={timeZone} />
              </MessageScrollerItem>
            ))}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton aria-label="К последнему сообщению" />
      </MessageScroller>
    </MessageScrollerProvider>
  );
}

export function MessageItem({
  message,
  timeZone,
}: {
  message: RecordData;
  timeZone: string;
}) {
  return (
    <Message align={message.direction === "out" ? "end" : "start"}>
      <MessageContent>
        <Bubble
          align={message.direction === "out" ? "end" : "start"}
          variant={message.direction === "out" ? "secondary" : "muted"}
        >
          <BubbleContent className="whitespace-pre-wrap break-words">
            {String(message.text ?? "")}
          </BubbleContent>
        </Bubble>
        {(Array.isArray(message.external_attachments_json)
          ? message.external_attachments_json
          : []
        ).map((file, index) => (
          <Attachment key={index} size="sm">
            <AttachmentContent>
              <AttachmentTitle>
                {String((file as Record<string, unknown>).name ?? "Вложение")}
              </AttachmentTitle>
            </AttachmentContent>
          </Attachment>
        ))}
        <MessageFooter>
          {message.direction === "in" ? "Клиент" : "Сотрудник"} ·{" "}
          {dateLabel(message.occurred_at, timeZone, true)} ·{" "}
          {deliveryLabels[String(message.state)] ?? String(message.state ?? "")}
          {message.failure_code ? ` · ${message.failure_code}` : ""}
        </MessageFooter>
      </MessageContent>
    </Message>
  );
}
