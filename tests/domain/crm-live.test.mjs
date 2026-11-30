import test from 'node:test';
import {testAccess} from './access-fixture.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { Database, identifier } from '../../modules/domain/store.mjs';
import { ROOT } from '../../modules/domain/config.mjs';
import { actorContext } from '../../modules/domain/access/auth.mjs';
import { leadCreate, leadTransition } from '../../modules/domain/crm/clients.mjs';
import { buildReadQuery, parseReadQuery, readRecords } from '../../modules/domain/read-query.mjs';
import { CONNECTION_TEMPLATES } from '../../modules/integrations/providers.mjs';

const enabled = process.env.EPILANIYA_LIVE_TESTS === '1';

test('CRM native DAL preserves attribution, external idempotency, thread links and lead ACL search', { skip: !enabled }, async () => {
  const fixture = JSON.parse(fs.readFileSync(path.join(ROOT, '.runtime/test-fixture.json'), 'utf8'));
  const db = new Database();
  const rollback = new Error('intentional CRM live test rollback');
  const suffix = randomUUID();

  try {
    await assert.rejects(db.transaction(async tx => {
      const actor = await actorContext(tx, fixture.adminId, fixture.networkId);
      assert.equal(actor.networkId, fixture.networkId);
      assert.ok(actor.employeeId, 'fixture admin must have an active employee assignment');

      const operator = { ...actor, roles: ['administrator'], access: testAccess(['administrator']), roleIds: [], superuser: false, branches: [fixture.branchA] };
      const clientA = await tx.create('clients', { full_name: `TEST CRM A ${suffix}`, active: true });
      const clientB = await tx.create('clients', { full_name: `TEST CRM B ${suffix}`, active: true });
      const phoneA = '+79991110001';
      const phoneB = '+79991110002';
      await tx.create('client_contacts', { client_id: clientA.recordID, kind: 'phone', raw_value: '8 (999) 111-00-01', normalized_value: phoneA, is_primary: true, active: true });
      await tx.create('client_contacts', { client_id: clientB.recordID, kind: 'phone', raw_value: '8 (999) 111-00-02', normalized_value: phoneB, is_primary: true, active: true });

      const requestA = {
        clientId: clientA.recordID,
        branchId: fixture.branchA,
        sourceId: fixture.channelId,
        responsibleEmployeeId: fixture.employeeId,
        sourceSystem: 'test-crm-live',
        externalEventId: `event-a-${suffix}`,
        occurredAt: '2026-09-11T10:11:12.000Z',
        rawSource: 'utm_source=Google+Exact',
        utmSource: 'Google / Exact+Value',
        utmMedium: 'cpc & display',
        utmCampaign: `campaign-${suffix}`,
        utmContent: 'banner%2B1',
        utmTerm: 'лазерная эпиляция',
        origin: 'integration',
        note: 'TEST CRM live lead A',
      };
      const first = await leadCreate(tx, actor, requestA);
      const storedTouchpoint = await tx.get('touchpoints', first.touchpoint.recordID);
      assert.deepEqual(
        Object.fromEntries(['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term', 'occurred_at', 'raw_source', 'source_system', 'external_event_id'].map(field => [field, storedTouchpoint[field]])),
        {
          utm_source: requestA.utmSource,
          utm_medium: requestA.utmMedium,
          utm_campaign: requestA.utmCampaign,
          utm_content: requestA.utmContent,
          utm_term: requestA.utmTerm,
          occurred_at: requestA.occurredAt,
          raw_source: requestA.rawSource,
          source_system: requestA.sourceSystem,
          external_event_id: requestA.externalEventId,
        },
      );
      assert.match(storedTouchpoint.evidence_json.lead_intent_digest, /^[a-f0-9]{64}$/);

      // Verify the physical Corteza values array contains the literal fields;
      // tx.get above verifies the matching native decode path.
      const touchpointModule = tx.module('touchpoints');
      const nativeTouchpoint = (await tx.query(`SELECT "values" FROM ${identifier(touchpointModule.table)} WHERE id=$1 AND rel_module=$2 AND rel_namespace=$3`, [first.touchpoint.recordID, touchpointModule.moduleID, tx.registry.namespaceID])).rows[0];
      assert.deepEqual(nativeTouchpoint.values.utm_source, [requestA.utmSource]);
      assert.deepEqual(nativeTouchpoint.values.utm_campaign, [requestA.utmCampaign]);

      const replay = await leadCreate(tx, actor, { ...requestA });
      assert.equal(replay.duplicate, true);
      assert.equal(replay.lead.recordID, first.lead.recordID);
      await assert.rejects(() => leadCreate(tx, actor, { ...requestA, utmContent: 'changed-content' }), { code: 'EXTERNAL_EVENT_CONFLICT' });
      await assert.rejects(() => leadCreate(tx, actor, { ...requestA, clientId: clientB.recordID }), { code: 'EXTERNAL_EVENT_CONFLICT' });
      assert.equal((await tx.list('leads', { where: { client_id: clientA.recordID } })).length, 1);

      const requestB = {
        ...requestA,
        clientId: clientB.recordID,
        branchId: fixture.branchB,
        externalEventId: `event-b-${suffix}`,
        utmCampaign: `campaign-b-${suffix}`,
        note: 'TEST CRM live lead B',
      };
      const second = await leadCreate(tx, actor, requestB);
      assert.notEqual(second.lead.recordID, first.lead.recordID);
      assert.equal((await tx.get('clients', clientA.recordID)).first_source_id, fixture.channelId);

      const provider = await tx.create('providers', {
        code: `TEST_CRM_${suffix}`,
        name: 'TEST CRM provider',
        kind: 'messaging',
        adapter_key: 'wazzup',
        capabilities_json: { test: true },
        active: true,
      });
      const connectionTemplate = CONNECTION_TEMPLATES.wazzup;
      const account = `TEST_CRM_ACCOUNT_${suffix}`;
      const connection = await tx.create('integration_connections', {
        name: `TEST CRM connection ${suffix}`,
        provider_id: provider.recordID,
        branch_ids: [fixture.branchA, fixture.branchB],
        external_account_id: account,
        channel_codes_json: ['whatsapp'],
        settings_json: { ...connectionTemplate.settings_json, external_account_id: account },
        secret_ref: connectionTemplate.secret_ref,
        enabled: false,
      });
      const threadA = await tx.create('communication_threads', {
        client_id: clientA.recordID,
        connection_id: connection.recordID,
        channel_code: 'whatsapp',
        external_thread_id: `thread-a-${suffix}`,
      });
      const threadB = await tx.create('communication_threads', {
        client_id: clientB.recordID,
        connection_id: connection.recordID,
        channel_code: 'whatsapp',
        external_thread_id: `thread-b-${suffix}`,
      });

      const linked = await leadTransition(tx, actor, {
        mode: 'link_thread',
        leadId: first.lead.recordID,
        threadId: threadA.recordID,
        expectedRevision: first.lead.revision,
      });
      assert.deepEqual(linked.lead.communication_thread_ids, [threadA.recordID]);
      const linkedReadback = await tx.get('leads', first.lead.recordID);
      assert.deepEqual(linkedReadback.communication_thread_ids, [threadA.recordID]);
      assert.ok((await tx.list('audit_events', { where: { entity_kind: 'leads', record_id: first.lead.recordID } })).some(event => event.action_code === 'update'));
      await assert.rejects(() => leadTransition(tx, actor, {
        mode: 'link_thread', leadId: first.lead.recordID, threadId: threadA.recordID, expectedRevision: first.lead.revision,
      }), { code: 'REVISION_CONFLICT' });
      await assert.rejects(() => leadTransition(tx, actor, {
        mode: 'link_thread', leadId: first.lead.recordID, threadId: threadB.recordID, expectedRevision: linked.lead.revision,
      }), { code: 'THREAD_CLIENT_MISMATCH' });

      const searchParams = new URLSearchParams({ q: '999 111 00 01' });
      const built = buildReadQuery(tx, operator, 'leads', parseReadQuery('leads', searchParams));
      assert.match(built.sql, /client\.id/);
      assert.match(built.sql, /client_contacts/);
      const phoneSearch = await readRecords(tx, operator, 'leads', searchParams);
      assert.deepEqual(phoneSearch.records.map(lead => lead.recordID), [first.lead.recordID]);

      const branchBSearch = await readRecords(tx, operator, 'leads', new URLSearchParams({ q: '999 111 00 02' }));
      assert.deepEqual(branchBSearch.records, []);
      throw rollback;
    }, { actorId: fixture.adminId, networkId: fixture.networkId }), error => error === rollback);
  } finally {
    await db.close();
  }
});
