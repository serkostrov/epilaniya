#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
node --test tests/domain/payroll-backup-binding.test.mjs tests/domain/payroll-mac-receipt.test.mjs
python3 tests/migration/mac-backup-root-runtime-test.py
python3 tests/migration/mac-backup-archive-test.py
python3 tests/migration/mac-backup-config-test.py
python3 tests/migration/mac-backup-stream-test.py
python3 tests/migration/mac-backup-tools-test.py
python3 tests/migration/mac-backup-recovery-test.py
