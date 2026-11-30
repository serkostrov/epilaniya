import {pipelineCode,pipelineName} from './lead-pipeline-scope.mjs';
import {readLeadAutomationRules} from './lead-automation-config.mjs';
import { authorizeCommand } from "../access/auth.mjs";
import { PROTECTED_HANDLES, nativeRoles } from "../access/access-policy.mjs";
import { requireThat } from "../errors.mjs";
import { validateTaskEffect } from "./sales-tasks.mjs";
import { digest } from "../store.mjs";

const MAX_STAGES = 100;
const MAX_TRANSITIONS = 1000;
const STAGE_KEYS = new Set([
  "recordID",
  "pipelineCode",
  "pipelineName",
  "sourcePipelineId",
  "sourceStatusId",
  "code",
  "name",
  "color",
  "sortOrder",
  "isInitial",
  "isTerminal",
  "occupiesSlot",
  "countsAsAttended",
  "active",
]);
const TRANSITION_KEYS = new Set([
  "recordID",
  "name",
  "fromStateId",
  "toStateId",
  "actionCode",
  "allowedRoleIds",
  "conditions",
  "effectCodes",
  "active",
]);
const SERVICE_HANDLES = new Set([
  "epilaniya-capability-reader",
  "epilaniya-access-manager",
  "epilaniya-application-guard",
  "epilaniya-widget-demo",
]);
const bool = (value) =>
  value === true || value === "true" || value === 1 || value === "1";
const clone = (value) =>
  value === undefined ? undefined : structuredClone(value);
const id = (value) => String(value ?? "");
const numericID = (value) =>
  /^\d+$/.test(String(value ?? "")) && String(value) !== "0";
const comparison = (value) => JSON.stringify(value);

function jsonArray(value, fallback = []) {
  if (value === undefined || value === null) return clone(fallback);
  if (Array.isArray(value)) return clone(value);
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : clone(fallback);
    } catch {
      return clone(fallback);
    }
  }
  return clone(fallback);
}

function stageView(row) {
  return {
    recordID: id(row.recordID),
    pipelineCode: pipelineCode(row),
    pipelineName: pipelineName(row),
    sourcePipelineId: row.source_pipeline_id ?? null,
    sourceStatusId: row.source_status_id ?? null,
    code: String(row.code ?? ""),
    name: String(row.name ?? ""),
    color: row.color ?? null,
    sortOrder: id(row.sort_order ?? 0),
    isInitial: bool(row.is_initial),
    isTerminal: bool(row.is_terminal),
    occupiesSlot: bool(row.occupies_slot),
    countsAsAttended: bool(row.counts_as_attended),
    active: bool(row.active),
  };
}

function transitionView(row) {
  const name =
    typeof row.name === "string" && row.name.trim() ? row.name : undefined;
  return {
    recordID: id(row.recordID),
    name,
    fromStateId: id(row.from_state_id),
    toStateId: id(row.to_state_id),
    actionCode: String(row.action_code ?? ""),
    allowedRoleIds: jsonArray(row.allowed_role_ids_json),
    conditions: jsonArray(row.conditions_json),
    effectCodes: jsonArray(row.effect_codes_json),
    active: bool(row.active),
  };
}

function sortRecords(rows) {
  return [...rows].sort(
    (a, b) =>
      Number(a.sortOrder ?? 0) - Number(b.sortOrder ?? 0) ||
      id(a.recordID).localeCompare(id(b.recordID), "en", { numeric: true }),
  );
}

function snapshotVersion(stages, transitions) {
  return digest({ stages, transitions });
}

async function humanRoles(tx) {
  const rows = await nativeRoles(tx);
  return rows
    .filter(
      (role) =>
        !role.archived_at &&
        !role.meta?.context &&
        !PROTECTED_HANDLES.has(role.handle) &&
        !SERVICE_HANDLES.has(role.handle) &&
        numericID(role.roleID),
    )
    .map((role) => ({
      roleID: id(role.roleID),
      handle: role.handle,
      name: role.name,
    }));
}

