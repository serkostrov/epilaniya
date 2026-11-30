"use client";
import { useLayoutEffect } from "react";
import {
  clearBrowserErrorScope,
  setBrowserErrorScope,
} from "@/lib/browser-error-reporter";

/** actorId is a local lifecycle key; it is never included in the telemetry request. */
export function ErrorEventScope({
  actorId,
  networkId,
  branchId,
}: {
  actorId: string;
  networkId: string;
  branchId?: string;
}) {
  useLayoutEffect(() => {
    const scope = { actorId, networkId, ...(branchId ? { branchId } : {}) };
    setBrowserErrorScope(scope);
    return () => clearBrowserErrorScope(scope);
  }, [actorId, networkId, branchId]);
  return null;
}
