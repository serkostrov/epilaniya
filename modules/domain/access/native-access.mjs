import fs from 'node:fs';
import path from 'node:path';
import {ROOT, settings} from '../config.mjs';
import {createNativeClient} from './native-client.mjs';
import {DomainError, requireThat} from '../errors.mjs';

const unavailable = () => new DomainError('PERMISSIONS_UNAVAILABLE', 'Не удалось проверить права в Corteza. Повторите запрос.', 503);

/** Native RBAC remains the evaluator; no role-to-action rules are copied here. */
export function createNativeAccess({fetcher = (...args) => fetch(...args), credentials = () => JSON.parse(fs.readFileSync(process.env.CORTEZA_CAPABILITY_CLIENT_FILE || path.join(ROOT, '.runtime/capability-client.json'), 'utf8')), baseUrl = () => settings().corteza} = {}) {
  const native=createNativeClient({fetcher,credentials,baseUrl});
  async function trace(actorId, resources) {
    const query=new URLSearchParams({userID:String(actorId)});
    for(const resource of resources)query.append('resource[]',resource);
    const result=await native('/automation/permissions/trace?'+query);
    if(!Array.isArray(result))throw unavailable();
    const execute=result.filter(row=>row.operation==='execute');
    for(const resource of resources)if(execute.filter(row=>row.resource===resource&&['allow','deny','inherit'].includes(row.access)).length!==1)throw unavailable();
    return new Set(execute.filter(row=>row.access==='allow').map(row=>row.resource));
  }
  return async function resolveNativeActions(tx, actor, {bearer} = {}) {
    if (bearer) requireCurrentTokenRoles(bearer, actor);
    const entries = Object.entries(tx.registry.workflows ?? {}).filter(([, flow]) => /^\d+$/.test(String(flow.workflowID ?? '')));
    // Read no workflow definitions: steps contain the private bridge credential.
    const rows = (await tx.query('SELECT id::text FROM automation_workflows WHERE id = ANY($1::bigint[]) AND enabled = true AND deleted_at IS NULL', [entries.map(([, flow]) => String(flow.workflowID))])).rows;
    const enabled = new Set(rows.map(row => row.id));
    const active = entries.filter(([, flow]) => enabled.has(String(flow.workflowID)));
    if (!active.length) return [];
    try {
      const resources = active.map(([, flow]) => `corteza::automation:workflow/${flow.workflowID}`);
      const allowed = await trace(actor.id, resources);
      return active.filter(([, flow]) => allowed.has(`corteza::automation:workflow/${flow.workflowID}`)).map(([code]) => code);
    } catch (error) {
      throw unavailable(); // Do not expose OAuth secrets or native trace details.
    }
  };
}

/** Called only AFTER authenticate() has validated this bearer with Corteza. */
export function requireCurrentTokenRoles(bearer, actor) {
  let claims;
  try { claims = JSON.parse(Buffer.from(bearer.slice(7).split('.')[1], 'base64url').toString('utf8')); } catch { /* fail closed */ }
  requireThat(claims && String(claims.sub) === actor.id && Array.isArray(claims.roles) && claims.roles.every(id => typeof id === 'string' && /^\d+$/.test(id)), 'UNAUTHENTICATED', 'Сессия недействительна', 401);
  const roles = [...new Set(claims.roles)].sort(), current = [...new Set(actor.roleIds)].sort();
  requireThat(JSON.stringify(roles) === JSON.stringify(current), 'SESSION_ROLES_CHANGED', 'Права сессии изменились. Войдите в аккаунт заново.', 401);
}

export const resolveNativeActions = createNativeAccess();
