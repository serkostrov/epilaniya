#!/usr/bin/env python3
"""Create a reviewed candidate from the exact private executor; never edit it in place."""
import argparse
import hashlib
import os
from pathlib import Path
import re

EXPECTED = 'a1e30cdc6e2f26087f37fa3563ad3daae6075a77ce6572d657569cbb4bddae1d'


def replace_once(source, old, new):
    if source.count(old) != 1:
        raise ValueError('EXPECTED_EXECUTOR_CONTEXT_CHANGED')
    return source.replace(old, new, 1)


def transform(source):
    source = replace_once(source,
        "    require(Path(reference).is_absolute() and Path(reference).parent == PRODUCTION_ROOT / '.runtime/backups',\n            'PRODUCTION_BACKUP_REFERENCE_REQUIRED')",
        "    require((isinstance(reference, str) and re.fullmatch(r'mac-receipt:[a-f0-9]{32}', reference) is not None) or (Path(reference).is_absolute() and Path(reference).parent == PRODUCTION_ROOT / '.runtime/backups'),\n            'PRODUCTION_BACKUP_REFERENCE_REQUIRED')")
    source = replace_once(source,
        "    def backup(self, reference, fresh=True):\n        from scripts.migration.run_yclients_products import verify_backup",
        "    def backup(self, reference, fresh=True):\n        from scripts.migration.mac_backup_executor_adapter import is_mac_reference, check\n        if is_mac_reference(reference): return check(reference, fresh=fresh)\n        from scripts.migration.run_yclients_products import verify_backup")
    source = replace_once(source,
        "    require(phase in ('preview','apply'), 'ONLY_WF27_PREVIEW_APPLY')\n    require(state.get('backup')",
        "    require(phase in ('preview','apply'), 'ONLY_WF27_PREVIEW_APPLY')\n    from scripts.migration.mac_backup_executor_adapter import is_mac_reference\n    if resume and is_mac_reference(job['backupReference']):\n        frozen = state['phases'].get(phase)\n        require(frozen and frozen['status'] == 'unknown', 'ONLY_UNKNOWN_COMMAND_CAN_RESUME')\n        observed = adapter.records('business_operations', {'idempotency_key':frozen['operationKey']})\n        require(len(observed) <= 1 and all(row.get('command_code') == 'WF-27' for row in observed), 'UNKNOWN_OPERATION_READBACK_AMBIGUOUS')\n    require(state.get('backup')")
    source = replace_once(source,
        "    entry['attempts'] += 1\n    private_save(path, state)  # Persist exact actor/network/key/body before the sole POST.",
        "    from scripts.migration.mac_backup_executor_adapter import is_mac_reference, check\n    if not resume and phase == 'apply' and is_mac_reference(job['backupReference']):\n        check(job['backupReference'], fresh=True, require_lease=True)\n    entry['attempts'] += 1\n    private_save(path, state)  # Persist exact actor/network/key/body before the sole POST.")
    return source


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source', type=Path)
    parser.add_argument('output', type=Path)
    args = parser.parse_args()
    if args.source.is_symlink() or args.output.exists() or args.output.is_symlink():
        raise ValueError('REGULAR_SOURCE_AND_NEW_OUTPUT_REQUIRED')
    data = args.source.read_bytes()
    if hashlib.sha256(data).hexdigest() != EXPECTED:
        raise ValueError('EXECUTOR_SHA256_CHANGED')
    candidate = transform(data.decode()).encode()
    compile(candidate, '<executor-candidate>', 'exec')
    fd = os.open(args.output, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(fd, 'wb') as output:
        output.write(candidate); output.flush(); os.fsync(output.fileno())
    print('candidate_sha256=' + hashlib.sha256(candidate).hexdigest())


if __name__ == '__main__':
    main()
