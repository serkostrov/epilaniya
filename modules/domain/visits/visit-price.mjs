import {integer,quantity,linePrice,roundDivide} from '../math.mjs';
import {requireThat} from '../errors.mjs';

// A saved visit amount is the agreed price. Missing source percentages must
// not turn that amount into a new catalogue price or a client's current discount.
export function visitLinePrice(previous,line,base,qty,fallbackDiscount='0') {
 const unchanged=previous&&previous.service_id===line.serviceId&&
  quantity(previous.quantity??'1')===quantity(qty)&&
  line.unitPriceMinor==null&&line.discountBps==null&&
  previous.final_amount_minor!=null;
 if(!unchanged)return {...linePrice(base,qty,line.discountBps??fallbackDiscount),discountBps:String(line.discountBps??fallbackDiscount),snapshotPreserved:false};
 const gross=linePrice(base,qty,'0').gross,final=integer(previous.final_amount_minor);
 requireThat(final>=0n&&final<=gross,'VISIT_PRICE_INVALID','Сохранённая стоимость услуги требует уточнения',409);
 const discountBps=gross===0n?'0':roundDivide((gross-final)*10000n,gross).toString();
 return {gross,final,discount:gross-final,discountBps,snapshotPreserved:true};
}
