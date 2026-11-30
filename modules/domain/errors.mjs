export class DomainError extends Error {
  constructor(code,message,status=422,details={}) { super(message); this.name='DomainError';this.code=code;this.status=status;this.details=details; }
}
export function requireThat(ok,code,message,status=422,details={}) { if(!ok) throw new DomainError(code,message,status,details); }
export const failure=e=>e instanceof DomainError ? {status:e.status,error:{code:e.code,message:e.message,details:e.details}} : {status:500,error:{code:'INTERNAL_ERROR',message:'Внутренняя ошибка; операция не проведена'}};
export function databaseError(e) {
  if(e instanceof DomainError) return e;
  if(['CERTIFICATE_PRIVATE_UNAVAILABLE','CERTIFICATE_PRIVATE_INVALID','CERTIFICATE_PRIVATE_CONFLICT'].includes(e.code))return new DomainError(e.code,e.code==='CERTIFICATE_PRIVATE_CONFLICT'?'Исходная операция сертификата изменена':'Операция сертификата временно недоступна; сохраните исходный запрос',e.status??503);
  if(e instanceof RangeError&&e.message==='Invalid time value')return new DomainError('INVALID_DATE','Некорректная дата или время');
  if(e.code==='23P01') return new DomainError('SLOT_CONFLICT','Мастер или аппарат уже занят',409);
  if(e.code==='23505') return new DomainError('DUPLICATE','Такая запись уже существует',409);
  if(e.code==='23514') return new DomainError('CONSTRAINT_VIOLATION','Операция нарушает ограничения данных',422);
  if(e.code==='40001'||e.code==='40P01'||e.code==='55P03') return new DomainError('CONCURRENT_UPDATE','Данные изменяются другим пользователем; повторите операцию с тем же ключом',409);
  return e;
}
