import {requireSameLeadPipeline} from './lead-pipeline-scope.mjs';
import { authorizeCommand, requireRecord } from '../access/auth.mjs';
import { requireThat } from '../errors.mjs';
import { digest } from '../store.mjs';
import { createTransitionTasks, validateTaskEffect } from './sales-tasks.mjs';
import { safeDispatchLeadAutomation } from './lead-automation.mjs';

const ENTITY = 'lead_message';
const view = row => ({ recordID: row.recordID, fromStateId: String(row.from_state_id), toStateId: String(row.to_state_id), effectCodes: row.effect_codes_json ?? [], active: row.active === true });
async function snapshot(tx) {
  const rows = await tx.list('lifecycle_transitions', { where: { entity_kind: ENTITY }, limit: 101 });
  requireThat(rows.length <= 100, 'TOO_MANY_INCOMING_RULES', 'Не больше 100 правил входящих сообщений');
  const rules = rows.map(view).sort((a, b) => a.recordID.localeCompare(b.recordID));
  return { version: digest(rules), rules };
}
export async function readIncomingLeadRules(tx, actor) {
  authorizeCommand(actor, 'WF-24');
  return snapshot(tx);
}
export async function saveIncomingLeadRules(tx, actor, request) {
  authorizeCommand(actor, 'WF-24');
  requireThat(String(request.networkId) === tx.networkId, 'NETWORK_FORBIDDEN', 'Неверная сеть', 403);
  requireThat(Object.keys(request).every(key => ['networkId', 'mode', 'expectedVersion', 'rules'].includes(key)), 'INVALID_INCOMING_RULES', 'Неизвестный параметр правил');
  requireThat(Array.isArray(request.rules) && request.rules.length <= 100, 'INVALID_INCOMING_RULES', 'Правила должны быть списком до 100 записей');
  await tx.lock(`lead-pipeline:${tx.networkId}`);
  const current = await snapshot(tx);
  requireThat(request.expectedVersion === current.version, 'PIPELINE_VERSION_CONFLICT', 'Правила уже изменены; обновите данные', 409);
  const old = new Map(current.rules.map(rule => [rule.recordID, rule]));
  const used = new Set(), activeSources = new Set(), pairs = new Set(), plans = [];
  for (const rule of request.rules) {
    requireThat(rule && typeof rule === 'object' && !Array.isArray(rule) && Object.keys(rule).every(key => ['recordID', 'fromStateId', 'toStateId', 'effectCodes', 'active'].includes(key)), 'INVALID_INCOMING_RULE', 'Некорректное правило');
    if (rule.recordID) { requireThat(old.has(rule.recordID) && !used.has(rule.recordID), 'INVALID_INCOMING_RULE', 'Правило не найдено или повторяется'); used.add(rule.recordID); }
    requireThat(typeof rule.active === 'boolean' && Array.isArray(rule.effectCodes) && rule.effectCodes.length <= 10, 'INVALID_INCOMING_RULE', 'Укажите состояние и действия правила');
    for (const ref of [rule.fromStateId, rule.toStateId]) {
      requireThat(typeof ref === 'string' && /^\d+$/.test(ref), 'INVALID_INCOMING_STAGE', 'Выберите этап');
      const state = await tx.get('lifecycle_states', ref); requireRecord(actor, state);
      requireThat(state.entity_kind === 'lead' && !state.is_terminal && (!rule.active || state.active), 'INVALID_INCOMING_STAGE', 'Входящее сообщение переводит открытую заявку между активными незакрытыми этапами');
    }
    await requireSameLeadPipeline(tx,{stage_id:rule.fromStateId},await tx.get('lifecycle_states',rule.toStateId));
    const pair = `${rule.fromStateId}:${rule.toStateId}`;
    const existingPair = current.rules.find(oldRule => oldRule.fromStateId === rule.fromStateId && oldRule.toStateId === rule.toStateId);
    requireThat(!pairs.has(pair) && (!existingPair || existingPair.recordID === rule.recordID), 'DUPLICATE_INCOMING_RULE', 'Правило между этими этапами уже существует. Измените или включите его.', 409);
    pairs.add(pair);
    if (rule.active) { requireThat(!activeSources.has(rule.fromStateId), 'AMBIGUOUS_INCOMING_RULE', 'Для одного этапа можно включить одно правило входящих сообщений'); activeSources.add(rule.fromStateId); }
    const effects = rule.effectCodes.map(validateTaskEffect);
    requireThat(effects.every(effect => effect.assignment !== 'actor'), 'INVALID_INCOMING_ASSIGNEE', 'Выберите ответственного заявки или оставьте задачу без назначения');
    plans.push({ ...rule, effectCodes: effects });
  }
  for (const plan of plans) {
    const fields = { entity_kind: ENTITY, from_state_id: plan.fromStateId, to_state_id: plan.toStateId, action_code: 'incoming_message', allowed_role_ids_json: [], conditions_json: [], effect_codes_json: plan.effectCodes, active: plan.active };
    if (plan.recordID) {
      if (digest(view({ recordID: plan.recordID, ...fields })) !== digest(old.get(plan.recordID))) await tx.update('lifecycle_transitions', plan.recordID, fields, { audit: true });
    } else await tx.create('lifecycle_transitions', fields, { audit: true });
  }
  for (const rule of current.rules) if (!used.has(rule.recordID) && rule.active) await tx.update('lifecycle_transitions', rule.recordID, { active: false }, { audit: true });
  return { incomingRules: await snapshot(tx) };
}

/** Invoked only inside an authenticated, deduplicated inbound message transaction. */
export async function applyIncomingLeadRules(tx, actor, lead, message) {
  requireRecord(actor, lead); requireRecord(actor, message);
  requireThat(message.direction === 'in' && message.client_id === lead.client_id, 'INCOMING_LEAD_MISMATCH', 'Сообщение принадлежит другому клиенту', 409);
  const current = await tx.get('leads', lead.recordID, { lock: true });
  await tx.lock(`lead-pipeline:${tx.networkId}`);
  const rules = await tx.list('lifecycle_transitions', { where: { entity_kind: ENTITY, from_state_id: current.stage_id, active: 'true' }, limit: 2 });
  if (!rules.length) return { lead: current, tasks: [] };
  if (rules.length !== 1) return { lead: current, tasks: [], requiresAttention: true, routingState: 'ambiguous_rule' };
  const rule = rules[0], target = await tx.get('lifecycle_states', rule.to_state_id);
  requireThat(target.active && target.entity_kind === 'lead' && !target.is_terminal, 'INVALID_INCOMING_STAGE', 'Целевой этап автоматизации недоступен');
  const source = await tx.get('lifecycle_states', current.stage_id);
  requireThat(!source.is_terminal && !current.closed_at, 'INCOMING_LEAD_CLOSED', 'Заявка уже закрыта', 409);
  await requireSameLeadPipeline(tx,current,target);
  const updated = String(current.stage_id) === String(target.recordID) ? current : await tx.update('leads', current.recordID, { stage_id: target.recordID }, { expectedRevision: current.revision, audit: true });
  const tasks = await createTransitionTasks(tx, actor, updated, { ...rule, recordID: `${rule.recordID}:message:${message.recordID}` });
  const automation = updated === current ? null : await safeDispatchLeadAutomation(tx, actor, updated, 'stage_entered', { eventId: `entered:${updated.recordID}:${updated.revision}` });
  return { lead: automation?.lead ?? updated, tasks, ruleId: rule.recordID, ruleRevision: rule.revision, ...(automation ? { automation } : {}), ...(automation?.requiresAttention ? { requiresAttention: true } : {}) };
}
