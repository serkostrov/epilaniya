import test from 'node:test';
import assert from 'node:assert/strict';
import {rawRule} from './payroll-crm-fixture.mjs';
import {calculateYclientsPayroll} from '../../modules/domain/payroll/payroll-yclients-calculator.mjs';

// This checks arithmetic only. It does not establish an import proof for a product.
test('a product revaluation is the difference between retail price and consumed value',()=>{
 const rule=rawRule();Object.assign(rule.deductions,{costBeforeDiscount:true,discount:true,promotionDiscount:true});
 const fact={sourceKey:'synthetic',sourceTenant:'200',employeeId:'30',workDate:'2026-11-05',kind:'service',sourceItemId:'700',sourceCategoryId:'900',quantity:'1',attended:true,retailGrossMinor:'10000',packageRevaluationMinor:'4000',grossMinor:'6000',packageMinor:'6000',discountMode:'combined_manual_and_promotion',combinedDiscountMinor:'0'};
 const input={rule,facts:[fact],employeeId:'30',dateFrom:'2026-11-05',dateTo:'2026-11-05',coverage:{verified:true,complete:true,sourceTenant:'200',employeeId:'30',dateFrom:'2026-11-05',dateTo:'2026-11-05'}};
 const result=calculateYclientsPayroll(input);assert.equal(result.totalMinor,'600');assert.equal(result.lines[0].baseMinor,'6000');
 fact.packageRevaluationMinor='6000';const invalid=calculateYclientsPayroll(input);assert.equal(invalid.totalMinor,null);assert.ok(invalid.issues.some(issue=>issue.code==='PACKAGE_VALUATION_MISMATCH'));
});
