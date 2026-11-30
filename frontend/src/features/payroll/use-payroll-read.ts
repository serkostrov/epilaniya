"use client";
import { useEffect, useMemo } from "react";
import useSWR, { useSWRConfig } from "swr";
import { api } from "@/lib/api";
import { createPayrollReader } from "./payroll-model";

export function usePayrollRefresh() {
  const { mutate } = useSWRConfig();
  return () =>
    mutate((key) => Array.isArray(key) && key[0] === "payroll").catch(
      () => undefined,
    );
}

export function usePayrollRead<T>(
  context: string,
  path: string | null,
  parse?: (value: unknown) => T,
  refreshInterval?: (data?: T) => number,
) {
  const scope = useMemo(
    () => ({
      reader: createPayrollReader<T>(async (url, signal) => {
        const value = await api<T>(url, { signal });
        return parse ? parse(value) : value;
      }),
      generation: 0,
    }),
    [context, path, parse],
  );
  useEffect(() => {
    const generation = ++scope.generation;
    return () =>
      queueMicrotask(() => {
        if (scope.generation === generation) scope.reader.cancel();
      });
  }, [scope]);
  return useSWR<T>(
    path ? ["payroll", context, path] : null,
    ([, , url]: [string, string, string]) => scope.reader.read(url),
    { keepPreviousData: false, shouldRetryOnError: false, refreshInterval },
  );
}
