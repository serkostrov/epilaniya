import {requireRecord} from '../access/auth.mjs';
import {requireThat} from '../errors.mjs';
import {verifySourceOpeningProduct} from '../imports/source-opening-product.mjs';

export async function requireLeadProductReference(tx,actor,lead,product){
 requireRecord(actor,product);
 requireThat(product.client_id===lead.client_id&&product.kind==='package','PRODUCT_CLIENT_MISMATCH','Нужен абонемент клиента заявки',409);
 requireThat(['active','exhausted','expired'].includes(product.state),'PRODUCT_REFERENCE_UNAVAILABLE','Абонемент требует проверки или заморожен',409);
 requireThat(product.allowed_branch_ids==null||Array.isArray(product.allowed_branch_ids)&&product.allowed_branch_ids.every(id=>typeof id==='string'&&/^[1-9]\d*$/.test(id)),'PRODUCT_BRANCH_FORBIDDEN','Область абонемента не подтверждена',403);
 requireThat(!product.allowed_branch_ids?.length||product.allowed_branch_ids.includes(lead.branch_id),'PRODUCT_BRANCH_FORBIDDEN','Абонемент недоступен в филиале заявки',403);
 const proof=await verifySourceOpeningProduct(tx,product);
 if(proof){
  const rules=product.configuration_snapshot_json?.rules??{},sourceRules=proof.source.rules_json??{};
  const sameBranches=ids=>Array.isArray(ids)&&ids.length===product.allowed_branch_ids.length&&new Set(ids).size===ids.length&&ids.every(id=>typeof id==='string'&&product.allowed_branch_ids.includes(id));
  requireThat(rules.rulesVerified===true&&sourceRules.rulesVerified===true&&sameBranches(rules.allowedBranchIds)&&sameBranches(sourceRules.allowedBranchIds),'SOURCE_OPENING_INVALID','Область и правила исходного абонемента не подтверждены',409);
 }
 return product;
}
