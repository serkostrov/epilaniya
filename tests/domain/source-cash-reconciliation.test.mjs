import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSourceCashLocalTime, reconcileSourceCashRows, sourceRublesToMinor } from '../../modules/domain/imports/source-cash-reconciliation.mjs';

const hash = number => BigInt(number).toString(16).padStart(64, '0');
function rubles(minor) {
  const value = BigInt(minor), absolute = value < 0n ? -value : value;
  return `${value < 0n ? '-' : ''}${absolute / 100n}.${String(absolute % 100n).padStart(2, '0')}`;
}
function row(id, amount, balance, at = '2026-09-28 10:00:00', cashbox = 'Cashbox A') {
  return { sourceKind: 'yclients_finance_report', sourceIdKind: 'synthetic_file_row', sourceKey: hash(id),
    sourceFileSha256: hash(1000), sourceBranchYclientsId: null, excelRow: id + 1,
    amountMinor: amount, fields: { cashbox, amount_rub: rubles(amount), cash_balance_rub: rubles(balance),
      occurred_at_local: at, author: 'PRIVATE_AUTHOR', counterparty: 'PRIVATE_COUNTERPARTY', comment: 'PRIVATE_COMMENT' } };
}
const sameSecond = () => [row(1, 300, 1300), row(2, -200, 800), row(3, 50, 1150, '2026-09-28 10:00:01')];

