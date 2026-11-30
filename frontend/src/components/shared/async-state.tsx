"use client";

import type { ReactNode } from "react";
import { AlertCircle, Inbox, RefreshCw } from "lucide-react";
import { Alert, AlertTitle, AlertDescription } from "@/components/ui/alert";
import {
  Empty,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
  EmptyDescription,
  EmptyContent,
} from "@/components/ui/empty";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";

export function LoadingState({
  label = "Загружаем данные…",
}: {
  label?: string;
}) {
  return (
    <div role="status" aria-live="polite" className="flex flex-col gap-4 p-6">
      <span className="sr-only">{label}</span>
      <Skeleton className="h-5 w-1/3" />
      {[0, 1, 2, 3].map((row) => (
        <Skeleton key={row} className="h-12 w-full" />
      ))}
    </div>
  );
}
export function ErrorState({
  error,
  onRetry,
  title = "Не удалось загрузить данные",
}: {
  error: string;
  onRetry?: () => void;
  title?: string;
}) {
  return (
    <Alert variant="destructive">
      <AlertCircle aria-hidden="true" />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        <p>{error}</p>
        {onRetry && (
          <Button type="button" variant="outline" onClick={onRetry}>
            <RefreshCw aria-hidden="true" data-icon="inline-start" />
            Попробовать снова
          </Button>
        )}
      </AlertDescription>
    </Alert>
  );
}
export function EmptyState({
  title = "Пока ничего нет",
  description = "Здесь появятся записи, когда вы их добавите.",
  children,
}: {
  title?: string;
  description?: string;
  children?: ReactNode;
}) {
  return (
    <Empty className="min-h-64">
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <Inbox aria-hidden="true" />
        </EmptyMedia>
        <EmptyTitle>{title}</EmptyTitle>
        <EmptyDescription>{description}</EmptyDescription>
      </EmptyHeader>
      {children && <EmptyContent>{children}</EmptyContent>}
    </Empty>
  );
}