export async function readLeadPipeline(tx, actor) {
  authorizeCommand(actor, "WF-24");
  requireThat(numericID(tx.networkId), "NETWORK_REQUIRED", "Укажите сеть");
  const stageRows = await tx.list("lifecycle_states", {
    where: { entity_kind: "lead" },
    limit: MAX_STAGES + 1,
  });
  const transitionRows = await tx.list("lifecycle_transitions", {
    where: { entity_kind: "lead" },
    limit: MAX_TRANSITIONS + 1,
  });
  requireThat(
    stageRows.length <= MAX_STAGES,
    "TOO_MANY_STAGES",
    "Воронка содержит больше 100 этапов",
  );
  requireThat(
    transitionRows.length <= MAX_TRANSITIONS,
    "TOO_MANY_TRANSITIONS",
    "Воронка содержит больше 1000 переходов",
  );
  const stages = sortRecords(stageRows.map(stageView));
  const transitions = [...transitionRows.map(transitionView)].sort((a, b) =>
    id(a.recordID).localeCompare(id(b.recordID), "en", { numeric: true }),
  );
  return {
    version: snapshotVersion(stages, transitions),
    stages,
    transitions,
    roles: await humanRoles(tx),
    automation: await readLeadAutomationRules(tx, actor),
  };
}

function ensureObject(value, code, message) {
  requireThat(
    value && typeof value === "object" && !Array.isArray(value),
    code,
    message,
  );
}
function ensureKeys(value, keys, code) {
  for (const key of Object.keys(value))
    requireThat(keys.has(key), code, `Неизвестное поле ${key}`, 422, {
      field: key,
    });
}
function requiredString(value, code, message) {
  requireThat(typeof value === "string" && value.trim(), code, message);
  return value;
}
function optionalTransitionName(value, existing) {
  if (value === undefined) return existing;
  const name = requiredString(
    value,
    "TRANSITION_NAME_REQUIRED",
    "Укажите непустое название перехода",
  );
  requireThat(
    name.length <= 120,
    "TRANSITION_NAME_TOO_LONG",
    "Название перехода не должно быть длиннее 120 символов",
  );
  return name;
}
function optionalBool(value, existing, name) {
  if (value === undefined) return existing;
  requireThat(
    typeof value === "boolean",
    `INVALID_${name.toUpperCase()}`,
    `Поле ${name} должно быть логическим`,
  );
  return value;
}
function optionalString(value, existing, name) {
  if (value === undefined) return existing;
  if (value === null) return null;
  requireThat(
    typeof value === "string",
    `INVALID_${name.toUpperCase()}`,
    `Поле ${name} должно быть строкой`,
  );
  return value;
}

function codeForNew(value) {
  const code = requiredString(
    value,
    "STAGE_CODE_REQUIRED",
    "Укажите код этапа",
  );
  requireThat(
    /^[a-z][a-z0-9_-]{1,63}$/.test(code),
    "INVALID_STAGE_CODE",
    "Код этапа: латинские буквы, цифры, «_» или «-»",
  );
  return code;
}

function rolesFrom(value, code = "INVALID_ROLE_IDS") {
  requireThat(
    Array.isArray(value),
    code,
    "Роли перехода должны быть списком",
    422,
  );
  const result = value.map((item) => {
    requireThat(numericID(item), code, "Некорректный ID роли", 422);
    return id(item);
  });
  requireThat(
    new Set(result).size === result.length,
    "DUPLICATE_ROLE_ID",
    "Роль перехода указана повторно",
    422,
  );
  return result;
}

function validateNewConditions(value) {
  requireThat(
    Array.isArray(value),
    "INVALID_TRANSITION_CONDITIONS",
    "Условия перехода должны быть списком",
  );
  const validate = (condition) => {
    ensureObject(
      condition,
      "INVALID_TRANSITION_CONDITIONS",
      "Условие перехода должно быть объектом",
    );
    requireThat(
      typeof condition.field === "string" && condition.field.trim(),
      "INVALID_TRANSITION_CONDITIONS",
      "Условию нужен field",
    );
    requireThat(
      ["required", "equals"].includes(condition.op),
      "INVALID_TRANSITION_CONDITIONS",
      "Разрешены только условия required и equals",
    );
    if (condition.op === "equals")
      requireThat(
        Object.hasOwn(condition, "value"),
        "INVALID_TRANSITION_CONDITIONS",
        "Условию equals нужен value",
      );
  };
  value.forEach(validate);
  return clone(value);
}

