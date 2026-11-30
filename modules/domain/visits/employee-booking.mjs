// Legacy assignments without this field retain their previous booking behavior.
// A decoded explicit false must never fall back to can_receive_visits.
export const acceptsOnlineVisits = assignment =>
 assignment.can_receive_visits === true &&
 (assignment.online_available ?? assignment.can_receive_visits) === true;
