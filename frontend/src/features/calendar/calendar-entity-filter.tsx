"use client";

import { useState } from "react";
import { ChevronDown, Search } from "lucide-react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Empty, EmptyHeader, EmptyTitle } from "@/components/ui/empty";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupInput,
} from "@/components/ui/input-group";
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { CalendarFilterOption } from "./calendar-entity-filter-model";

export type CalendarEntitySelection = {
  kind: "employee" | "resource";
  id: string;
};

type FilterPanelProps = {
  kind: CalendarEntitySelection["kind"];
  options: CalendarFilterOption[];
  selected: CalendarEntitySelection;
  category: string;
  onCategoryChange: (value: string) => void;
  query: string;
  onQueryChange: (value: string) => void;
  onSelect: (selection: CalendarEntitySelection) => void;
  loading: boolean;
};

const initials = (name: string) =>
  name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");

function FilterPanel({
  kind,
  options,
  selected,
  category,
  onCategoryChange,
  query,
  onQueryChange,
  onSelect,
  loading,
}: FilterPanelProps) {
  const employee = kind === "employee";
  const allLabel = employee ? "Все сотрудники" : "Все ресурсы";
  const groups = new Map<
    string,
    { name: string; options: CalendarFilterOption[] }
  >();
  for (const option of options) {
    const group = groups.get(option.groupId) ?? {
      name: option.groupName,
      options: [],
    };
    group.options.push(option);
    groups.set(option.groupId, group);
  }
  const search = query.trim().toLocaleLowerCase("ru");
  const visible = options.filter(
    (option) =>
      (!category || option.groupId === category) &&
      (!search || option.name.toLocaleLowerCase("ru").includes(search)),
  );
  const visibleGroups = new Map<string, CalendarFilterOption[]>();
  for (const option of visible) {
    const group = visibleGroups.get(option.groupName) ?? [];
    group.push(option);
    visibleGroups.set(option.groupName, group);
  }
  return (
    <div className="grid min-h-0 gap-4 sm:grid-cols-[minmax(12rem,0.42fr)_minmax(0,1fr)]">
      <div className="flex min-w-0 flex-col gap-2 sm:border-r sm:pr-4">
        <Button
          type="button"
          variant="ghost"
          className="w-full justify-between px-3 aria-pressed:bg-muted"
          aria-pressed={selected.kind === kind && !selected.id}
          onClick={() => onSelect({ kind, id: "" })}
        >
          {allLabel}
          <Badge variant="neutral" className="tabular-nums">
            {options.length}
          </Badge>
        </Button>
        <div className="px-3 text-xs font-medium text-muted-foreground">
          {employee ? "Должность" : "Тип ресурса"}
        </div>
        <ScrollArea className="max-h-24 sm:h-64">
          <div className="flex flex-col gap-1 pr-2">
            {[...groups].map(([id, group]) => (
              <Button
                key={id}
                type="button"
                variant="ghost"
                className="w-full justify-between px-3 text-left whitespace-normal aria-pressed:bg-muted"
                aria-pressed={category === id}
                onClick={() => onCategoryChange(category === id ? "" : id)}
              >
                <span>{group.name}</span>
                <Badge variant="neutral" className="tabular-nums">
                  {group.options.length}
                </Badge>
              </Button>
            ))}
          </div>
        </ScrollArea>
      </div>
      <div className="flex min-w-0 flex-col gap-3">
        <InputGroup>
          <InputGroupAddon>
            <Search aria-hidden="true" />
          </InputGroupAddon>
          <InputGroupInput
            type="search"
            aria-label={employee ? "Поиск по сотрудникам" : "Поиск по ресурсам"}
            placeholder={
              employee ? "Поиск по сотрудникам" : "Поиск по ресурсам"
            }
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
          />
        </InputGroup>
        {!employee ? (
          <p className="text-xs text-muted-foreground">
            Фильтр по основному аппарату записи
          </p>
        ) : null}
        <ScrollArea className="max-h-64 sm:h-80">
          <div className="flex flex-col gap-3 pr-2">
            {[...visibleGroups].map(([name, records]) => (
              <div key={name} className="flex flex-col gap-1">
                <div className="px-2 text-sm text-muted-foreground">{name}</div>
                {records.map((option) => (
                  <Button
                    key={option.id}
                    type="button"
                    data-calendar-filter-option={option.id}
                    data-calendar-filter-kind={kind}
                    variant="ghost"
                    className="h-auto min-h-10 w-full justify-start gap-3 px-2 py-1.5 text-left whitespace-normal aria-pressed:bg-muted"
                    aria-pressed={
                      selected.kind === kind && selected.id === option.id
                    }
                    onClick={() => onSelect({ kind, id: option.id })}
                  >
                    {employee ? (
                      <Avatar aria-hidden="true">
                        <AvatarFallback>{initials(option.name)}</AvatarFallback>
                      </Avatar>
                    ) : null}
                    <span>{option.name}</span>
                  </Button>
                ))}
              </div>
            ))}
            {!visible.length ? (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>
                    {loading
                      ? "Загрузка…"
                      : search
                        ? "Ничего не найдено"
                        : employee
                          ? "Сотрудников нет"
                          : "Ресурсов нет"}
                  </EmptyTitle>
                </EmptyHeader>
              </Empty>
            ) : null}
          </div>
        </ScrollArea>
      </div>
    </div>
  );
}

