#!/bin/sh
set -eu
cd "$(dirname "$0")/../.."
node --test tests/domain/payroll-reconciliation.test.mjs tests/domain/payroll-overview.test.mjs tests/domain/my-payroll.test.mjs tests/domain/payroll-crm-facts.test.mjs tests/domain/reporting.test.mjs
