"use client";
import { presentationFieldValueVisibility } from "@/features/records/presentation";

import { useEffect, useId, useRef, type ReactNode } from "react";
import {
  DragDropProvider,
  DragOverlay,
  useDragDropMonitor,
  useDraggable,
  useDroppable,
} from "@dnd-kit/react";
import {
  DragDropManager,
  KeyboardSensor,
  PointerActivationConstraints,
  PointerSensor,
} from "@dnd-kit/dom";
import { cn } from "cn";
import { LoaderCircle } from "lucide-react";
import type { RecordData } from "@/lib/types";
import { dateLabel } from "@/lib/format";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  EmptyState,
  ErrorState,
  LoadingState,
} from "@/components/shared/async-state";

export type LeadCardLabels = {
  client?: ReactNode;
  owner?: ReactNode;
  source?: ReactNode;
  service?: ReactNode;
  branch?: ReactNode;
};

export type LeadCardPreferences = {
  source: boolean;
  branch: boolean;
  owner: boolean;
  service: boolean;
  nextContact: boolean;
  preferredAt: boolean;
  origin: boolean;
  note: boolean;
};

export const defaultLeadCardPreferences: LeadCardPreferences = {
  source: true,
  branch: true,
  owner: true,
  service: true,
  nextContact: true,
  preferredAt: true,
  origin: false,
  note: false,
};

export type LeadBoardTransition = RecordData & {
  to_state_id: string;
  action_code?: string;
  name?: string;
  to_state_name?: string;
  to_state_code?: string;
};

export type LeadBoardColumn = {
  stage: RecordData;
  records: RecordData[];
  total: number;
  /** Deprecated pagination fields kept for story and consumer compatibility. */
  offset?: number;
  limit?: number;
  loading?: boolean;
  loadingMore?: boolean;
  hasMore?: boolean;
  error?: string;
  onRetry?: () => void;
  onLoadMore?: () => void;
  /** Deprecated pagination callback; infinite columns no longer render it. */
  onPageChange?: (offset: number) => void;
};

export type LeadBoardProps = {
  columns: LeadBoardColumn[];
  timeZone?: string;
  cardPreferences?: LeadCardPreferences;
  stageLabel?: (stage: RecordData) => string;
  labels?: (lead: RecordData) => LeadCardLabels;
  canDropLead?: (
    lead: RecordData,
    targetStageId: string,
  ) => LeadBoardTransition | undefined;
  onDrop?: (lead: RecordData, transition: LeadBoardTransition) => void;
  onSelect?: (lead: RecordData) => void;
  onTransition?: (lead: RecordData, transition: LeadBoardTransition) => void;
  onAction?: (lead: RecordData, code: "WF-04" | "WF-08") => void;
  disabled?: boolean;
};

type LeadDragData = {
  lead: RecordData;
  stageId: string;
  labels?: LeadCardLabels;
};

const stageDropId = (stageId: string) => `lead-stage:${stageId}`;
const stageIdFromDropId = (id: string | number) => {
  const value = String(id);
  return value.startsWith("lead-stage:") ? value.slice(11) : undefined;
};
export const leadBoardScrollerClassName =
  "flex h-full min-h-0 min-w-0 gap-4 overflow-x-auto overflow-y-hidden overscroll-contain pb-3";

/**
 * The stock dnd-kit keyboard sensor moves by a small pixel offset. That is a
 * useful default for sortable lists, but it leaves a horizontally arranged
 * funnel between columns. Resolve the next accepted column explicitly so a
 * keyboard user gets the same target and validation path as a pointer user.
 */
class LeadKeyboardSensor extends KeyboardSensor {
  protected override handleMove(
    direction: "up" | "down" | "left" | "right",
    event: KeyboardEvent,
  ) {
    if (direction !== "left" && direction !== "right") {
      super.handleMove(direction, event);
      return;
    }

    const source = this.manager.dragOperation.source;
    const sourceData = source?.data as LeadDragData | undefined;
    if (!source || !sourceData?.lead) return;

    const columns = [...this.manager.registry.droppables]
      .filter((droppable) => {
        const id = String(droppable.id);
        return id.startsWith("lead-stage:") && Boolean(droppable.element);
      })
      .sort(
        (left, right) =>
          (left.element?.getBoundingClientRect().left ?? 0) -
          (right.element?.getBoundingClientRect().left ?? 0),
      );

    const currentId = String(
      this.manager.dragOperation.target?.id ?? stageDropId(sourceData.stageId),
    );
    const current =
      columns.find((column) => String(column.id) === currentId) ??
      columns.find(
        (column) => String(column.id) === stageDropId(sourceData.stageId),
      );
    if (!current) return;

    const currentLeft = current.element?.getBoundingClientRect().left ?? 0;
    const orderedColumns =
      direction === "right" ? columns : [...columns].reverse();
    const next = orderedColumns.find((column) => {
      const left = column.element?.getBoundingClientRect().left ?? 0;
      return (
        left !== currentLeft &&
        (direction === "right" ? left > currentLeft : left < currentLeft) &&
        column.accepts(source)
      );
    });
    if (!next?.element) return;

    next.element.scrollIntoView({ block: "nearest", inline: "nearest" });
    const rect = next.element.getBoundingClientRect();
    const sourceRect = source.element?.getBoundingClientRect();
    event.preventDefault();
    this.manager.actions.move({
      event,
      to: {
        x: rect.left + rect.width / 2,
        y: sourceRect
          ? sourceRect.top + sourceRect.height / 2
          : rect.top + rect.height / 2,
      },
    });
  }
}

