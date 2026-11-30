// The original import is immutable evidence. Operational dates can change.
export function payrollAssignmentCorrection(row){
 const change=row.individual_parameters_json?.sourceAssignmentCorrection;
 return change?.validFrom===row.valid_from && typeof change.operationId==='string' &&
  /^[1-9]\d*$/.test(change.operationId) && /^[a-f0-9]{64}$/.test(change.evidenceFileSha256 ?? '') ? change : null;
}

export function importedPayrollAssignment(row){
 if(payrollAssignmentCorrection(row))return null;
 if(!row.source_tenant&&!row.source_employee_id&&!row.source_assignment_key)return null;
 const original=row.individual_parameters_json?.importedDates;
 if(!original)return row;
 return{...row,valid_from:original.from,valid_to:original.to,individual_parameters_json:{}};
}
