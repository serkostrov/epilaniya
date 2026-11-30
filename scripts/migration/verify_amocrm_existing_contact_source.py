#!/usr/bin/env python3
"""Private same-host WF27 source proof. Stdout is for the parent pipe, never logs."""
import argparse
import json
import re
import sys
from pathlib import Path

from audit_amocrm_leads import PHONE_COLUMNS, digest, parse_date, read_csv
from plan_amocrm_existing_clients import SOURCE_SHA, NETWORK, BRANCH, COMPANY, TENANT, EMAIL_COLUMNS
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
from scripts.migration.yclients.resolve_legacy_visits import phone, email

VERSION = 'amocrm-existing-contact-owner-v1'
MAX_INPUT = 2 * 1024 * 1024


def contact_key(row, positions):
    numbers = {number for column in PHONE_COLUMNS if (number := phone(row[positions[column]]))}
    if len(numbers) > 1:
        return None
    if numbers:
        return {'kind': 'phone', 'value': '+' + next(iter(numbers))}
    addresses = set()
    for column in EMAIL_COLUMNS:
        raw = row[positions[column]].strip()
        if raw and not raw.isascii():
            raise ValueError('AMO_SOURCE_EMAIL_UNSUPPORTED')
        address = email(raw)
        if address:
            addresses.add(address)
    return {'kind': 'email', 'value': next(iter(addresses))} if len(addresses) == 1 else None


def verify_rows(header, rows, source_sha, request):
    """Pure verifier; tests supply synthetic rows, the CLI always hashes the file."""
    if (source_sha != SOURCE_SHA or request.get('sourceFileSha256') != SOURCE_SHA or
            request.get('networkId') != NETWORK or request.get('mappingVersion') != VERSION or
            request.get('sourceSystem') != 'amocrm' or request.get('sourceTenant') != TENANT):
        raise ValueError('AMO_SOURCE_CONTEXT_INVALID')
    required = ['ID', 'Воронка', 'Этап сделки', 'Источник заявок', 'ID клиента, Yclients',
                'ID компании YC1', 'Дата создания сделки', 'Дата редактирования',
                *PHONE_COLUMNS, *EMAIL_COLUMNS]
    if any(header.count(name) != 1 for name in required):
        raise ValueError('AMO_SOURCE_COLUMNS_INVALID')
    positions = {name: header.index(name) for name in required}
    source = {}
    for ordinal, row in enumerate(rows, 2):
        if len(row) != len(header):
            raise ValueError('AMO_SOURCE_ROW_WIDTH_INVALID')
        external_id = row[positions['ID']].strip()
        if not re.fullmatch(r'[0-9]+', external_id) or external_id in source:
            raise ValueError('AMO_SOURCE_IDS_INVALID')
        source[external_id] = (ordinal, row)
    records = request.get('records')
    if not isinstance(records, list) or not 1 <= len(records) <= 1000:
        raise ValueError('AMO_SOURCE_PACKET_INVALID')
    selected = []; groups = set(); seen = set()
    for record in records:
        external_id = record.get('externalId')
        if record.get('module') != 'leads' or external_id not in source or external_id in seen:
            raise ValueError('AMO_SOURCE_PACKET_INVALID')
        seen.add(external_id)
        ordinal, row = source[external_id]
        cell = lambda name: row[positions[name]].strip()
        data = record.get('data', {})
        created = parse_date(cell('Дата создания сделки')); updated = parse_date(cell('Дата редактирования'))
        expected = dict(branch_id=BRANCH, origin='import', source_system='amocrm', source_tenant=TENANT,
                        source_record_id=external_id, source_pipeline=cell('Воронка'), source_stage=cell('Этап сделки'),
                        source_channel_raw=cell('Источник заявок'), source_company_yclients_id=COMPANY,
                        source_created_at_local=created, source_updated_at_local=updated,
                        source_file_sha256=SOURCE_SHA, source_csv_record_ordinal=str(ordinal), source_row_sha256=digest(row))
        if (cell('ID компании YC1') != COMPANY or not created or not updated or updated < created or
                not expected['source_pipeline'] or not expected['source_stage'] or
                any(data.get(key) != value for key, value in expected.items())):
            raise ValueError('AMO_SOURCE_ROW_MISMATCH')
        key = contact_key(row, positions)
        if key is None:
            raise ValueError('AMO_SOURCE_CONTACT_AMBIGUOUS')
        group = cell('ID клиента, Yclients')
        if group:
            groups.add(group)
        selected.append(dict(externalId=external_id, sourceRowSha256=expected['source_row_sha256'],
                             sourceClientKey=group, **key))
    cohort = []
    # The planner checks a source YC group across the whole CSV, even if other
    # rows belong to another branch or are outside this <=1000-row packet.
    for external_id, (_, row) in source.items():
        group = row[positions['ID клиента, Yclients']].strip()
        if group and group in groups:
            key = contact_key(row, positions)
            if key:
                cohort.append(dict(sourceClientKey=group, externalId=external_id, **key))
    return dict(version=VERSION, sourceFileSha256=SOURCE_SHA, selected=selected, cohort=cohort)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--source-csv', type=Path, required=True)
    args = parser.parse_args()
    try:
        raw = sys.stdin.buffer.read(MAX_INPUT + 1)
        if len(raw) > MAX_INPUT:
            raise ValueError('AMO_SOURCE_INPUT_LIMIT')
        request = json.loads(raw)
        header, rows, source_sha = read_csv(args.source_csv)
        result = verify_rows(header, rows, source_sha, request)
        print(json.dumps(result, ensure_ascii=True, separators=(',', ':')))
    except Exception:
        # Never echo parser exceptions, raw cells, paths or request bodies.
        print('{"error":"AMO_SOURCE_VERIFICATION_FAILED"}')
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
