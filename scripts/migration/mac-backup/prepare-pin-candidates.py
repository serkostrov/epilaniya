#!/usr/bin/env python3
"""Prepare private pin candidates from exact reviewed originals, without installing them."""
import argparse
import hashlib
import json
import os
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
CHANGED = ('modules/domain/operations/operations.mjs','modules/domain/payroll/payroll-source-aliases.mjs',
           'modules/domain/payroll/payroll-source-settings.mjs','modules/domain/payroll/payroll-source-facts.mjs',
           'modules/domain/payroll/payroll-backup-verifier.mjs','modules/domain/payroll/payroll-mac-receipt.mjs',
           'modules/domain/payroll/payroll-backup-binding.mjs','modules/domain/imports/migration-backup.mjs',
           'modules/domain/engine.mjs','modules/domain/config.mjs','modules/domain/errors.mjs',
           'scripts/migration/mac_backup_executor_adapter.py','scripts/migration/mac-backup/executor-check.mjs',
           'scripts/migration/mac-backup/registry.mjs','scripts/migration/mac-backup/server-capture.py')


LEGACY_LAYOUT_PINS = {
    'modules/domain/migration-backup.mjs',
    'modules/domain/operations.mjs',
    'modules/domain/payroll-backup-binding.mjs',
    'modules/domain/payroll-backup-verifier.mjs',
    'modules/domain/payroll-mac-receipt.mjs',
    'modules/domain/payroll-source-aliases.mjs',
    'modules/domain/payroll-source-facts.mjs',
    'modules/domain/payroll-source-settings.mjs',
}


def digest(data):
    return hashlib.sha256(data).hexdigest()


def source(path, expected):
    if path.is_symlink(): raise ValueError('SOURCE_SYMLINK')
    data=path.read_bytes()
    if digest(data)!=expected: raise ValueError('SOURCE_HASH_CHANGED')
    return data


def save(path,data):
    fd=os.open(path,os.O_WRONLY|os.O_CREAT|os.O_EXCL|os.O_NOFOLLOW,0o600)
    with os.fdopen(fd,'wb') as output:
        output.write(data);output.flush();os.fsync(output.fileno())


def main():
    p=argparse.ArgumentParser(description=__doc__)
    p.add_argument('--pins',type=Path,required=True);p.add_argument('--pins-sha256',required=True)
    p.add_argument('--manifest',type=Path,required=True);p.add_argument('--manifest-sha256',required=True)
    p.add_argument('--executor-candidate',type=Path,required=True);p.add_argument('--executor-sha256',required=True)
    p.add_argument('--output-directory',type=Path,required=True)
    args=p.parse_args()
    pins=json.loads(source(args.pins,args.pins_sha256))
    manifest=json.loads(source(args.manifest,args.manifest_sha256))
    executor=source(args.executor_candidate,args.executor_sha256)
    if not isinstance(pins,dict) or not isinstance(manifest.get('files'),dict): raise ValueError('PIN_FORMAT_INVALID')
    if LEGACY_LAYOUT_PINS.intersection(pins): raise ValueError('PIN_LAYOUT_REVIEW_REQUIRED')
    if not args.output_directory.is_dir() or args.output_directory.is_symlink() or args.output_directory.stat().st_mode & 0o077:
        raise ValueError('PRIVATE_OUTPUT_DIRECTORY_REQUIRED')
    for name in CHANGED:
        file=ROOT/name
        if file.is_symlink() or not file.is_file(): raise ValueError('PIN_SOURCE_INVALID')
        pins[name]=digest(file.read_bytes())
    pins_bytes=(json.dumps(pins,ensure_ascii=False,indent=2)+'\n').encode()
    manifest['files']['executor.py']=digest(executor)
    manifest['files']['receiver-pins.json']=digest(pins_bytes)
    manifest['executorSourceUnchanged']=False
    manifest['rootReportedInstalledThreeHashMatch']=False
    manifest['newReceiverPinsReviewed']=False
    manifest['newReceiverFiles']=list(CHANGED)
    manifest_bytes=(json.dumps(manifest,ensure_ascii=False,indent=2)+'\n').encode()
    save(args.output_directory/'receiver-pins.json',pins_bytes)
    save(args.output_directory/'tools-manifest.json',manifest_bytes)
    print('Private pin candidates created; installation and review are still required.')


if __name__=='__main__': main()
