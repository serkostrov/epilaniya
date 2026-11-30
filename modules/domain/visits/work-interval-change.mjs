/** Half-open time removed from a range. Inputs are canonical persisted/request instants. */
function subtract(range, keep) {
 const start=Date.parse(range.starts_at),end=Date.parse(range.ends_at);
 const keepStart=Date.parse(keep.starts_at),keepEnd=Date.parse(keep.ends_at);
 const parts=[];
 if(start<Math.min(end,keepStart))parts.push([start,Math.min(end,keepStart)]);
 if(Math.max(start,keepEnd)<end)parts.push([Math.max(start,keepEnd),end]);
 return parts.map(([from,to])=>({starts_at:new Date(from).toISOString(),ends_at:new Date(to).toISOString()}));
}
/** Only disappearing work or newly blocked time can disturb existing bookings. */
export function workIntervalChangeRanges(old,next) {
 if(next.kind==='online_block')return old?.kind==='work'?[old]:[];
 if(old?.kind==='online_block')return next.kind==='work'?[]:[next];
 if(!old)return next.kind==='work'?[]:[next];
 if(old.kind==='work')return next.kind==='work'?subtract(old,next):[old,next];
 return next.kind==='work'?[]:subtract(next,old);
}
