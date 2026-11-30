import {localDateInZone} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';

export async function guardPostingDate(tx,date,branchId){
 const instant=new Date(date);requireThat(!Number.isNaN(instant.getTime()),'INVALID_DATE','Некорректная дата операции');
 requireThat(instant.getTime()<=Date.now(),'FUTURE_POSTING_FORBIDDEN','Факт нельзя провести будущей датой');
 requireThat(typeof branchId==='string'&&branchId.length>0,'BRANCH_REQUIRED','Укажите филиал');
 const branch=await tx.get('branches',branchId);
 requireThat(branch.network_id===tx.networkId,'NETWORK_FORBIDDEN','Филиал относится к другой сети',403);
 requireThat(typeof branch.timezone==='string'&&branch.timezone.trim(),'BRANCH_TIMEZONE_REQUIRED','Не указан часовой пояс филиала',503);
 let day;try{day=localDateInZone(branch.timezone,instant);}catch(error){if(!(error instanceof RangeError))throw error;requireThat(false,'BRANCH_TIMEZONE_INVALID','Некорректный часовой пояс филиала',503);}
 const periods=await tx.list('payroll_periods',{limit:100000});
 requireThat(!periods.some(p=>['approved','closed'].includes(p.state)&&p.period_from<=day&&p.period_to>=day),'PERIOD_CLOSED','Период закрыт; оформите корректировку текущей датой',409);
}