const dragSensors = [
  PointerSensor.configure({
    activationConstraints: [
      new PointerActivationConstraints.Distance({ value: 8 }),
    ],
  }),
  {
    plugin: LeadKeyboardSensor,
    options: {
      keyboardCodes: {
        start: ["Space"],
        cancel: ["Escape"],
        end: ["Space", "Tab"],
        up: ["ArrowUp"],
        down: ["ArrowDown"],
        left: ["ArrowLeft"],
        right: ["ArrowRight"],
      },
    },
  },
];

function LeadDropMonitor({
  canDropLead,
  onDrop,
  disabled,
}: Pick<LeadBoardProps, "canDropLead" | "onDrop" | "disabled">) {
  useDragDropMonitor({
    onDragEnd({ operation, canceled }) {
      // @dnd-kit/react 0.5 destroys the manager in insertion-effect cleanup.
      // Cancellation must be a no-op: provider event props would also schedule
      // its internal Renderer state update while React is unmounting the board.
      if (canceled || disabled) return;
      const data = operation.source?.data as LeadDragData | undefined;
      const targetStageId = operation.target
        ? stageIdFromDropId(operation.target.id)
        : undefined;
      if (!data?.lead || !targetStageId || targetStageId === data.stageId)
        return;
      const transition = canDropLead?.(data.lead, targetStageId);
      if (transition) onDrop?.(data.lead, transition);
    },
  });
  return null;
}

export function LeadBoardDndProvider({
  children,
  stageForLead,
  timeZone = "UTC",
  cardPreferences,
  canDropLead,
  onDrop,
  disabled = false,
}: {
  children: ReactNode;
  stageForLead: (lead: RecordData) => RecordData | undefined;
  timeZone?: string;
  cardPreferences?: LeadCardPreferences;
  canDropLead?: (
    lead: RecordData,
    targetStageId: string,
  ) => LeadBoardTransition | undefined;
  onDrop?: (lead: RecordData, transition: LeadBoardTransition) => void;
  disabled?: boolean;
}) {
  const managerRef = useRef<DragDropManager | null>(null);
  if (!managerRef.current) {
    const manager = new DragDropManager({ sensors: dragSensors });
    const destroy = manager.destroy;
    let destructionQueued = false;
    // In 0.5.0 the provider destroys its manager in insertion-effect cleanup,
    // before child signal subscriptions are removed. Dispose after the commit
    // so registry removal cannot force a React update during that effect.
    manager.destroy = () => {
      if (destructionQueued) return;
      destructionQueued = true;
      queueMicrotask(destroy);
    };
    managerRef.current = manager;
  }
  return (
    <DragDropProvider sensors={dragSensors} manager={managerRef.current}>
      <LeadDropMonitor
        canDropLead={canDropLead}
        onDrop={onDrop}
        disabled={disabled}
      />
      {children}
      <DragOverlay>
        {(source) => {
          const activeLead = source.data as LeadDragData;
          return (
            <LeadCard
              lead={activeLead.lead}
              stage={
                stageForLead(activeLead.lead) ?? {
                  recordID: activeLead.stageId,
                  module: "lifecycle_states",
                  revision: 0,
                }
              }
              labels={activeLead.labels}
              timeZone={timeZone}
              cardPreferences={cardPreferences}
            />
          );
        }}
      </DragOverlay>
    </DragDropProvider>
  );
}