export function CalendarEntityFilter({
  employees,
  resources,
  selection,
  onChange,
  loadingEmployees = false,
  loadingResources = false,
}: {
  employees: CalendarFilterOption[];
  resources: CalendarFilterOption[];
  selection: CalendarEntitySelection;
  onChange: (selection: CalendarEntitySelection) => void;
  loadingEmployees?: boolean;
  loadingResources?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [tab, setTab] = useState<CalendarEntitySelection["kind"]>(
    selection.kind,
  );
  const [category, setCategory] = useState("");
  const [query, setQuery] = useState("");
  const selectedName = (
    selection.kind === "employee" ? employees : resources
  ).find((option) => option.id === selection.id)?.name;
  const label =
    selectedName ??
    (selection.kind === "employee" ? "Все сотрудники" : "Все ресурсы");
  const select = (next: CalendarEntitySelection) => {
    onChange(next);
    setOpen(false);
  };
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setTab(selection.kind);
          setCategory("");
          setQuery("");
        }
      }}
    >
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="max-w-56 min-w-40 justify-between"
          aria-label={`Фильтр журнала: ${label}`}
        >
          <span className="truncate">{label}</span>
          <ChevronDown data-icon="inline-end" aria-hidden="true" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="max-h-[min(75vh,38rem)] w-[min(46rem,calc(100vw-1rem))] overflow-y-auto p-4"
      >
        <PopoverTitle className="sr-only">Фильтр журнала</PopoverTitle>
        <Tabs
          value={tab}
          onValueChange={(value) => {
            setTab(value as CalendarEntitySelection["kind"]);
            setCategory("");
            setQuery("");
          }}
          className="min-w-0"
        >
          <TabsList className="w-full">
            <TabsTrigger value="employee">Сотрудники</TabsTrigger>
            <TabsTrigger value="resource">Ресурсы</TabsTrigger>
          </TabsList>
          <TabsContent value="employee">
            <FilterPanel
              kind="employee"
              options={employees}
              selected={selection}
              category={category}
              onCategoryChange={setCategory}
              query={query}
              onQueryChange={setQuery}
              onSelect={select}
              loading={loadingEmployees}
            />
          </TabsContent>
          <TabsContent value="resource">
            <FilterPanel
              kind="resource"
              options={resources}
              selected={selection}
              category={category}
              onCategoryChange={setCategory}
              query={query}
              onQueryChange={setQuery}
              onSelect={select}
              loading={loadingResources}
            />
          </TabsContent>
        </Tabs>
      </PopoverContent>
    </Popover>
  );
}