function existingOrChangedConditions(value, oldValue) {
  requireThat(
    Array.isArray(value),
    "INVALID_TRANSITION_CONDITIONS",
    "Условия перехода должны быть списком",
  );
  return sameValue(value, oldValue)
    ? clone(oldValue)
    : validateNewConditions(value);
}

function validateNewEffects(value) {
  requireThat(
    Array.isArray(value),
    "INVALID_TRANSITION_EFFECTS",
    "Действия перехода должны быть списком",
  );
  requireThat(
    value.length <= 10,
    "INVALID_TRANSITION_EFFECTS",
    "Не больше 10 действий на переход",
  );
  return value.map(validateTaskEffect);
}

function sameValue(left, right) {
  return comparison(left) === comparison(right);
}

function existingEffects(value, oldValue) {
  requireThat(
    Array.isArray(value),
    "INVALID_TRANSITION_EFFECTS",
    "Действия перехода должны быть списком",
  );
  const legacy = oldValue.filter((effect) => effect?.code !== "create_task");
  requireThat(
    sameValue(
      value.filter((effect) => effect?.code !== "create_task"),
      legacy,
    ),
    "TRANSITION_EFFECTS_IMMUTABLE",
    "Ранее выполненные действия сохраняются без изменений",
    409,
  );
  requireThat(
    value.length <= Math.max(10, oldValue.length),
    "INVALID_TRANSITION_EFFECTS",
    "Не больше 10 действий на переход",
  );
  value
    .filter((effect) => effect?.code === "create_task")
    .forEach(validateTaskEffect);
  return clone(value);
}

async function leadsAtStage(tx, stageID) {
  return tx.list("leads", { where: { stage_id: id(stageID) }, limit: 1 });
}

async function requireNoIncomingRule(tx, stageID) {
  const rules = await tx.list("lifecycle_transitions", {
    where: { entity_kind: "lead_message", active: "true" },
    limit: 101,
  });
  requireThat(
    !rules.some(
      (rule) =>
        id(rule.from_state_id) === id(stageID) ||
        id(rule.to_state_id) === id(stageID),
    ),
    "INCOMING_STAGE_IN_USE",
    "Сначала отключите правило входящих сообщений для этого этапа",
    409,
  );
}

function stageFields(stage, index) {
  return {
    pipeline_code: stage.pipelineCode,
    pipeline_name: stage.pipelineName,
    source_pipeline_id: stage.sourcePipelineId,
    source_status_id: stage.sourceStatusId,
    code: stage.code,
    name: stage.name,
    color: stage.color,
    sort_order: String(index + 1),
    is_initial: stage.isInitial,
    is_terminal: stage.isTerminal,
    occupies_slot: stage.occupiesSlot,
    counts_as_attended: stage.countsAsAttended,
    active: stage.active,
  };
}

function checkStageInvariants(stages) {
  for (const stage of stages) {
    requireThat(stage.code.trim(), "STAGE_CODE_REQUIRED", "Укажите код этапа");
    requireThat(
      !stage.isInitial || !stage.isTerminal,
      "INITIAL_TERMINAL_CONFLICT",
      "Начальный этап не может быть конечным",
    );
    requireThat(
      !stage.isInitial || stage.active,
      "INITIAL_STAGE_INACTIVE",
      "Начальный этап должен быть активным",
    );
  }
  const groups = new Map();
  for(const stage of stages){
    const group=groups.get(stage.pipelineCode)??{name:stage.pipelineName,stages:[]};
    requireThat(group.name===stage.pipelineName,'PIPELINE_NAME_CONFLICT','Названия воронки различаются',409);
    group.stages.push(stage);groups.set(stage.pipelineCode,group);
  }
  requireThat(groups.get('default')?.stages.some(stage=>stage.active),'INITIAL_STATE_REQUIRED','Основная воронка должна оставаться активной');
  const sourcePairs=new Set();
  for(const stage of stages)if(stage.sourcePipelineId||stage.sourceStatusId){
    requireThat(stage.sourcePipelineId&&stage.sourceStatusId,'INVALID_SOURCE_ID','Нужна пара ID воронки и этапа');
    const pair=`${stage.sourcePipelineId}:${stage.sourceStatusId}`;
    requireThat(!sourcePairs.has(pair),'DUPLICATE_SOURCE_STAGE','Исходный этап сопоставлен повторно',409);sourcePairs.add(pair);
  }
  for(const group of groups.values())if(group.stages.some(stage=>stage.active))requireThat(
    group.stages.filter(stage=>stage.active&&stage.isInitial).length===1,
    'INITIAL_STATE_REQUIRED','Настройте один активный начальный этап каждой воронки');
}