export function LeadsBoard({
  columns,
  timeZone = "UTC",
  cardPreferences,
  stageLabel = (stage) => String(stage.name ?? stage.code ?? stage.recordID),
  labels,
  canDropLead,
  onDrop,
  onSelect,
  disabled,
}: LeadBoardProps) {
  const stageById = new Map(
    columns.map((column) => [column.stage.recordID, column.stage] as const),
  );
  return (
    <LeadBoardDndProvider
      stageForLead={(lead) => stageById.get(String(lead.stage_id))}
      timeZone={timeZone}
      cardPreferences={cardPreferences}
      canDropLead={canDropLead}
      onDrop={onDrop}
      disabled={disabled}
    >
      <div
        className={leadBoardScrollerClassName}
        role="region"
        aria-label="Воронка сделок"
      >
        {columns.map((column) => (
          <LeadColumn
            key={column.stage.recordID}
            {...column}
            stageLabel={stageLabel(column.stage)}
            labels={labels}
            canDropLead={canDropLead}
            timeZone={timeZone}
            cardPreferences={cardPreferences}
            disabled={disabled}
            onSelect={onSelect}
          />
        ))}
      </div>
    </LeadBoardDndProvider>
  );
}

export function LeadColumn({
  stage,
  stageLabel,
  records,
  total,
  loading,
  loadingMore = false,
  hasMore = false,
  error,
  onRetry,
  onLoadMore,
  labels,
  canDropLead,
  onSelect,
  timeZone = "UTC",
  cardPreferences,
  disabled = false,
}: LeadBoardColumn & {
  stageLabel: string;
  labels?: (lead: RecordData) => LeadCardLabels;
  canDropLead?: (
    lead: RecordData,
    targetStageId: string,
  ) => LeadBoardTransition | undefined;
  onSelect?: (lead: RecordData) => void;
  timeZone?: string;
  cardPreferences?: LeadCardPreferences;
  disabled?: boolean;
}) {
  const stageId = String(stage.recordID);
  const scrollRootRef = useRef<HTMLDivElement | null>(null);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);
  const loadMoreRef = useRef(onLoadMore);
  useEffect(() => {
    loadMoreRef.current = onLoadMore;
  }, [onLoadMore]);
  useEffect(() => {
    const root = scrollRootRef.current;
    const sentinel = loadMoreSentinelRef.current;
    if (!root || !sentinel || !hasMore || loadingMore || !onLoadMore) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry?.isIntersecting) loadMoreRef.current?.();
      },
      { root, rootMargin: "0px 0px 240px 0px" },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [hasMore, loadingMore, onLoadMore]);
  const { ref, isDropTarget } = useDroppable<LeadDragData>({
    id: stageDropId(stageId),
    accept: (source) => {
      const data = source.data as LeadDragData | undefined;
      return Boolean(
        data?.lead &&
        data.stageId !== stageId &&
        canDropLead?.(data.lead, stageId),
      );
    },
  });
  return (
    <Card
      ref={ref}
      className={cn(
        "flex h-full min-h-0 min-w-[18rem] flex-[0_0_18rem] flex-col bg-muted/30 transition-colors",
        isDropTarget && "border-primary/50 bg-primary/5 ring-2 ring-primary",
      )}
      data-drop-target={isDropTarget ? "active" : undefined}
    >
      <CardHeader className="shrink-0 border-b pb-3">
        <CardTitle className="flex items-center gap-2">
          <span className="truncate">{stageLabel}</span>
          <Badge variant="secondary" className="tabular-nums">
            {total}
            {hasMore ? "+" : ""}
          </Badge>
        </CardTitle>
      </CardHeader>
      <CardContent
        ref={scrollRootRef}
        className="flex min-h-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto overscroll-x-none overscroll-y-contain p-3"
      >
        {error ? <ErrorState error={error} onRetry={onRetry} /> : null}
        {!error && loading && records.length === 0 ? (
          <LoadingState label={`Загрузка этапа «${stageLabel}»`} />
        ) : null}
        {!error && !loading && records.length === 0 ? (
          <EmptyState title="Нет сделок" description="" />
        ) : null}
        {records.map((lead) => (
          <DraggableLeadCard
            key={lead.recordID}
            lead={lead}
            stage={stage}
            labels={labels?.(lead)}
            onSelect={onSelect}
            timeZone={timeZone}
            cardPreferences={cardPreferences}
            disabled={disabled}
          />
        ))}
        {hasMore || loadingMore ? (
          <div
            ref={loadMoreSentinelRef}
            className="h-1 w-full shrink-0"
            role={loadingMore ? "status" : undefined}
            aria-label={loadingMore ? "Загрузка сделок" : undefined}
          >
            {loadingMore ? (
              <LoaderCircle
                className="mx-auto size-4 animate-spin text-muted-foreground"
                aria-hidden="true"
              />
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

function DraggableLeadCard({
  lead,
  stage,
  labels,
  onSelect,
  timeZone,
  cardPreferences,
  disabled,
}: {
  lead: RecordData;
  stage: RecordData;
  labels?: LeadCardLabels;
  onSelect?: (lead: RecordData) => void;
  timeZone: string;
  cardPreferences?: LeadCardPreferences;
  disabled: boolean;
}) {
  const { ref, isDragging } = useDraggable<LeadDragData>({
    id: `lead:${lead.recordID}`,
    type: "lead",
    data: { lead, stageId: String(stage.recordID), labels },
    disabled,
  });
  return (
    <LeadCard
      lead={lead}
      stage={stage}
      labels={labels}
      onSelect={onSelect}
      timeZone={timeZone}
      cardPreferences={cardPreferences}
      cardRef={ref}
      dragging={isDragging}
    />
  );
}

export function LeadCard({
  lead,
  stage,
  labels = {},
  onSelect,
  timeZone = "UTC",
  cardPreferences = defaultLeadCardPreferences,
  cardRef,
  dragging = false,
}: {
  lead: RecordData;
  stage: RecordData;
  labels?: LeadCardLabels;
  onSelect?: (lead: RecordData) => void;
  timeZone?: string;
  cardPreferences?: LeadCardPreferences;
  cardRef?: (element: Element | null) => void;
  dragging?: boolean;
}) {
  const title = labels.client ?? `Сделка ${lead.recordID}`;
  const interactive = Boolean(onSelect);
  const titleId = useId();
  return (
    <Card
      ref={cardRef}
      size="sm"
      className={cn(
        "shrink-0 bg-card",
        interactive &&
          "touch-none cursor-pointer outline-none transition-colors hover:border-ring focus-visible:border-ring",
        dragging && "opacity-40",
      )}
      role={interactive ? "button" : undefined}
      data-open-record-id={interactive ? lead.recordID : undefined}
      tabIndex={interactive ? 0 : undefined}
      aria-labelledby={interactive ? titleId : undefined}
      onClick={interactive && !dragging ? () => onSelect?.(lead) : undefined}
      onKeyDown={
        interactive
          ? (event) => {
              if (event.key === "Enter" && !dragging) {
                event.preventDefault();
                onSelect?.(lead);
              }
            }
          : undefined
      }
    >
      <CardHeader className="gap-2">
        <CardTitle
          id={interactive ? titleId : undefined}
          className="min-w-0 break-words text-sm leading-snug"
        >
          {title}
          {interactive ? (
            <span className="sr-only"> Открыть сделку</span>
          ) : null}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="flex flex-wrap gap-1.5">
          <Badge variant="secondary">
            {String(stage.name ?? stage.code ?? stage.recordID)}
          </Badge>
          {cardPreferences.source && labels.source ? (
            <Badge variant="outline">{labels.source}</Badge>
          ) : null}
        </div>
        <dl className="grid gap-2 text-xs">
          {cardPreferences.owner && labels.owner ? (
            <LeadCardValue label="Ответственный">{labels.owner}</LeadCardValue>
          ) : null}
          {cardPreferences.branch && labels.branch ? (
            <LeadCardValue label="Филиал">{labels.branch}</LeadCardValue>
          ) : null}
          {cardPreferences.service && labels.service ? (
            <LeadCardValue label="Услуга">{labels.service}</LeadCardValue>
          ) : null}
          {cardPreferences.nextContact && lead.next_contact_at ? (
            <LeadCardValue label="Следующий контакт" numeric>
              {dateLabel(lead.next_contact_at, timeZone, true)}
            </LeadCardValue>
          ) : null}
          {cardPreferences.preferredAt && lead.preferred_at ? (
            <LeadCardValue label="Желаемое время" numeric>
              {dateLabel(lead.preferred_at, timeZone, true)}
            </LeadCardValue>
          ) : null}
          {cardPreferences.origin &&
          lead.origin &&
          presentationFieldValueVisibility("origin", lead.origin) ? (
            <LeadCardValue label="Способ обращения">
              {String(lead.origin)}
            </LeadCardValue>
          ) : null}
          {cardPreferences.note && lead.note ? (
            <div className="grid gap-1">
              <dt className="text-muted-foreground">Комментарий</dt>
              <dd className="whitespace-pre-wrap break-words">
                {String(lead.note)}
              </dd>
            </div>
          ) : null}
        </dl>
      </CardContent>
    </Card>
  );
}

function LeadCardValue({
  label,
  children,
  numeric = false,
}: {
  label: string;
  children: ReactNode;
  numeric?: boolean;
}) {
  return (
    <div className="flex min-w-0 justify-between gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd
        className={cn(
          "min-w-0 text-right",
          numeric ? "whitespace-normal break-words tabular-nums" : "truncate",
        )}
      >
        {children}
      </dd>
    </div>
  );
}
