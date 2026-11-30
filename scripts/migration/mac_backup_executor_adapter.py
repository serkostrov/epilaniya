"""Narrow registry adapter for the private WF-27 payroll executor."""
import json
import re
import subprocess
from pathlib import Path

ROOT = Path('/srv/epilaniya')
BRIDGE = ROOT / 'scripts/migration/mac-backup/executor-check.mjs'


def is_mac_reference(reference):
    return isinstance(reference, str) and re.fullmatch(r'mac-receipt:[a-f0-9]{32}', reference) is not None


def check(reference, *, fresh, require_lease=False):
    if not is_mac_reference(reference):
        raise ValueError('MAC_BACKUP_REFERENCE_INVALID')
    request = {'reference': reference, 'fresh': bool(fresh), 'requireLease': bool(require_lease)}
    process = subprocess.run(['node', str(BRIDGE)], input=json.dumps(request).encode(),
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=15)
    if process.returncode:
        raise ValueError('MAC_BACKUP_NOT_READY')
    response = json.loads(process.stdout)
    if response.get('reference') != reference or set(response.get('files', {})) != {'database.dump', 'runtime-private.tar.gz'}:
        raise ValueError('MAC_BACKUP_NOT_READY')
    return response
