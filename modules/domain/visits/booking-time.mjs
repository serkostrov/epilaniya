import {requireThat} from '../errors.mjs';

// The origin of an existing online booking does not restrict a staff reschedule.
export function usesConfiguredBookingWindow(visit){
 return Boolean(visit.series_id||visit.source_legacy_visit_id||['import','integration'].includes(visit.origin));
}

export function requireMinuteStart(startsAt){
 requireThat(Date.parse(startsAt)%60000===0,'SLOT_STEP','Укажите время начала с точностью до минуты');
}
