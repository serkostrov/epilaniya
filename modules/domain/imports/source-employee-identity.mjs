import {createHash} from 'node:crypto';
import {stable} from '../math.mjs';

export const normalizedEmployeeName=value=>typeof value==='string'
 ?value.normalize('NFKC').trim().replace(/\s+/gu,' ').toLocaleLowerCase('ru').replaceAll('ё','е'):'';
const word=/^\p{L}{2,}(?:-\p{L}{2,})*$/u;
const supported=words=>words.every(value=>word.test(value))&&(words.length===2||
 words.length===3&&/(?:ич|на)$/u.test(words[2])||
 words.length===4&&['оглы','кызы','гызы'].includes(words[3]));
export const employeeIdentitySnapshot=row=>({id:row.recordID,revision:row.revision,
 digest:createHash('sha256').update(JSON.stringify(stable(row))).digest('hex')});

/** Resolve against the whole network before branch membership or reader ACL. */
export function resolveEmployeeIdentity({employees,branchEmployeeIds,rawName,verifiedAliases=[]}){
 const name=normalizedEmployeeName(rawName),words=name.split(' '),matches=new Map();
 const add=(employee,method)=>{
  const found=matches.get(employee.recordID)??{employee,methods:new Set()};
  found.methods.add(method);matches.set(employee.recordID,found);
 };
 for(const employee of employees){
  const canonical=normalizedEmployeeName(employee.full_name),full=canonical.split(' ');
  if(!name)continue;
  if(name===canonical)add(employee,'exact_full_name');
  // Unsupported canonical patronymics still count as collisions. Validate the
  // sole candidate only after gathering every possible first-two-word match.
  if(words.length===2&&words.every(value=>word.test(value))){
   if(words[0]===full[0]&&words[1]===full[1])add(employee,'two_word_prefix');
   if(words[0]===full[1]&&words[1]===full[0])add(employee,'two_word_reverse');
  }
 }
 const aliases=verifiedAliases.filter(alias=>name&&normalizedEmployeeName(alias.sourceName)===name);
 const aliasIds=new Set(aliases.map(alias=>alias.employeeId));
 const invalidAlias=aliases.some(alias=>alias.valid===false||!employees.some(employee=>employee.recordID===alias.employeeId));
 for(const alias of aliases){
  const employee=employees.find(employee=>employee.recordID===alias.employeeId);
  if(alias.valid!==false&&employee)add(employee,'verified_source_alias');
 }
 const candidates=[...matches.values()].sort((a,b)=>a.employee.recordID.localeCompare(b.employee.recordID));
 const ambiguous=invalidAlias||aliasIds.size>1||candidates.length>1;
 const match=!ambiguous&&candidates.length===1?candidates[0]:null;
 const eligible=match&&(match.methods.has('exact_full_name')||match.methods.has('verified_source_alias')||
  supported(normalizedEmployeeName(match.employee.full_name).split(' ')));
 const employee=eligible&&branchEmployeeIds.has(match.employee.recordID)?match.employee:null;
 return{employee,evidence:{method:ambiguous?'ambiguous_identity':!match?'unresolved':!eligible?'unsupported_canonical_name':!employee?'employee_outside_branch':'unique_identity',
  candidates:candidates.map(({employee,methods})=>({...employeeIdentitySnapshot(employee),methods:[...methods].sort()})),
  aliasUsed:!!employee&&match.methods.has('verified_source_alias'),aliases:aliases.map(alias=>({...alias}))}};
}
