"use client";

import useSWR from "swr";
import { ChevronDown, Phone } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { fetcher, recordPath } from "@/lib/api";
import type { RecordPage } from "@/lib/types";
import { dialablePhones } from "./sipout-phone";

export function SipoutLeadCallAction({
  leadId,
  clientId,
}: {
  leadId: string;
  clientId: string;
}) {
  const { identity, networkId, schema } = useWorkspace();
  const canCall = schema.permissions.actions.includes("WF-18");
  const canReadContacts =
    schema.permissions.readableModules?.includes("client_contacts") !== false;
  const contacts = useSWR<RecordPage>(
    canCall && canReadContacts && clientId
      ? ["sipout-lead-phone", identity.userId, networkId, leadId, clientId]
      : null,
    () =>
      fetcher<RecordPage>(
        recordPath("client_contacts", networkId, {
          "filter.client_id": clientId,
          "filter.active": "true",
          limit: 100,
        }),
      ),
  );

  if (!canCall || !canReadContacts) return null;

  const phones = dialablePhones(
    contacts.data?.records ?? [],
    clientId,
    networkId,
  );
  const title = contacts.error
    ? "Не удалось загрузить телефон клиента"
    : !clientId
      ? "У сделки нет клиента"
      : !contacts.data
        ? "Загружаем телефон клиента"
        : "У клиента нет действующего телефона";
  const buttonClass = "h-auto min-h-9 max-w-full whitespace-normal break-words";

  if (phones.length === 1) {
    return (
      <Button asChild variant="outline" className={buttonClass}>
        <a
          href={`tel:${phones[0].number}`}
          title="Позвонить через SIPOUTNET Звонилку"
        >
          <Phone data-icon="inline-start" />
          Позвонить
        </a>
      </Button>
    );
  }

  if (phones.length > 1) {
    return (
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="outline" className={buttonClass}>
            <Phone data-icon="inline-start" />
            Позвонить
            <ChevronDown data-icon="inline-end" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start">
          {phones.map((phone) => (
            <DropdownMenuItem key={phone.recordID} asChild>
              <a
                href={`tel:${phone.number}`}
                title="Позвонить через SIPOUTNET Звонилку"
              >
                {phone.label}
              </a>
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    );
  }

  return (
    <Button
      type="button"
      variant="outline"
      className={buttonClass}
      disabled
      title={title}
    >
      <Phone data-icon="inline-start" />
      Позвонить
    </Button>
  );
}
