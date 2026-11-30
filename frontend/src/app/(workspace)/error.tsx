"use client";
import { ErrorState } from "@/components/shared/async-state";
import { reportBrowserErrorEvent } from "@/lib/browser-error-reporter";
import { useEffect, useRef } from "react";
export default function Error({
  error,
  reset,
}: {
  error: Error;
  reset: () => void;
}) {
  const reported = useRef<Error | null>(null);
  useEffect(() => {
    if (reported.current === error) return;
    reported.current = error;
    reportBrowserErrorEvent({
      kind: "browser-render",
      phase: "render",
      errorName: error.name,
    });
  }, [error]);
  return (
    <ErrorState
      error="Не удалось открыть страницу. Попробуйте ещё раз."
      onRetry={reset}
    />
  );
}
