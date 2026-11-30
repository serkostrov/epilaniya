import { futureSlots, SLOT_FRESHNESS_MS } from "./read-state";
export type ReadSlotDay<S extends {startsAt:string}, Q> = {
  date:string; slots:S[]; quote:Q|null; status:"ready"|"error";
  pageDate:string; refreshedAt:number; error?:string;
};
export function readySlotPage<S extends {startsAt:string}, Q extends {date:string;slots:S[]}>(days:Q[], pageDate:string, now=Date.now()):ReadSlotDay<S,Q>[] {
  return days.map(day=>({date:day.date,slots:futureSlots(day.slots,now),quote:day,status:"ready",pageDate,refreshedAt:now}));
}
export function slotDayIsFresh(day:{status:string;refreshedAt:number}|undefined, now=Date.now()) {
  return !!day && day.status==="ready" && now>=day.refreshedAt && now-day.refreshedAt<SLOT_FRESHNESS_MS;
}
/** Refresh pages shown to the user and the selected date; do not repeat empty nearest-search history. */
export function visibleSlotPages<S extends {startsAt:string},Q>(days:ReadSlotDay<S,Q>[],selectedDate:string) {
  const pages=[...new Set(days.filter(day=>day.slots.length||day.status==="error"||day.date===selectedDate).map(day=>day.pageDate))];
  return pages.length ? pages : days.length ? [days[days.length-1].pageDate] : [];
}
export function mergeSlotPage<S extends {startsAt:string},Q>(days:ReadSlotDay<S,Q>[],pageDate:string, replacement:ReadSlotDay<S,Q>[]) {
  return [...days.filter(day=>day.pageDate!==pageDate),...replacement].sort((a,b)=>a.date.localeCompare(b.date));
}