function stateReference(value, stagesById, stagesByCode, newStageCodes, label) {
  const ref = requiredString(
    value,
    "STATE_REQUIRED",
    `Укажите состояние ${label}`,
  );
  if (numericID(ref)) {
    requireThat(
      stagesById.has(ref),
      "UNKNOWN_STAGE_ID",
      "Состояние не найдено",
      404,
      { field: label, id: ref },
    );
    return ref;
  }
  requireThat(
    ref.startsWith("code:"),
    "UNKNOWN_STAGE_ID",
    `Состояние ${label} должно быть native ID или code:<new-stage-code>`,
    422,
    { field: label },
  );
  const code = ref.slice(5);
  requireThat(
    newStageCodes.has(code) && stagesByCode.has(code),
    "UNKNOWN_STAGE_CODE",
    "Ссылка code: должна указывать на новый этап",
    422,
    { field: label, code },
  );
  return stagesByCode.get(code).recordID;
}

function actionBase(from, to) {
  const slug = (value) =>
    String(value)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 48) || "stage";
  return `lead_move_${slug(from)}_${slug(to)}`.slice(0, 120);
}

function generatedAction(from, to, used) {
  const base = actionBase(from, to);
  let candidate = base,
    index = 2;
  while (used.has(candidate)) {
    candidate = `${base}_${index++}`.slice(0, 120);
  }
  return candidate;
}

function checkTransitionKey(keys, transition) {
  const key = `${transition.fromStateId}:${transition.toStateId}:${transition.actionCode}`;
  requireThat(
    !keys.has(key),
    "DUPLICATE_TRANSITION",
    "Такой переход уже настроен",
    409,
    {
      fromStateId: transition.fromStateId,
      toStateId: transition.toStateId,
      actionCode: transition.actionCode,
    },
  );
  keys.add(key);
}

