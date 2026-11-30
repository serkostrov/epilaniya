"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";

export type Sort = { key: string; direction: "asc" | "desc" };
export type ListState = {
  filters: Record<string, string>;
  offset: number;
  limit: number;
  sort: Sort;
};
const filterKeys = [
  "q",
  "status",
  "from",
  "to",
  "last_name",
  "first_name",
  "middle_name",
  "phone",
  "visitHistory",
  "withoutFuture",
  "assignee",
] as const;
const pageSizes = [20, 25, 50, 100];
type PaginationMode = "offset" | "cursor";
const noDefaultFilters: Readonly<Record<string, string>> = {};

export function readListState(
  params: URLSearchParams,
  defaultSort: string,
  pagination: PaginationMode = "offset",
  defaultFilters: Readonly<Record<string, string>> = noDefaultFilters,
): ListState {
  const offset = Number(params.get("offset"));
  const limit = Number(params.get("limit"));
  return {
    filters: Object.fromEntries(
      filterKeys.map((key) => [
        key,
        params.get(key) ?? defaultFilters[key] ?? "",
      ]),
    ),
    offset:
      pagination === "offset" && Number.isSafeInteger(offset) && offset >= 0
        ? offset
        : 0,
    limit: pageSizes.includes(limit) ? limit : 25,
    sort: {
      key: params.get("sort") || defaultSort,
      direction: params.get("direction") === "asc" ? "asc" : "desc",
    },
  };
}

export function updateListSearchParams(
  params: URLSearchParams,
  defaultSort: string,
  patch: Partial<ListState>,
  pagination: PaginationMode = "offset",
  defaultFilters: Readonly<Record<string, string>> = noDefaultFilters,
) {
  const next = new URLSearchParams(params);
  const merged = {
    ...readListState(next, defaultSort, pagination, defaultFilters),
    ...patch,
  };
  for (const key of filterKeys) {
    const value = merged.filters[key] ?? defaultFilters[key] ?? "";
    // An explicit empty value means "All", overriding the initial filter.
    if (value || Object.hasOwn(defaultFilters, key)) next.set(key, value);
    else next.delete(key);
  }
  if (pagination === "cursor") next.delete("offset");
  else if (merged.offset) next.set("offset", String(merged.offset));
  else next.delete("offset");
  for (const [key, value] of Object.entries({
    limit: merged.limit === 25 ? "" : merged.limit,
    sort: merged.sort.key === defaultSort ? "" : merged.sort.key,
    direction: merged.sort.direction === "desc" ? "" : "asc",
  })) {
    if (value !== "") next.set(key, String(value));
    else next.delete(key);
  }
  return next;
}

/** URL state survives reload/back; embedded lists keep independent local state. */
export function useListState(
  defaultSort: string,
  embedded: boolean,
  pagination: PaginationMode = "offset",
  defaultFilters: Readonly<Record<string, string>> = noDefaultFilters,
) {
  const params = useSearchParams();
  const [local, setLocal] = useState(() =>
    readListState(
      new URLSearchParams(),
      defaultSort,
      pagination,
      defaultFilters,
    ),
  );
  const state = embedded
    ? local
    : readListState(
        new URLSearchParams(params.toString()),
        defaultSort,
        pagination,
        defaultFilters,
      );
  const paramsKey = params.toString();
  useEffect(() => {
    if (
      embedded ||
      pagination !== "cursor" ||
      !new URLSearchParams(paramsKey).has("offset")
    )
      return;
    const next = new URLSearchParams(window.location.search);
    if (!next.has("offset")) return;
    next.delete("offset");
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${next.size ? `?${next}` : ""}${window.location.hash}`,
    );
  }, [embedded, pagination, paramsKey]);
  function update(patch: Partial<ListState>) {
    if (embedded) {
      setLocal((current) => ({
        ...current,
        ...patch,
        offset: pagination === "cursor" ? 0 : (patch.offset ?? current.offset),
      }));
      return;
    }
    const next = updateListSearchParams(
      new URLSearchParams(window.location.search),
      defaultSort,
      patch,
      pagination,
      defaultFilters,
    );
    // Next integrates native history with useSearchParams, without a server navigation per keypress.
    window.history.replaceState(
      null,
      "",
      `${window.location.pathname}${next.size ? `?${next}` : ""}${window.location.hash}`,
    );
  }
  return { ...state, update };
}
