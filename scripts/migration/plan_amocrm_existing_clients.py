#!/usr/bin/env python3
"""Read-only plan for the pinned Krasnoarmeyskiy CSV and existing clients.

Run beside the source on its current host. This module neither exports contacts
nor uploads packets nor writes CRM records. A plan is evidence, not an import
approval; execution needs a fresh transactional identity check.
"""
from collections import Counter, defaultdict
import argparse
import json
import os
import re
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from audit_amocrm_leads import PHONE_COLUMNS, active, digest, parse_date, read_csv
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.migration.yclients.resolve_legacy_visits import email, phone

SOURCE_SHA = '8214cf736277d4a857f380d76cac39e0ed447d0e1496b79a2b6f1ca16f5165f5'
NETWORK = '515236727552475137'
BRANCH = '8000000000000001341'
COMPANY = '710247'
TENANT = 'epilaniya:amocrm:main'
EMAIL_COLUMNS = ('Рабочий email', 'Личный email', 'Другой email')
HANDLES = ('clients','client_contacts','leads','external_ids','lifecycle_states','channels','branches')


def value(row, field):
    return next(iter(row['values'].get(field, [])), None)


def canonical_snapshot(snapshot):
    records = snapshot.get('records')
    if not isinstance(records, dict) or set(records) != set(HANDLES):
        raise ValueError('SNAPSHOT_MODULES_INVALID')
    normalized = {}
    for handle, entries in records.items():
        if not isinstance(entries, list):
            raise ValueError('SNAPSHOT_RECORDS_INVALID')
        seen = set()
        for row in entries:
            if not isinstance(row, dict):
                raise ValueError('SNAPSHOT_RECORD_INVALID')
            rid = row.get('id'); revision = row.get('revision'); values = row.get('values')
            if (not isinstance(rid, str) or not re.fullmatch(r'[1-9][0-9]*', rid)
                    or int(rid) > 9223372036854775807 or rid in seen
                    or type(revision) is not int or revision < 1
                    or not isinstance(values, dict) or any(not isinstance(v, list) for v in values.values())):
                raise ValueError('SNAPSHOT_RECORD_INVALID')
            seen.add(rid)
            if value(row, 'network_id') != NETWORK:
                raise ValueError('SNAPSHOT_NETWORK_MISMATCH')
        normalized[handle] = sorted(entries, key=lambda x:int(x['id']))
    return {**snapshot, 'records':normalized}


def classify_contact(row, positions):
    numbers = {v for key in PHONE_COLUMNS if (v := phone(row[positions[key]]))}
    if len(numbers) > 1:
        return None, 'MULTIPLE_SOURCE_PHONES'
    if numbers:
        return ('phone', next(iter(numbers))), None
    addresses = {v for key in EMAIL_COLUMNS if (v := email(row[positions[key]]))}
    if len(addresses) > 1:
        return None, 'MULTIPLE_SOURCE_EMAILS'
    if addresses:
        return ('email', next(iter(addresses))), None
    return None, 'NO_USABLE_CONTACT'