test('same-second balances represent the group base plus each row, not a running order', () => {
  const report = reconcileSourceCashRows(sameSecond());
  assert.equal(report.ok, true);
  assert.equal(report.rowCount, 3);
  assert.equal(report.groupCount, 2);
  assert.equal(report.signedTotalMinor, '150');
  assert.deepEqual(report.accounts[0], { cashbox: 'Cashbox A', ok: true, rowCount: 3, validatedRowCount: 3,
    groupCount: 2, startsAtLocal: '2026-09-28T10:00:00', endsAtLocal: '2026-09-28T10:00:01',
    openingMinor: '1000', closingMinor: '1150', signedTotalMinor: '150' });
});
test('row permutation does not change account groups or exact reconciliation', () => {
  const [a, b, c] = sameSecond();
  const expected = reconcileSourceCashRows([a, b, c]);
  for (const rows of [[a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]])
    assert.deepEqual(reconcileSourceCashRows(rows), expected);
});
test('equal seconds on different accounts stay separate and negative opening is preserved', () => {
  const report = reconcileSourceCashRows([row(1, 100, -100), row(2, 200, 200, undefined, 'Cashbox B')]);
  assert.equal(report.ok, true);
  assert.equal(report.groupCount, 2);
  assert.equal(report.accounts[0].openingMinor, '-200');
  assert.equal(report.accounts[1].openingMinor, '0');
});
test('different candidate bases at the same timestamp make the account ambiguous', () => {
  const report = reconcileSourceCashRows([row(1, 300, 1300), row(2, -200, 801)]);
  assert.equal(report.ok, false);
  assert.equal(report.accounts[0].openingMinor, null);
  assert.equal(report.accounts[0].closingMinor, null);
  assert.deepEqual(report.errors[0].candidateBasesMinor, ['1000', '1001']);
  assert.equal(report.errors[0].code, 'AMBIGUOUS_GROUP_BASE');
});
test('an incorrect balance between groups reports the exact discontinuity', () => {
  const rows = sameSecond();
  rows[2].fields.cash_balance_rub = '12.50';
  const report = reconcileSourceCashRows(rows);
  assert.equal(report.ok, false);
  assert.equal(report.errors[0].code, 'BALANCE_DISCONTINUITY');
  assert.equal(report.errors[0].expectedMinor, '1100');
  assert.equal(report.errors[0].actualMinor, '1200');
  assert.equal(report.errors[0].differenceMinor, '100');
  assert.equal(report.accounts[0].closingMinor, null);
});
test('duplicate source keys are rejected without silently deduplicating rows', () => {
  const a = row(1, 100, 100);
  const report = reconcileSourceCashRows([a, structuredClone(a)]);
  assert.equal(report.ok, false);
  assert.equal(report.rowCount, 2);
  assert.equal(report.signedTotalMinor, '200');
  assert.equal(report.errors[0].code, 'DUPLICATE_SOURCE_KEY');
  assert.equal(report.accounts[0].openingMinor, null);
  const b = row(2, 100, 100, undefined, 'Cashbox B');
  b.sourceKey = a.sourceKey;
  assert.ok(reconcileSourceCashRows([a, b]).accounts.every(account => !account.ok));
});
test('formatted rubles convert exactly, including negative fractions and zero', () => {
  for (const [value, expected] of [["'1\u00a0234,56 ₽", 123456n], ['−0,01', -1n], [0, 0n], [0.29, 29n], ['1.2300', 123n], [-1.25, -125n]])
    assert.equal(sourceRublesToMinor(value), expected);
  for (const value of [null, true, '', 'NaN', Infinity, '1.001', '0.30000000000000004'])
    assert.throws(() => sourceRublesToMinor(value));
});
test('staged amountMinor must equal the original ruble amount', () => {
  const a = row(1, 100, 100);
  a.fields.amount_rub = '1.01';
  const report = reconcileSourceCashRows([a]);
  assert.equal(report.ok, false);
  assert.equal(report.errors[0].code, 'SOURCE_AMOUNT_MISMATCH');
  assert.equal(report.accounts[0].closingMinor, null);
});
test('local time validation never fills missing fields or adds a timezone', () => {
  assert.equal(normalizeSourceCashLocalTime('2024-02-29 23:59:59'), '2024-02-29T23:59:59');
  assert.equal(normalizeSourceCashLocalTime('2026-09-28T10:00:00'), '2026-09-28T10:00:00');
  for (const value of ['2026-02-29 10:00:00', '2026-04-31 10:00:00', '0000-01-01 00:00:00',
    '2026-09-28', '2026-09-28 10:00', '2026-09-28 24:00:00', '2026-09-28T10:00:00Z',
    '2026-09-28T10:00:00+03:00', '2026-09-28T10:00:00.001', 0, null])
    assert.throws(() => normalizeSourceCashLocalTime(value), { code: 'LOCAL_TIMESTAMP_INVALID' });
});
test('unsafe numeric input fails and exact BigInt arithmetic does not overflow', () => {
  assert.throws(() => sourceRublesToMinor(Number.MAX_SAFE_INTEGER), { code: 'MONEY_NUMBER_UNSAFE' });
  // Even below MAX_SAFE_INTEGER cents, a double can collapse two adjacent cents.
  assert.throws(() => sourceRublesToMinor(90071992547409.9), { code: 'MONEY_NUMBER_UNSAFE' });
  assert.equal(sourceRublesToMinor('90071992547409.90'), 9007199254740990n);
  const unsafe = row(1, '9007199254740992', '9007199254740992');
  unsafe.amountMinor = Number.MAX_SAFE_INTEGER + 1;
  const invalid = reconcileSourceCashRows([unsafe]);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.signedTotalMinor, null);
  assert.equal(invalid.errors[0].code, 'MONEY_NUMBER_UNSAFE');
  const large = 9007199254740993n;
  const report = reconcileSourceCashRows([row(1, large, large), row(2, large.toString(), large)]);
  assert.equal(report.ok, true);
  assert.equal(report.signedTotalMinor, '18014398509481986');
  assert.equal(report.accounts[0].closingMinor, '18014398509481986');
  assert.doesNotThrow(() => JSON.stringify(report));
});
test('same account labels from separate files or source branches are not silently merged', () => {
  const a = row(1, 100, 100), b = row(2, 200, 200);
  b.sourceFileSha256 = hash(2000);
  const report = reconcileSourceCashRows([a, b]);
  assert.equal(report.ok, false);
  assert.ok(report.errors.some(error => error.code === 'ACCOUNT_SOURCE_AMBIGUOUS'));
  assert.equal(report.accounts[0].closingMinor, null);
  b.sourceFileSha256 = a.sourceFileSha256;
  b.sourceBranchYclientsId = '10';
  assert.equal(reconcileSourceCashRows([a, b]).ok, false);
});
test('invalid source rows fail closed without leaking personal fields or mutating input', () => {
  const rows = sameSecond();
  const before = structuredClone(rows);
  const report = reconcileSourceCashRows(rows);
  assert.deepEqual(rows, before);
  assert.doesNotMatch(JSON.stringify(report), /PRIVATE_|counterparty|author|comment/);
  for (const patch of [{ sourceKey: '' }, { sourceKind: 'other' }, { sourceFileSha256: '' }, { excelRow: 0 }]) {
    const invalid = reconcileSourceCashRows([{ ...row(1, 100, 100), ...patch }]);
    assert.equal(invalid.ok, false);
    assert.equal(invalid.accounts[0].openingMinor, null);
  }
  assert.equal(reconcileSourceCashRows([null]).ok, false);
  assert.deepEqual(reconcileSourceCashRows([]).accounts, []);
});
