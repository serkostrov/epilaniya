import {requireThat} from './errors.mjs';
export function integer(value,name='amount') {
  requireThat(typeof value!=='number'||Number.isSafeInteger(value),'INVALID_INTEGER',`Поле ${name}: требуется точное целое число`);
  const s=String(value??'');requireThat(/^-?\d+$/.test(s),'INVALID_INTEGER',`Поле ${name}: требуется целое число`);
  const n=BigInt(s); requireThat(n>=-999999999999999n&&n<=999999999999999n,'AMOUNT_TOO_LARGE',`Поле ${name}: превышен допустимый размер`);
  return n;
}
export function positive(value,name='amount') { const n=integer(value,name);requireThat(n>0n,'POSITIVE_REQUIRED',`Поле ${name} должно быть положительным`);return n; }
export function quantity(value) { const s=String(value);requireThat(/^\d+(\.\d{1,4})?$/.test(s),'INVALID_QUANTITY','Количество: положительное число с точностью до 4 знаков');const [a,b='']=s.split('.');const n=BigInt(a)*10000n+BigInt(b.padEnd(4,'0'));requireThat(n>0n,'INVALID_QUANTITY','Количество должно быть положительным');return n; }
export function nonnegativeQuantity(value) {const s=String(value);requireThat(/^\d+(\.\d{1,4})?$/.test(s),'INVALID_QUANTITY','Количество: неотрицательное число с точностью до 4 знаков');const [a,b='']=s.split('.');return BigInt(a)*10000n+BigInt(b.padEnd(4,'0'));}
export const quantityString=n=>`${n/10000n}.${String(n%10000n).padStart(4,'0')}`;
export function roundDivide(n,d) { requireThat(d>0n,'INVALID_DIVISOR','Недопустимый делитель');return n<0n?-roundDivide(-n,d):(n+d/2n)/d; }
export function linePrice(base,qty,discount=0) { const price=integer(base),q=quantity(qty),bps=integer(discount);requireThat(price>=0n&&bps>=0n&&bps<=10000n,'INVALID_PRICE','Недопустимая цена или скидка');const gross=roundDivide(price*q,10000n);const final=roundDivide(gross*(10000n-bps),10000n);return{gross,final,discount:gross-final}; }
export function allocate(total,weights) {
  total=integer(total);requireThat(total>=0n&&weights.length>0,'INVALID_ALLOCATION','Не заданы доли распределения');
  weights=weights.map(w=>integer(w));const sum=weights.reduce((a,b)=>a+b,0n);requireThat(sum>0n&&weights.every(x=>x>=0n),'INVALID_ALLOCATION','Доли должны быть неотрицательны, сумма положительна');
  const parts=weights.map((w,i)=>({i,value:total*w/sum,remainder:total*w%sum}));let left=total-parts.reduce((a,b)=>a+b.value,0n);
  const order=[...parts].sort((a,b)=>a.remainder===b.remainder?a.i-b.i:a.remainder>b.remainder?-1:1);
  for(let i=0;left>0n;i++,left--)order[i%order.length].value++;
  return parts.map(p=>p.value);
}
export const sumMoney=(rows,key)=>rows.reduce((a,r)=>a+integer(r[key]??0,key),0n);
export function stable(value) { if(Array.isArray(value))return value.map(stable);if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(k=>[k,stable(value[k])]));return typeof value==='bigint'?value.toString():value; }

// Finite, non-Turing-complete formula language; amounts in minor units and quantities as integers chosen by the component.
export function evaluateFormula(expr,vars,depth=0) {
  requireThat(depth<20,'FORMULA_TOO_DEEP','Формула слишком сложна');
  if(typeof expr==='number'||typeof expr==='string')return integer(expr);
  requireThat(expr&&typeof expr==='object'&&!Array.isArray(expr),'INVALID_FORMULA','Недопустимая формула');
  if(expr.var!==undefined){requireThat(Object.hasOwn(vars,expr.var),'UNKNOWN_VARIABLE',`Неизвестная переменная: ${expr.var}`);return integer(vars[expr.var]);}
  const allowed=['add','sub','mul','div','min','max','gte','gt','eq','if'];requireThat(allowed.includes(expr.op)&&Array.isArray(expr.args),'INVALID_FORMULA','Недопустимая операция формулы');
  const args=expr.args.map(a=>evaluateFormula(a,vars,depth+1));
  requireThat(args.length>0&&args.length<=20,'INVALID_FORMULA','Недопустимое число аргументов');
  switch(expr.op){case'add':return args.reduce((a,b)=>a+b,0n);case'sub':requireThat(args.length===2,'INVALID_FORMULA','sub требует два аргумента');return args[0]-args[1];case'mul':return args.reduce((a,b)=>a*b,1n);case'div':requireThat(args.length===2&&args[1]!==0n,'DIVISION_BY_ZERO','Нулевой делитель');return roundDivide(args[0]*(args[1]<0n?-1n:1n),args[1]<0n?-args[1]:args[1]);case'min':return args.reduce((a,b)=>a<b?a:b);case'max':return args.reduce((a,b)=>a>b?a:b);case'gte':return args[0]>=args[1]?1n:0n;case'gt':return args[0]>args[1]?1n:0n;case'eq':return args[0]===args[1]?1n:0n;case'if':requireThat(args.length===3,'INVALID_FORMULA','if требует три аргумента');return args[0]!==0n?args[1]:args[2];}
}
