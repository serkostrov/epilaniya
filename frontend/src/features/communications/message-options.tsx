"use client";

import { useEffect, useMemo, useState } from "react";
import type { RecordData } from "@/lib/types";
import { recordLabel } from "@/lib/format";
import { cn } from "@/lib/utils";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { Field, FieldLabel } from "@/components/ui/field";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { MessageComposer } from "./message-composer";

export type MessageConnection = {
  recordID: string;
  name: string;
  channels: string[];
  operations: string[];
  configured: boolean;
};

export function contactsForConnection(
  contacts: RecordData[],
  connection: MessageConnection,
  operation: "message.send" | "call.start",
) {
  return contacts.filter((contact) => {
    if (contact.active === false || String(contact.active) === "false")
      return false;
    const foreignConnection = String(contact.provider_connection_id ?? "");
    if (foreignConnection && foreignConnection !== connection.recordID)
      return false;
    return operation === "call.start"
      ? contact.kind === "phone"
      : contact.kind === "phone" || contact.kind === "messenger";
  });
}

function isPrimary(contact: RecordData) {
  return (
    contact.is_primary === true ||
    String(contact.is_primary) === "true" ||
    String(contact.is_primary) === "1"
  );
}

function channelLabel(channel: string) {
  const labels: Record<string, string> = {
    whatsapp: "WhatsApp",
    telegram: "Telegram",
    viber: "Viber",
    sms: "SMS",
  };
  return labels[channel.toLowerCase()] ?? channel;
}

function contactLabel(contact: RecordData) {
  const kind = contact.kind === "messenger" ? "Мессенджер" : "Телефон";
  return `${kind} · ${recordLabel({
    ...contact,
    name: contact.raw_value ?? contact.normalized_value,
  })}`;
}

export function MessageOptions({
  clientId,
  leadId,
  branchId,
  thread,
  connections,
  contacts,
  layout,
  onSuccess,
}: {
  clientId: string;
  leadId?: string;
  branchId: string;
  thread?: RecordData;
  connections: MessageConnection[];
  contacts: RecordData[];
  layout?: "docked";
  onSuccess: () => void;
}) {
  const { identity, networkId } = useWorkspace();
  const threadConnectionId = thread
    ? String(thread.connection_id ?? "")
    : undefined;
  const threadChannel = thread ? String(thread.channel_code ?? "") : undefined;
  const messageConnections = useMemo(
    () =>
      connections.filter(
        (connection) =>
          connection.configured &&
          connection.operations.includes("message.send") &&
          connection.channels.length > 0,
      ),
    [connections],
  );
  const availableConnections = useMemo(() => {
    if (!threadConnectionId) return messageConnections;
    return messageConnections.filter(
      (connection) =>
        connection.recordID === threadConnectionId &&
        connection.channels.includes(threadChannel ?? ""),
    );
  }, [messageConnections, threadChannel, threadConnectionId]);
  const [connectionId, setConnectionId] = useState(
    threadConnectionId ?? messageConnections[0]?.recordID ?? "",
  );
  const [channelCode, setChannelCode] = useState(
    threadChannel ?? messageConnections[0]?.channels[0] ?? "",
  );
  const [contactId, setContactId] = useState("");
  const connection = availableConnections.find(
    (item) => item.recordID === connectionId,
  );
  const selectedConnection = connection ?? availableConnections[0];
  const compatibleContacts = selectedConnection
    ? contactsForConnection(contacts, selectedConnection, "message.send")
    : [];
  const contactKey = compatibleContacts.map((item) => item.recordID).join(",");

  useEffect(() => {
    const nextConnection = availableConnections.find(
      (item) => item.recordID === connectionId,
    );
    if (!nextConnection) {
      setConnectionId(availableConnections[0]?.recordID ?? "");
      return;
    }
    if (threadChannel) {
      setChannelCode(threadChannel);
    } else if (!nextConnection.channels.includes(channelCode)) {
      setChannelCode(nextConnection.channels[0] ?? "");
    }
  }, [availableConnections, channelCode, connectionId, threadChannel]);

  useEffect(() => {
    if (compatibleContacts.some((contact) => contact.recordID === contactId))
      return;
    const preferred =
      compatibleContacts.find(isPrimary) ?? compatibleContacts[0];
    setContactId(preferred?.recordID ?? "");
  }, [compatibleContacts, contactId, contactKey]);

  if (!branchId || !selectedConnection) return null;
  const selectedContact = compatibleContacts.some(
    (contact) => contact.recordID === contactId,
  )
    ? contactId
    : "";
  if (!compatibleContacts.length && (thread || availableConnections.length < 2))
    return null;
  const activeChannel = thread
    ? undefined
    : selectedConnection.channels.includes(channelCode)
      ? channelCode
      : (selectedConnection.channels[0] ?? "");

  if (!thread && !activeChannel) return null;
  const target = selectedContact
    ? {
        branchId,
        connectionId: selectedConnection.recordID,
        clientId,
        contactId: selectedContact,
        ...(leadId ? { leadId } : {}),
        ...(thread
          ? { threadId: thread.recordID }
          : { channelCode: activeChannel }),
      }
    : null;
  const key = [
    identity.userId,
    networkId,
    clientId,
    branchId,
    thread?.recordID ?? "new",
    selectedContact,
    selectedConnection.recordID,
    activeChannel ?? "",
  ].join(":");

  return (
    <div
      className={cn(
        "flex min-w-0 flex-col gap-3 rounded-lg border bg-card p-3",
        layout === "docked" &&
          "[@media(max-height:850px)]:gap-2 [@media(max-height:850px)]:p-2",
      )}
    >
      {!thread && availableConnections.length > 1 ? (
        <Field>
          <FieldLabel htmlFor={`message-connection-${clientId}`}>
            Подключение
          </FieldLabel>
          <NativeSelect
            id={`message-connection-${clientId}`}
            value={selectedConnection.recordID}
            onChange={(event) => setConnectionId(event.target.value)}
          >
            {availableConnections.map((item) => (
              <NativeSelectOption key={item.recordID} value={item.recordID}>
                {item.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
      ) : null}
      {!thread && selectedConnection.channels.length > 1 ? (
        <Field>
          <FieldLabel htmlFor={`message-channel-${clientId}`}>Канал</FieldLabel>
          <NativeSelect
            id={`message-channel-${clientId}`}
            value={activeChannel}
            onChange={(event) => setChannelCode(event.target.value)}
          >
            {selectedConnection.channels.map((channel) => (
              <NativeSelectOption key={channel} value={channel}>
                {channelLabel(channel)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
      ) : null}
      {compatibleContacts.length > 1 ? (
        <Field>
          <FieldLabel
            htmlFor={`message-contact-${clientId}`}
            className={
              layout === "docked"
                ? "[@media(max-height:850px)]:sr-only"
                : undefined
            }
          >
            Контакт
          </FieldLabel>
          <NativeSelect
            id={`message-contact-${clientId}`}
            value={contactId}
            onChange={(event) => setContactId(event.target.value)}
          >
            {compatibleContacts.map((contact) => (
              <NativeSelectOption
                key={contact.recordID}
                value={contact.recordID}
              >
                {contactLabel(contact)}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </Field>
      ) : null}
      {target ? (
        <MessageComposer
          key={key}
          target={target}
          conversationChannel={threadChannel ?? activeChannel}
          layout={layout}
          onSuccess={onSuccess}
        />
      ) : null}
    </div>
  );
}
