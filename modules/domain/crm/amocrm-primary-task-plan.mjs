import {validateAutomationRule} from './lead-automation-config.mjs';
import {digest} from '../store.mjs';

// Source timings are minutes: delay after entering the stage / task deadline.
const definitions = [
 ['28946235','assigned',0,360,'Необходимо проквалифицировать клиента.','Связаться'],
 ['28946239','qualified',0,4320,'Необходимо назначить пробную процедуру клиенту','Записать'],
 ['32329283','qualified',5760,120,'Сделка зависла! Проконтролируй ответственного менеджера.','ОКК'],
 ['32329289','confirmed',4320,120,'Сделка зависла! Необходимо проконтролировать ответственного менеджера.','ОКК'],
 ['32329279','new',1440,60,'Сделка зависла! Проконтролируй ответственного менеджера.','ОКК'],
 ['32329281','assigned',1440,120,'Получена новая заявка! Ответственный не квалифицировал еще','ОКК'],
 ['32329285','qualified',7200,120,'Сделка зависла в квалифицированном ! Необходимо проконтролировать ответственного менеджера','ОКК'],
 ['32329291','confirmed',5760,120,'Сделка зависла! Необходимо проконтролировать ответственного менеджера.','ОКК'],
];
const numericId = value => typeof value === 'string' && /^[1-9]\d*$/.test(value);
const fail = message => { throw new Error(message); };

/** Pure offline proposal. stages use the scoped pipeline API's recordID/code/active shape. */
export function planAmocrmPrimaryTasks({networkId, snapshot, stages}) {
 if (!numericId(networkId) || !snapshot || !Array.isArray(snapshot.rules) || !Array.isArray(stages)) fail('INVALID_PLAN_INPUT');
 if (typeof snapshot.version !== 'string' || snapshot.version !== digest(snapshot.rules)) fail('INVALID_SNAPSHOT_VERSION');
 if (snapshot.rules.length + definitions.length > 500) fail('AUTOMATION_RULE_LIMIT');
 const sourceIds = new Set(), ruleIds = new Set();
 for (const rule of snapshot.rules) {
  validateAutomationRule(rule);
  if (ruleIds.has(rule.id)) fail('DUPLICATE_RULE_ID');
  ruleIds.add(rule.id);
  if (rule.sourceRuleId !== undefined) {
   if (sourceIds.has(rule.sourceRuleId)) fail('DUPLICATE_SOURCE_RULE_ID');
   sourceIds.add(rule.sourceRuleId);
  }
 }
 const stageIds = new Map();
 for (const suffix of new Set(definitions.map(row => row[1]))) {
  const code = `amo_primary_${suffix}`;
  const matches = stages.filter(stage => stage?.code === code);
  if (matches.length !== 1 || matches[0].active !== true || !numericId(matches[0].recordID) || matches[0].isTerminal !== false || matches[0].pipelineCode !== 'primary' || matches[0].sourcePipelineId != null && matches[0].sourcePipelineId !== '5298880') fail(`INVALID_STAGE:${code}`);
  if (stages.filter(stage => stage?.recordID === matches[0].recordID).length !== 1) fail('DUPLICATE_STAGE_ID');
  if ([...stageIds.values()].includes(matches[0].recordID)) fail('DUPLICATE_STAGE_ID');
  stageIds.set(code, matches[0].recordID);
 }
 const additions = definitions.map(([sourceRuleId, suffix, delayMinutes, dueInMinutes, title, taskType]) => {
  if (sourceIds.has(sourceRuleId)) fail(`DUPLICATE_SOURCE_RULE_ID:${sourceRuleId}`);
  const id = `amo-primary-task:${sourceRuleId}`;
  if (ruleIds.has(id)) fail(`DUPLICATE_RULE_ID:${id}`);
  const stageCode = `amo_primary_${suffix}`;
  const rule = {id, sourceRuleId, name:title, event:'created_or_entered', stageIds:[stageIds.get(stageCode)], predicate:{}, delayMinutes, effects:[{code:'create_task',title,dueInMinutes,assignment:'lead_responsible',taskType}], enabled:false, version:1};
  validateAutomationRule(rule);
  return {stageCode, rule};
 });
 return {
  plan: {networkId, expectedVersion:snapshot.version, existingCount:snapshot.rules.length, additions:structuredClone(additions)},
  request: {networkId, mode:'lead_automation_rules', expectedVersion:snapshot.version, rules:structuredClone([...snapshot.rules, ...additions.map(item => item.rule)])},
 };
}
