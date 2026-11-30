import { authorizeCommand, localDateInZone, requireBranch, requireRecord } from '../access/auth.mjs';
import { requireThat } from '../errors.mjs';

const now = () => new Date().toISOString();
const has = (value, key) => Object.hasOwn(value, key);
const id = value => String(value ?? '');

export async function validateTaskAssignee(tx, actor, userId, branchId) {
  if (!userId) return null;
  requireThat(/^\d+$/.test(id(userId)), 'TASK_ASSIGNEE_INVALID', 'Выберите ответственного');
  const employees = await tx.list('employees', { where: { user_id: id(userId), status: 'active' }, limit: 100 });
  const day = branchId ? localDateInZone((await tx.get('branches', id(branchId))).timezone, new Date()) : null;
  for (const employee of employees) {
    requireRecord(actor, employee);
    if (!branchId) return id(userId);
    const assignments = await tx.list('employee_branches', { where: { employee_id: employee.recordID, branch_id: id(branchId), active: 'true' }, limit: 100 });
    if (assignments.some(row => row.valid_from <= day && (!row.valid_to || row.valid_to >= day))) return id(userId);
  }
  requireThat(false, 'TASK_ASSIGNEE_INVALID', 'Ответственный не работает в выбранном филиале', 422);
}

export async function saveSalesTask(tx, actor, request) {
  authorizeCommand(actor, 'WF-13');
  requireThat(request.mode === 'task_save', 'INVALID_TASK_ACTION', 'Неизвестное действие с задачей');
  const allowed = new Set(['networkId', 'mode', 'taskId', 'expectedRevision', 'leadId', 'clientId', 'branchId', 'title', 'dueAt', 'assignedTo', 'done']);
  for (const key of Object.keys(request)) requireThat(allowed.has(key), 'INVALID_TASK_FIELD', 'Неизвестное поле задачи', 422, { field: key });
  const current = request.taskId ? await tx.get('sales_tasks', request.taskId, { lock: true }) : null;
  if (current) {
    requireRecord(actor, current);
    requireThat(Number.isInteger(request.expectedRevision) && request.expectedRevision > 0, 'REVISION_REQUIRED', 'Передайте версию задачи');
    requireThat(current.revision === request.expectedRevision, 'REVISION_CONFLICT', 'Задача уже изменена; обновите данные', 409);
  }
  const leadId = has(request, 'leadId') ? request.leadId : current?.lead_id;
  const lead = leadId ? await tx.get('leads', leadId) : null;
  if (lead) requireRecord(actor, lead);
  const clientId = lead?.client_id ?? request.clientId ?? current?.client_id;
  requireThat(clientId, 'TASK_CLIENT_REQUIRED', 'Выберите заявку или клиента');
  if (lead && has(request, 'clientId')) requireThat(id(request.clientId) === id(lead.client_id), 'TASK_CLIENT_MISMATCH', 'Заявка принадлежит другому клиенту', 409);
  const client = await tx.get('clients', clientId); requireRecord(actor, client);
  requireThat(client.active && !client.merged_into_id, 'CLIENT_INACTIVE', 'Клиент неактивен');
  const branchId = lead ? lead.branch_id ?? null : request.branchId ?? current?.branch_id ?? null;
  if (lead && has(request, 'branchId')) requireThat(id(request.branchId) === id(branchId), 'TASK_BRANCH_MISMATCH', 'Филиал задачи определяется заявкой', 409);
  if (branchId) { requireBranch(actor, branchId); const branch = await tx.get('branches', branchId); requireThat(branch.active !== false, 'BRANCH_INACTIVE', 'Филиал отключён'); }
  const patch = { client_id: id(clientId), lead_id: lead ? id(lead.recordID) : null, branch_id: branchId };
  if (!current || has(request, 'title')) {
    requireThat(typeof request.title === 'string' && request.title.trim() && request.title.length <= 500, 'TASK_TITLE_REQUIRED', 'Укажите задачу (до 500 символов)');
    patch.title = request.title.trim();
  }
  if (has(request, 'dueAt')) {
    requireThat(request.dueAt === null || typeof request.dueAt === 'string' && !Number.isNaN(Date.parse(request.dueAt)), 'TASK_DUE_INVALID', 'Укажите корректный срок');
    patch.due_at = request.dueAt === null ? null : new Date(request.dueAt).toISOString();
  }
  if (has(request, 'assignedTo') || !current || id(current.branch_id) !== id(branchId)) patch.assigned_to = await validateTaskAssignee(tx, actor, has(request, 'assignedTo') ? request.assignedTo : current?.assigned_to, branchId);
  if (has(request, 'done')) {
    requireThat(typeof request.done === 'boolean', 'TASK_DONE_INVALID', 'Некорректное состояние задачи');
    patch.done_at = request.done ? current?.done_at ?? now() : null;
  }
  return { task: current ? await tx.update('sales_tasks', current.recordID, patch, { expectedRevision: request.expectedRevision, audit: true }) : await tx.create('sales_tasks', { ...patch, done_at: patch.done_at ?? null }, { audit: true }) };
}

export function validateTaskEffect(effect) {
  requireThat(effect && typeof effect === 'object' && !Array.isArray(effect) && effect.code === 'create_task', 'INVALID_TRANSITION_EFFECTS', 'Выберите поддерживаемое действие');
  requireThat(Object.keys(effect).every(key => ['code', 'title', 'dueInMinutes', 'assignment'].includes(key)), 'INVALID_TRANSITION_EFFECTS', 'Неизвестный параметр действия');
  requireThat(typeof effect.title === 'string' && effect.title.trim() && effect.title.length <= 500, 'INVALID_TRANSITION_EFFECTS', 'Укажите название задачи');
  requireThat(Number.isInteger(effect.dueInMinutes) && effect.dueInMinutes >= 0 && effect.dueInMinutes <= 525600, 'INVALID_TRANSITION_EFFECTS', 'Срок задачи: от 0 до 525600 минут');
  requireThat(['lead_responsible', 'actor', 'unassigned'].includes(effect.assignment), 'INVALID_TRANSITION_EFFECTS', 'Выберите ответственного за задачу');
  return structuredClone(effect);
}

export async function createTransitionTasks(tx, actor, lead, rule) {
  const tasks = [];
  for (const [index, effect] of (rule.effect_codes_json ?? []).entries()) {
    // Legacy entries remain preserved by the editor; only registered effects execute.
    if (effect?.code !== 'create_task') continue;
    validateTaskEffect(effect);
    const key = `transition:${rule.recordID}:lead:${lead.recordID}:revision:${lead.revision}:effect:${index}`;
    await tx.lock(`task:${tx.networkId}:${key}`);
    const prior = await tx.list('sales_tasks', { where: { dedupe_key: key }, limit: 1 });
    if (prior.length) { tasks.push(prior[0]); continue; }
    let userId = effect.assignment === 'actor' ? actor.id : null;
    if (effect.assignment === 'lead_responsible' && lead.responsible_employee_id) {
      const employee = await tx.get('employees', lead.responsible_employee_id); requireRecord(actor, employee);
      userId = employee.user_id;
    }
    const assigned = await validateTaskAssignee(tx, actor, userId, lead.branch_id);
    tasks.push(await tx.create('sales_tasks', { client_id: lead.client_id, lead_id: lead.recordID, branch_id: lead.branch_id, title: effect.title.trim(), due_at: new Date(Date.now() + effect.dueInMinutes * 60000).toISOString(), assigned_to: assigned, done_at: null, dedupe_key: key }, { audit: true }));
  }
  return tasks;
}
