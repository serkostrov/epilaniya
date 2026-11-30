"use client";

import type { ReactNode } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

/** Shared layout; each caller supplies only the fields and actions it can prove. */
export function VisitCardBody({
  left,
  status,
  services,
  payment,
  details,
  history,
  client,
}: {
  left: ReactNode;
  status?: ReactNode;
  services: ReactNode;
  payment: ReactNode;
  details?: ReactNode;
  history: ReactNode;
  client: ReactNode;
}) {
  return (
    <div className="grid min-h-0 min-w-0 flex-1 grid-rows-[max-content_max-content_max-content] gap-6 overflow-y-auto overscroll-contain px-4 py-5 sm:px-6 xl:grid-cols-[240px_minmax(0,1fr)_320px] xl:grid-rows-[minmax(0,1fr)] xl:gap-0 xl:overflow-hidden xl:p-0">
      <aside
        className="flex min-h-0 min-w-0 flex-col gap-6 overscroll-contain xl:overflow-y-auto xl:border-r xl:p-5"
        aria-label="Время, сотрудник и комментарий"
      >
        {left}
      </aside>
      <div className="min-h-0 min-w-0 xl:flex xl:flex-col xl:overflow-hidden xl:p-5">
        <Tabs defaultValue="record" className="min-h-0 min-w-0 gap-5 xl:flex-1">
          <TabsList className="w-full shrink-0">
            <TabsTrigger value="record">Запись</TabsTrigger>
            <TabsTrigger value="history">История изменений</TabsTrigger>
          </TabsList>
          <TabsContent
            value="record"
            className="flex min-h-0 min-w-0 flex-col gap-6 overscroll-contain xl:overflow-y-auto xl:pr-2 xl:pb-2"
          >
            {status}
            <section className="relative min-w-0" aria-label="Услуги записи">
              {services}
            </section>
            <section
              className="flex min-w-0 flex-col gap-3"
              aria-label="Оплата записи"
            >
              {payment}
            </section>
            {details}
          </TabsContent>
          <TabsContent
            value="history"
            className="min-h-0 min-w-0 overscroll-contain xl:overflow-y-auto xl:pr-2 xl:pb-2"
          >
            {history}
          </TabsContent>
        </Tabs>
      </div>
      <aside
        className="flex min-h-0 min-w-0 flex-col gap-6 overscroll-contain [&>*]:shrink-0 xl:overflow-y-auto xl:border-l xl:p-5"
        aria-label="Клиент и продукты"
      >
        {client}
      </aside>
    </div>
  );
}