def prepare(header, rows, source_sha, snapshot):
    if source_sha != SOURCE_SHA or snapshot.get('networkId') != NETWORK:
        raise ValueError('SOURCE_OR_NETWORK_MISMATCH')
    required = ('ID', 'ID компании YC1', 'ID клиента, Yclients', 'Воронка',
                'Этап сделки', 'Источник заявок', 'Дата создания сделки',
                'Дата редактирования', *PHONE_COLUMNS, *EMAIL_COLUMNS)
    if any(header.count(key) != 1 for key in required):
        raise ValueError('SOURCE_COLUMNS_INVALID')
    positions = {key: header.index(key) for key in required}
    if any(len(row) != len(header) for row in rows):
        raise ValueError('SOURCE_ROW_WIDTH_INVALID')
    cell = lambda row, key: row[positions[key]].strip()
    ids = [cell(row, 'ID') for row in rows]
    if len(ids) != len(set(ids)) or any(not x.isascii() or not x.isdigit() for x in ids):
        raise ValueError('SOURCE_LEAD_IDS_INVALID')
    snapshot = canonical_snapshot(snapshot)
    records = snapshot['records']
    clients = {row['id']: row for row in records['clients']}
    keys = defaultdict(dict)
    for row in records['client_contacts']:
        client = clients.get(value(row, 'client_id'))
        if not active(value(row, 'active')) or not client or not active(value(client, 'active')) or value(client, 'merged_into_id'):
            continue
        kind = value(row, 'kind')
        normalized = phone(value(row, 'normalized_value')) if kind == 'phone' else email(value(row, 'normalized_value')) if kind == 'email' else None
        if normalized:
            keys[(kind, normalized)].setdefault(client['id'], []).append(row)
    stages = defaultdict(list)
    for row in records['lifecycle_states']:
        if value(row, 'entity_kind') == 'lead' and active(value(row, 'active')):
            stages[value(row, 'name')].append(row)
    branches = [row for row in records['branches'] if row['id'] == BRANCH and active(value(row, 'active')) and value(row, 'code') == 'YC-' + COMPANY]
    channels = [row for row in records['channels'] if active(value(row, 'active')) and value(row, 'code') == 'amocrm_import']
    if len(branches) != 1 or len(channels) != 1:
        raise ValueError('TARGET_BRANCH_OR_CHANNEL_NOT_UNIQUE')
    existing = defaultdict(list)
    external_clients = defaultdict(set)
    for row in records['leads']:
        if value(row, 'source_system') == 'amocrm' and value(row, 'source_tenant') == TENANT:
            existing[value(row, 'source_record_id')].append(row)
    for row in records['external_ids']:
        if value(row, 'source_system') != 'amocrm' or value(row, 'source_tenant') != TENANT:
            continue
        if value(row, 'entity_kind') == 'clients':
            external_clients[value(row, 'external_id')].add((value(row, 'target_module'), value(row, 'target_record_id')))
        if value(row, 'entity_kind') == 'leads':
            # A mapping with a missing/changed lead must never be re-created.
            existing[value(row, 'external_id')].append(row)
    source_targets = defaultdict(set)
    classified = []
    for ordinal, row in enumerate(rows, 2):
        key, reason = classify_contact(row, positions)
        owners = keys.get(key, {})
        owner = next(iter(owners)) if len(owners) == 1 else None
        yc = cell(row, 'ID клиента, Yclients')
        if yc and owner:
            source_targets[yc].add(owner)
        classified.append((ordinal, row, key, reason, owners, owner))
    candidates = []; pending = []; skipped = 0
    for ordinal, row, key, reason, owners, owner in classified:
        if cell(row, 'ID компании YC1') != COMPANY:
            skipped += 1; continue
        source_id = cell(row, 'ID'); row_hash = digest(row)
        issues = []
        if existing[source_id]:
            issues.append('ALREADY_PRESENT_OR_MAPPED')
        if not owner:
            issues.append(reason or ('CONTACT_HAS_MULTIPLE_OWNERS' if owners else 'CONTACT_HAS_NO_ACTIVE_OWNER'))
        yc = cell(row, 'ID клиента, Yclients')
        if yc and len(source_targets[yc]) > 1:
            issues.append('SOURCE_CLIENT_RESOLVES_MULTIPLE_TARGETS')
        mapped = external_clients.get('yc-client-id-from-amo:' + yc, set()) if yc else set()
        if mapped and mapped != {('clients', owner)}:
            issues.append('SOURCE_CLIENT_MAPPING_CONFLICT')
        stage = cell(row, 'Этап сделки')
        if len(stages[stage]) != 1:
            issues.append('STAGE_NOT_UNIQUE')
        created = parse_date(cell(row, 'Дата создания сделки'))
        updated = parse_date(cell(row, 'Дата редактирования'))
        if not created or not updated or updated < created:
            issues.append('SOURCE_TIME_INVALID')
        if not cell(row, 'Воронка'):
            issues.append('PIPELINE_EMPTY')
        if issues:
            pending.append(dict(sourceLeadId=source_id, csvRecordOrdinal=ordinal, sourceRowSha256=row_hash, reasons=issues))
            continue
        proof = dict(kind=key[0], contactKeySha256=digest(list(key)), clientId=owner,
                     clientRevision=clients[owner]['revision'], contacts=[dict(id=x['id'], revision=x['revision']) for x in sorted(owners[owner], key=lambda x:x['id'])])
        data = dict(client_id=owner, branch_id=BRANCH, stage_id=stages[stage][0]['id'], source_id=channels[0]['id'],
                    origin='import', source_system='amocrm', source_tenant=TENANT, source_record_id=source_id,
                    source_pipeline=cell(row, 'Воронка'), source_stage=stage, source_channel_raw=cell(row, 'Источник заявок'),
                    source_company_yclients_id=COMPANY, source_created_at_local=created, source_updated_at_local=updated,
                    source_file_sha256=source_sha, source_csv_record_ordinal=str(ordinal), source_row_sha256=row_hash)
        candidates.append(dict(record=dict(module='leads', externalId=source_id, data=data), identityProof=proof))
    summary = dict(sourceRows=len(rows), branchRows=len(candidates)+len(pending), candidateRows=len(candidates),
                   pendingRows=len(pending), otherBranchRows=skipped, uniqueCandidateClients=len({x['identityProof']['clientId'] for x in candidates}),
                   contactKinds=dict(Counter(x['identityProof']['kind'] for x in candidates)),
                   reviewReasons=dict(Counter(reason for x in pending for reason in x['reasons'])), nativeWrites=0, rawContactValuesExported=0)
    plan = dict(format='epilaniya.amocrm-existing-clients-plan.v1', networkId=NETWORK, branchId=BRANCH,
                sourceTenant=TENANT, sourceFileSha256=source_sha, snapshotHash=digest(snapshot),
                snapshotAtomic=snapshot.get('atomic') is True, candidates=candidates, pending=pending, summary=summary,
                requirements=['fresh transactional contact/client identity check before command application',
                              'verified backup, source and packet attachment checksums',
                              'preview and exact operation keys, independent source/record readback'])
    plan['planHash'] = digest(plan)
    return plan


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--source', type=Path, required=True)
    parser.add_argument('--snapshot', type=Path, help='Offline fixture; default reads locally on the production source host')
    parser.add_argument('--output', type=Path)
    args = parser.parse_args()
    header, rows, source_sha = read_csv(args.source)
    if args.snapshot:
        snapshot = json.loads(args.snapshot.read_text())
    else:
        if Path(__file__).resolve().parents[2] != Path('/srv/epilaniya'):
            raise ValueError('SOURCE_HOST_REQUIRED')
        from scripts.migration.yclients.live_catalog import in_network
        snapshot = dict(networkId=NETWORK, atomic=False, records={handle:in_network(handle, NETWORK) for handle in HANDLES})
    plan = prepare(header, rows, source_sha, snapshot)
    if args.output:
        parent = args.output.parent
        if parent.resolve() != parent.absolute() or parent.stat().st_mode & 0o077:
            raise ValueError('PRIVATE_OUTPUT_REQUIRED')
        with os.fdopen(os.open(args.output, os.O_CREAT|os.O_EXCL|os.O_WRONLY, 0o600), 'w') as stream:
            json.dump(plan, stream, ensure_ascii=False, indent=2); stream.write('\n'); stream.flush(); os.fsync(stream.fileno())
    print(json.dumps(dict(planHash=plan['planHash'], sourceSha256=source_sha, **plan['summary']), ensure_ascii=False))


if __name__ == '__main__':
    main()
