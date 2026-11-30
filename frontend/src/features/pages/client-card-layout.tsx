"use client";

import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/** One responsive geometry for an existing client and the controlled create form. */
export function ClientWorkspaceLayout({
  sidebar,
  children,
  layout,
}: {
  sidebar: ReactNode;
  children: ReactNode;
  layout?: "conversation";
}) {
  return (
    <div className="@container min-h-0 min-w-0 flex-1">
      <div
        className={cn(
          "grid h-full min-h-0 min-w-0 grid-rows-[max-content_max-content] items-start gap-4 overflow-y-auto overscroll-contain @4xl:grid-cols-[18rem_minmax(0,1fr)] @4xl:grid-rows-[minmax(0,1fr)] @4xl:items-stretch @4xl:overflow-hidden",
          layout === "conversation" &&
            "grid-rows-[minmax(0,1fr)] items-stretch overflow-hidden",
        )}
      >
        <aside
          className={cn(
            "min-h-0 min-w-0 overscroll-contain @4xl:overflow-y-auto",
            layout === "conversation" && "@max-4xl:hidden",
          )}
          aria-label="Сводка клиента"
        >
          {sidebar}
        </aside>
        <div
          className={cn(
            "@container flex min-h-0 min-w-0 flex-col rounded-xl border bg-card p-4 @4xl:overflow-hidden sm:p-6",
            layout === "conversation" &&
              "[@media(max-height:850px)]:py-3 [@media(max-height:520px)]:py-2",
          )}
        >
          {children}
        </div>
      </div>
    </div>
  );
}

export function ClientProfileColumns({
  children,
  additional,
  footer,
}: {
  children: ReactNode;
  additional: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <div className="grid h-full min-h-0 min-w-0 gap-6 overflow-y-auto overscroll-contain @2xl:grid-cols-[minmax(0,1.6fr)_minmax(13rem,1fr)] @2xl:grid-rows-[minmax(0,1fr)_auto] @2xl:overflow-hidden">
      <section
        className="min-h-0 min-w-0 overscroll-contain @2xl:overflow-y-auto @2xl:pr-2 @2xl:pb-2"
        aria-label="Данные клиента"
      >
        <h3 className="mb-5 text-lg font-semibold">Данные клиента</h3>
        {children}
      </section>
      <aside className="flex min-h-0 min-w-0 flex-col gap-6 overscroll-contain @2xl:overflow-y-auto @2xl:border-l @2xl:pl-6 @2xl:pr-2 @2xl:pb-2">
        {additional}
      </aside>
      {footer ? (
        <div
          className="flex min-h-0 min-w-0 flex-col gap-3 overscroll-contain @2xl:col-span-2 @2xl:overflow-y-auto"
          aria-live="polite"
        >
          {footer}
        </div>
      ) : null}
    </div>
  );
}