export async function saveLeadPipeline(tx, actor, request) {
  authorizeCommand(actor, "WF-24");
  requireThat(numericID(tx.networkId), "NETWORK_REQUIRED", "Укажите сеть");
  ensureObject(request, "INVALID_PIPELINE", "Ожидается настройка воронки");
  requireThat(
    id(request.networkId) === id(tx.networkId),
    "NETWORK_FORBIDDEN",
    "Неверная сеть",
    403,
  );
  requireThat(
    typeof request.expectedVersion === "string" &&
      request.expectedVersion.length === 64,
    "PIPELINE_VERSION_REQUIRED",
    "Передайте текущую версию воронки",
  );
  requireThat(
    Array.isArray(request.stages) && request.stages.length <= MAX_STAGES,
    "INVALID_STAGES",
    "Этапы должны быть списком до 100 записей",
  );
  requireThat(
    Array.isArray(request.transitions) &&
      request.transitions.length <= MAX_TRANSITIONS,
    "INVALID_TRANSITIONS",
    "Переходы должны быть списком до 1000 записей",
  );
  await tx.lock(`lead-pipeline:${tx.networkId}`);
  const current = await readLeadPipeline(tx, actor);
  requireThat(
    request.expectedVersion === current.version,
    "PIPELINE_VERSION_CONFLICT",
    "Воронка уже изменена; обновите данные",
    409,
    { expected: request.expectedVersion, actual: current.version },
  );

  const oldStages = await tx.list("lifecycle_states", {
    where: { entity_kind: "lead" },
    limit: MAX_STAGES,
  });
  const oldById = new Map(oldStages.map((row) => [id(row.recordID), row]));
  const oldByCode = new Map(oldStages.map((row) => [String(row.code), row]));
  const stageInputIDs = new Set(),
    stageInputCodes = new Set(),
    stagePlans = [];
  for (const input of request.stages) {
    ensureObject(input, "INVALID_STAGE", "Этап должен быть объект");
    ensureKeys(input, STAGE_KEYS, "INVALID_STAGE");
    const recordID = input.recordID === undefined ? null : id(input.recordID);
    if (Object.hasOwn(input, "recordID"))
      requireThat(
        numericID(input.recordID),
        "UNKNOWN_STAGE_ID",
        "Некорректный ID этапа",
        404,
      );
    if (recordID) {
      requireThat(
        numericID(recordID),
        "UNKNOWN_STAGE_ID",
        "Некорректный ID этапа",
        404,
      );
      requireThat(
        oldById.has(recordID),
        "UNKNOWN_STAGE_ID",
        "Этап не найден",
        404,
        { id: recordID },
      );
      requireThat(
        !stageInputIDs.has(recordID),
        "DUPLICATE_STAGE_ID",
        "Этап указан повторно",
      );
      stageInputIDs.add(recordID);
    }
    const old = recordID ? oldById.get(recordID) : null;
    const code = old
      ? requiredString(
          input.code ?? old.code,
          "STAGE_CODE_REQUIRED",
          "Укажите код этапа",
        )
      : codeForNew(input.code);
    if (old)
      requireThat(
        code === String(old.code),
        "STAGE_CODE_IMMUTABLE",
        "Код существующего этапа нельзя менять",
        409,
        { id: recordID },
      );
    requireThat(
      !stageInputCodes.has(code),
      "DUPLICATE_STAGE_CODE",
      "Код этапа указан повторно",
      409,
      { code },
    );
    stageInputCodes.add(code);
    if (!old)
      requireThat(
        !oldByCode.has(code),
        "DUPLICATE_STAGE_CODE",
        "Такой код этапа уже существует",
        409,
        { code },
      );
    if (!old) {
      requireThat(
        input.occupiesSlot === undefined || input.occupiesSlot === false,
        "NEW_STAGE_SLOT_FLAG_FORBIDDEN",
        "Для нового этапа occupiesSlot должен быть false",
      );
      requireThat(
        input.countsAsAttended === undefined ||
          input.countsAsAttended === false,
        "NEW_STAGE_ATTENDANCE_FLAG_FORBIDDEN",
        "Для нового этапа countsAsAttended должен быть false",
      );
    }
    const groupCode=input.pipelineCode??pipelineCode(old);
    const groupName=input.pipelineName??pipelineName(old);
    requireThat(typeof groupCode==='string'&&/^[a-z][a-z0-9_-]{0,63}$/.test(groupCode),'INVALID_PIPELINE_CODE','Некорректный код воронки');
    requireThat(typeof groupName==='string'&&groupName.trim()&&groupName.length<=120,'PIPELINE_NAME_REQUIRED','Укажите название воронки');
    if(old&&groupCode!==pipelineCode(old))requireThat(!(await leadsAtStage(tx,recordID)).length,'LEAD_STAGE_IN_USE','Этап с заявками нельзя перенести в другую воронку',409);
    for(const key of ['sourcePipelineId','sourceStatusId'])if(input[key]!=null)requireThat(numericID(input[key]),'INVALID_SOURCE_ID','Некорректный ID источника');
    const stage = {
      recordID,
      pipelineCode:groupCode,pipelineName:groupName,
      sourcePipelineId:input.sourcePipelineId??old?.source_pipeline_id??null,
      sourceStatusId:input.sourceStatusId??old?.source_status_id??null,
      code,
      name: requiredString(
        input.name ?? old?.name ?? "",
        "STAGE_NAME_REQUIRED",
        "Укажите название этапа",
      ),
      color: optionalString(input.color, old?.color ?? null, "color"),
      sortOrder: 0,
      isInitial: optionalBool(
        input.isInitial,
        old ? bool(old.is_initial) : false,
        "isInitial",
      ),
      isTerminal: optionalBool(
        input.isTerminal,
        old ? bool(old.is_terminal) : false,
        "isTerminal",
      ),
      occupiesSlot: optionalBool(
        input.occupiesSlot,
        old ? bool(old.occupies_slot) : false,
        "occupiesSlot",
      ),
      countsAsAttended: optionalBool(
        input.countsAsAttended,
        old ? bool(old.counts_as_attended) : false,
        "countsAsAttended",
      ),
      active: optionalBool(
        input.active,
        old ? bool(old.active) : true,
        "active",
      ),
    };
    stagePlans.push(stage);
  }
  const omitted = oldStages
    .filter((row) => !stageInputIDs.has(id(row.recordID)))
    .sort(
      (a, b) =>
        Number(a.sort_order ?? 0) - Number(b.sort_order ?? 0) ||
        id(a.recordID).localeCompare(id(b.recordID), "en", { numeric: true }),
    );
  for (const old of omitted)
    stagePlans.push({
      recordID: id(old.recordID),
      pipelineCode:pipelineCode(old),pipelineName:pipelineName(old),
      sourcePipelineId:old.source_pipeline_id??null,sourceStatusId:old.source_status_id??null,
      code: String(old.code),
      name: String(old.name ?? ""),
      color: old.color ?? null,
      sortOrder: 0,
      isInitial: bool(old.is_initial),
      isTerminal: bool(old.is_terminal),
      occupiesSlot: bool(old.occupies_slot),
      countsAsAttended: bool(old.counts_as_attended),
      active: false,
      omitted: true,
    });
  stagePlans.forEach((stage, index) => {
    stage.sortOrder = index + 1;
  });
  checkStageInvariants(stagePlans);
  for (const stage of stagePlans) {
    const old = stage.recordID ? oldById.get(stage.recordID) : null;
    if (
      old &&
      (!stage.active || stage.isTerminal) &&
      (!bool(old.is_terminal) || bool(old.active) || stage.omitted)
    )
      await requireNoIncomingRule(tx, stage.recordID);
    if (old && stage.isTerminal !== bool(old.is_terminal)) {
      const leads = await leadsAtStage(tx, stage.recordID);
      requireThat(
        !leads.length,
        "LEAD_STAGE_IN_USE",
        "Нельзя менять признак «Конечный этап», пока на этапе есть заявки",
        409,
        { stageId: stage.recordID, code: stage.code },
      );
    }
    if (old && !stage.active && (bool(old.active) || stage.omitted)) {
      const leads = await leadsAtStage(tx, stage.recordID);
      requireThat(
        !leads.length,
        "LEAD_STAGE_IN_USE",
        "Этап с заявками нельзя отключить или удалить",
        409,
        { stageId: stage.recordID, code: stage.code },
      );
    }
  }
  const stageById = new Map(),
    stageByCode = new Map();
  for (const stage of stagePlans) {
    const old = stage.recordID ? oldById.get(stage.recordID) : null;
    const fields = stageFields(stage, stage.sortOrder - 1);
    const row = old
      ? sameValue(stageFields(stage, stage.sortOrder - 1), {
          pipeline_code:old.pipeline_code??null,pipeline_name:old.pipeline_name??null,
          source_pipeline_id:old.source_pipeline_id??null,source_status_id:old.source_status_id??null,
          code: String(old.code),
          name: String(old.name ?? ""),
          color: old.color ?? null,
          sort_order: id(old.sort_order ?? 0),
          is_initial: bool(old.is_initial),
          is_terminal: bool(old.is_terminal),
          occupies_slot: bool(old.occupies_slot),
          counts_as_attended: bool(old.counts_as_attended),
          active: bool(old.active),
        })
        ? old
        : await tx.update("lifecycle_states", stage.recordID, fields, {
            audit: true,
          })
      : await tx.create(
          "lifecycle_states",
          { entity_kind: "lead", ...fields },
          { audit: true },
        );
    const viewed = stageView({
      ...row,
      ...(old ? {} : { ...fields, recordID: row.recordID }),
    });
    stage.recordID = viewed.recordID;
    stageById.set(stage.recordID, viewed);
    stageByCode.set(stage.code, viewed);
  }
  const newStageCodes = new Set(
    stagePlans
      .filter((stage) => !stage.omitted && !oldByCode.has(stage.code))
      .map((stage) => stage.code),
  );

  const oldTransitions = await tx.list("lifecycle_transitions", {
    where: { entity_kind: "lead" },
    limit: MAX_TRANSITIONS,
  });
  const oldTransitionById = new Map(
    oldTransitions.map((row) => [id(row.recordID), row]),
  );
  const transitionInputIDs = new Set(),
    transitionPlans = [],
    usedActions = new Set();
  for (const input of request.transitions) {
    ensureObject(input, "INVALID_TRANSITION", "Переход должен быть объект");
    ensureKeys(input, TRANSITION_KEYS, "INVALID_TRANSITION");
    const recordID = input.recordID === undefined ? null : id(input.recordID);
    if (Object.hasOwn(input, "recordID"))
      requireThat(
        numericID(input.recordID),
        "UNKNOWN_TRANSITION_ID",
        "Некорректный ID перехода",
        404,
      );
    if (recordID) {
      requireThat(
        numericID(recordID),
        "UNKNOWN_TRANSITION_ID",
        "Некорректный ID перехода",
        404,
      );
      requireThat(
        oldTransitionById.has(recordID),
        "UNKNOWN_TRANSITION_ID",
        "Переход не найден",
        404,
        { id: recordID },
      );
      requireThat(
        !transitionInputIDs.has(recordID),
        "DUPLICATE_TRANSITION_ID",
        "Переход указан повторно",
      );
      transitionInputIDs.add(recordID);
    }
    const old = recordID ? oldTransitionById.get(recordID) : null;
    const name = optionalTransitionName(
      input.name,
      old && typeof old.name === "string" && old.name.trim()
        ? old.name
        : undefined,
    );
    const fromStateId = stateReference(
      input.fromStateId ?? (old && id(old.from_state_id)),
      stageById,
      stageByCode,
      newStageCodes,
      "fromStateId",
    );
    const toStateId = stateReference(
      input.toStateId ?? (old && id(old.to_state_id)),
      stageById,
      stageByCode,
      newStageCodes,
      "toStateId",
    );
    requireThat(
      fromStateId !== toStateId,
      "SELF_TRANSITION_FORBIDDEN",
      "Переход должен вести на другой этап",
    );
    requireThat(stageById.get(fromStateId)?.pipelineCode===stageById.get(toStateId)?.pipelineCode,
      'LEAD_PIPELINE_MISMATCH','Переход не должен соединять разные воронки',409);
    let actionCode;
    if (old) {
      actionCode = requiredString(
        input.actionCode ?? old.action_code,
        "TRANSITION_ACTION_REQUIRED",
        "Укажите команду перехода",
      );
      requireThat(
        actionCode === String(old.action_code),
        "TRANSITION_ACTION_IMMUTABLE",
        "Команду существующего перехода нельзя менять",
        409,
        { id: recordID },
      );
    } else {
      actionCode = generatedAction(
        stageById.get(fromStateId).code,
        stageById.get(toStateId).code,
        usedActions,
      );
      if (input.actionCode !== undefined)
        requireThat(
          input.actionCode === actionCode,
          "TRANSITION_ACTION_AUTOMATIC",
          "Команда нового перехода создаётся автоматически",
          422,
        );
    }
    const allowedRoleIds =
      input.allowedRoleIds === undefined
        ? old
          ? rolesFrom(jsonArray(old.allowed_role_ids_json))
          : null
        : rolesFrom(input.allowedRoleIds);
    if (!old)
      requireThat(
        allowedRoleIds !== null,
        "TRANSITION_ROLES_REQUIRED",
        "Для нового перехода укажите роли, даже если список пуст",
      );
    const oldConditions = old ? jsonArray(old.conditions_json) : null;
    const conditions =
      input.conditions === undefined
        ? old
          ? clone(oldConditions)
          : null
        : old
          ? existingOrChangedConditions(input.conditions, oldConditions)
          : validateNewConditions(input.conditions);
    if (!old)
      requireThat(
        conditions !== null,
        "TRANSITION_CONDITIONS_REQUIRED",
        "Для нового перехода укажите условия",
      );
    const oldEffects = old ? jsonArray(old.effect_codes_json) : null;
    const effectCodes =
      input.effectCodes === undefined
        ? old
          ? clone(oldEffects)
          : null
        : old
          ? existingEffects(input.effectCodes, oldEffects)
          : validateNewEffects(input.effectCodes);
    if (!old)
      requireThat(
        effectCodes !== null,
        "TRANSITION_EFFECTS_REQUIRED",
        "Для нового перехода укажите действия",
      );
    const active = optionalBool(
      input.active,
      old ? bool(old.active) : true,
      "active",
    );
    const from = stageById.get(fromStateId),
      to = stageById.get(toStateId);
    requireThat(from && to, "UNKNOWN_STAGE_ID", "Этап перехода не найден");
    if (active)
      requireThat(
        from.active && to.active,
        "INACTIVE_TRANSITION_STATE",
        "Активный переход может ссылаться только на активные этапы",
        422,
      );
    const transition = {
      recordID,
      name,
      fromStateId,
      toStateId,
      actionCode,
      allowedRoleIds,
      conditions,
      effectCodes,
      active,
      old,
    };
    checkTransitionKey(
      new Set(
        transitionPlans.map(
          (item) => `${item.fromStateId}:${item.toStateId}:${item.actionCode}`,
        ),
      ),
      transition,
    );
    usedActions.add(actionCode);
    transitionPlans.push(transition);
  }
  const omittedTransitions = oldTransitions.filter(
    (row) => !transitionInputIDs.has(id(row.recordID)),
  );
  for (const old of omittedTransitions) {
    const transition = {
      recordID: id(old.recordID),
      name:
        typeof old.name === "string" && old.name.trim() ? old.name : undefined,
      fromStateId: id(old.from_state_id),
      toStateId: id(old.to_state_id),
      actionCode: String(old.action_code),
      allowedRoleIds: rolesFrom(jsonArray(old.allowed_role_ids_json)),
      conditions: jsonArray(old.conditions_json),
      effectCodes: jsonArray(old.effect_codes_json),
      active: false,
      old,
    };
    transitionPlans.push(transition);
  }
  const keys = new Set();
  for (const transition of transitionPlans)
    checkTransitionKey(keys, transition);
  const humanRoleIDs = new Set(
    (await humanRoles(tx)).map((role) => role.roleID),
  );
  for (const transition of transitionPlans) {
    const oldAllowed = transition.old
      ? rolesFrom(jsonArray(transition.old.allowed_role_ids_json))
      : [];
    const legacy = new Set(
      oldAllowed.filter((roleID) => !humanRoleIDs.has(roleID)),
    );
    for (const roleID of transition.allowedRoleIds)
      requireThat(
        humanRoleIDs.has(roleID) || legacy.has(roleID),
        "ROLE_NOT_ALLOWED",
        "Переход может использовать только роли этой сети",
        403,
        { roleID },
      );
  }
  for (const transition of transitionPlans) {
    const old = transition.old;
    const fields = {
      entity_kind: "lead",
      ...(transition.name === undefined ? {} : { name: transition.name }),
      from_state_id: transition.fromStateId,
      to_state_id: transition.toStateId,
      action_code: transition.actionCode,
      allowed_role_ids_json: transition.allowedRoleIds,
      conditions_json: transition.conditions,
      effect_codes_json: transition.effectCodes,
      active: transition.active,
    };
    const unchanged =
      old &&
      sameValue(
        {
          entity_kind: "lead",
          ...(typeof old.name === "string" && old.name.trim()
            ? { name: old.name }
            : {}),
          from_state_id: id(old.from_state_id),
          to_state_id: id(old.to_state_id),
          action_code: String(old.action_code),
          allowed_role_ids_json: jsonArray(old.allowed_role_ids_json),
          conditions_json: jsonArray(old.conditions_json),
          effect_codes_json: jsonArray(old.effect_codes_json),
          active: bool(old.active),
        },
        {
          ...fields,
          from_state_id: id(fields.from_state_id),
          to_state_id: id(fields.to_state_id),
        },
      );
    if (!old) await tx.create("lifecycle_transitions", fields, { audit: true });
    else if (!unchanged)
      await tx.update(
        "lifecycle_transitions",
        transition.recordID,
        {
          ...(transition.name === undefined ? {} : { name: transition.name }),
          from_state_id: transition.fromStateId,
          to_state_id: transition.toStateId,
          action_code: transition.actionCode,
          allowed_role_ids_json: transition.allowedRoleIds,
          conditions_json: transition.conditions,
          effect_codes_json: transition.effectCodes,
          active: transition.active,
        },
        { audit: true },
      );
  }
  const pipeline = await readLeadPipeline(tx, actor);
  return { pipeline };
}
