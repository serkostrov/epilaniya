import {requireThat} from '../errors.mjs';

// Existing stages retain their IDs and belong to the original pipeline.
export const DEFAULT_LEAD_PIPELINE = 'default';
export const pipelineCode = stage => stage?.pipeline_code || DEFAULT_LEAD_PIPELINE;
export const pipelineName = stage => stage?.pipeline_name || 'База клиентов';

export function leadPipelineGroups(stages) {
  const groups = new Map();
  for (const stage of stages) {
    const code = pipelineCode(stage), name = pipelineName(stage);
    requireThat(/^[a-z][a-z0-9_-]{0,63}$/.test(code), 'INVALID_PIPELINE_CODE', 'Некорректный код воронки');
    const group = groups.get(code) ?? {code, name, stages: []};
    requireThat(group.name === name, 'PIPELINE_NAME_CONFLICT', 'Названия одной воронки различаются', 409);
    group.stages.push(stage);
    groups.set(code, group);
  }
  return [...groups.values()];
}

export async function initialLeadStage(tx, code = DEFAULT_LEAD_PIPELINE) {
  requireThat(typeof code === 'string' && /^[a-z][a-z0-9_-]{0,63}$/.test(code),
    'INVALID_PIPELINE_CODE', 'Некорректный код воронки');
  const stages = await tx.list('lifecycle_states', {
    where: {entity_kind: 'lead', is_initial: 'true', active: 'true'}, limit: 101,
  });
  requireThat(stages.length <= 100, 'TOO_MANY_PIPELINES', 'Слишком много воронок');
  const matches = stages.filter(stage => pipelineCode(stage) === code);
  requireThat(matches.length === 1, 'INITIAL_STATE_REQUIRED', 'Настройте один начальный этап выбранной воронки');
  return matches[0];
}

export async function requireSameLeadPipeline(tx, lead, target) {
  const current = await tx.get('lifecycle_states', lead.stage_id);
  requireThat(current.entity_kind === 'lead' && target.entity_kind === 'lead' &&
    pipelineCode(current) === pipelineCode(target), 'LEAD_PIPELINE_MISMATCH',
    'Переход между разными воронками требует отдельной операции', 409);
}
