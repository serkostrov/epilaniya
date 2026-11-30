/**
 * Pure validation of stage_legacy_xls.py finance rows; no CRM facts or UTC times.
 * A source cashbox name identifies an account only within one source XLS/scope.
 * Money in the JSON-safe report is an exact decimal string of minor units.
 */
const MAX_SAFE_MINOR = BigInt(Number.MAX_SAFE_INTEGER);
const HASH = /^[a-f0-9]{64}$/;
const compare = (left, right) => left < right ? -1 : left > right ? 1 : 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const minorAsNumber = value => {
  const absolute = value < 0n ? -value : value;
  return Number(`${value < 0n ? '-' : ''}${absolute / 100n}.${String(absolute % 100n).padStart(2, '0')}`);
};

function invalid(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

/** Do not multiply a binary floating-point amount or round a source fraction. */
export function sourceRublesToMinor(value) {
  if (!['number', 'string', 'bigint'].includes(typeof value) ||
      (typeof value === 'number' && !Number.isFinite(value))) invalid('MONEY_FORMAT_INVALID');
  const raw = String(value).trim().replace(/^'+/, '').replaceAll('−', '-')
    .replace(/[\s\u00a0\u202f₽]/g, '').replace(',', '.');
  const match = /^([+-]?)(\d+)(?:\.(\d+))?$/.exec(raw);
  if (!match) invalid('MONEY_FORMAT_INVALID');
  const fraction = match[3] ?? '';
  if (/[^0]/.test(fraction.slice(2))) invalid('MONEY_PRECISION_INVALID');
  const minor = (BigInt(match[2]) * 100n + BigInt(fraction.slice(0, 2).padEnd(2, '0'))) *
    (match[1] === '-' ? -1n : 1n);
  if (typeof value === 'number' && (minor > MAX_SAFE_MINOR || minor < -MAX_SAFE_MINOR ||
      minorAsNumber(minor - 1n) === value || minorAsNumber(minor + 1n) === value))
    invalid('MONEY_NUMBER_UNSAFE');
  return minor;
}

function sourceMinor(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) invalid('MONEY_NUMBER_UNSAFE');
  if (!['number', 'string', 'bigint'].includes(typeof value) || !/^[+-]?\d+$/.test(String(value)))
    invalid('MINOR_UNITS_INVALID');
  return BigInt(value);
}

/** A calendar-only normalization; a missing time, offset or invalid day is rejected. */
export function normalizeSourceCashLocalTime(value) {
  if (typeof value !== 'string') invalid('LOCAL_TIMESTAMP_INVALID');
  const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(value.trim());
  if (!match) invalid('LOCAL_TIMESTAMP_INVALID');
  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > days[month - 1] ||
      hour > 23 || minute > 59 || second > 59) invalid('LOCAL_TIMESTAMP_INVALID');
  return `${yearText}-${monthText}-${dayText}T${hourText}:${minuteText}:${secondText}`;
}

/**
 * For every same-cashbox/second group, balance - amount must give one common
 * opening balance. The group's closing is that base plus all signed amounts.
 * Adjacent groups must join exactly. Duplicate source keys are errors, never
 * silently removed; signed totals count the supplied rows, including duplicates.
 * Invalid/ambiguous accounts have no planned opening/closing. Totals become
 * null only when an input amount is invalid, rather than exposing partial sums.
 */
export function reconcileSourceCashRows(rows) {
  if (!Array.isArray(rows)) throw new TypeError('Source finance rows must be an array');
  const errors = [], accounts = new Map(), seen = new Map();
  let total = 0n, invalidAmounts = 0, validatedRowCount = 0;
  const allTimes = [];
  rows.forEach((row, rowIndex) => {
    const fields = object(row?.fields) ? row.fields : {};
    const cashbox = typeof fields.cashbox === 'string' && fields.cashbox.trim() ? fields.cashbox : null;
    let account;
    if (cashbox !== null) {
      account = accounts.get(cashbox);
      if (!account) {
        account = { cashbox, rowCount: 0, validatedRowCount: 0, amounts: 0n,
          invalidAmounts: 0, invalidRows: 0, files: new Set(), branches: new Set(), groups: new Map() };
        accounts.set(cashbox, account);
      }
      account.rowCount++;
    }
    const location = {
      ...(cashbox !== null ? { cashbox } : {}),
      ...(typeof row?.sourceKey === 'string' && HASH.test(row.sourceKey) ? { sourceKey: row.sourceKey } : {}),
      ...(Number.isSafeInteger(row?.excelRow) && row.excelRow > 0 ? { excelRow: row.excelRow } : { rowIndex }),
    };
    let rowInvalid = false;
    const issue = (code, details = {}) => {
      errors.push({ code, ...location, ...details });
      rowInvalid = true;
    };
    const parse = (field, value, fn) => {
      try { return fn(value); }
      catch (error) { issue(error.code ?? 'SOURCE_VALUE_INVALID', { field }); return null; }
    };
    if (!object(row) || !object(row.fields)) issue('SOURCE_ROW_INVALID');
    if (row?.sourceKind !== 'yclients_finance_report' || row?.sourceIdKind !== 'synthetic_file_row')
      issue('SOURCE_KIND_INVALID');
    if (cashbox === null) issue('CASH_ACCOUNT_MISSING', { field: 'fields.cashbox' });
    if (typeof row?.sourceFileSha256 !== 'string' || !HASH.test(row.sourceFileSha256)) issue('SOURCE_FILE_INVALID');
    else account?.files.add(row.sourceFileSha256);
    const branch = row?.sourceBranchYclientsId;
    if (branch !== null && (typeof branch !== 'string' || !/^\d+$/.test(branch))) issue('SOURCE_BRANCH_INVALID');
    else account?.branches.add(branch);
    if (!Number.isSafeInteger(row?.excelRow) || row.excelRow < 1) issue('SOURCE_ROW_NUMBER_INVALID');
    if (!location.sourceKey) issue('SOURCE_KEY_INVALID');
    else if (seen.has(row.sourceKey)) {
      const prior = seen.get(row.sourceKey);
      issue('DUPLICATE_SOURCE_KEY', { firstExcelRow: prior.excelRow });
      if (prior.cashbox !== cashbox && accounts.has(prior.cashbox)) accounts.get(prior.cashbox).invalidRows++;
    } else seen.set(row.sourceKey, { cashbox, excelRow: row.excelRow });

    const amount = parse('amountMinor', row?.amountMinor, sourceMinor);
    const sourceAmount = parse('fields.amount_rub', fields.amount_rub, sourceRublesToMinor);
    const balance = parse('fields.cash_balance_rub', fields.cash_balance_rub, sourceRublesToMinor);
    const at = parse('fields.occurred_at_local', fields.occurred_at_local, normalizeSourceCashLocalTime);
    if (amount === null) {
      invalidAmounts++;
      if (account) account.invalidAmounts++;
    } else {
      total += amount;
      if (account) account.amounts += amount;
    }
    if (amount !== null && sourceAmount !== null && amount !== sourceAmount)
      issue('SOURCE_AMOUNT_MISMATCH', { expectedMinor: sourceAmount.toString(), actualMinor: amount.toString() });
    if (at !== null) allTimes.push(at);
    if (account && at !== null) {
      if (!account.groups.has(at)) account.groups.set(at, []);
      if (amount !== null && balance !== null)
        account.groups.get(at).push({ amount, balance, sourceKey: location.sourceKey });
    }
    if (rowInvalid) { if (account) account.invalidRows++; }
    else { validatedRowCount++; if (account) account.validatedRowCount++; }
  });

  const results = [...accounts.values()].sort((a, b) => compare(a.cashbox, b.cashbox)).map(account => {
    const sourceAmbiguous = account.files.size !== 1 || account.branches.size !== 1;
    if (sourceAmbiguous) errors.push({ code: 'ACCOUNT_SOURCE_AMBIGUOUS', cashbox: account.cashbox,
      sourceFileCount: account.files.size, sourceBranchCount: account.branches.size });
    const times = [...account.groups.keys()].sort(compare);
    let opening = null, closing = null, previousClosing = null, previousAt = null;
    let reconciled = !account.invalidRows && !sourceAmbiguous;
    if (reconciled) for (const at of times) {
      const group = account.groups.get(at);
      const bases = [...new Set(group.map(row => (row.balance - row.amount).toString()))].map(BigInt).sort(compare);
      if (bases.length !== 1) {
        errors.push({ code: 'AMBIGUOUS_GROUP_BASE', cashbox: account.cashbox, occurredAtLocal: at,
          candidateBasesMinor: bases.map(String), sourceKeys: group.map(row => row.sourceKey).sort(compare) });
        reconciled = false;
        previousClosing = null;
        previousAt = at;
        continue;
      }
      const base = bases[0];
      const sum = group.reduce((value, row) => value + row.amount, 0n);
      if (at === times[0]) opening = base;
      if (previousClosing !== null && previousClosing !== base) {
        errors.push({ code: 'BALANCE_DISCONTINUITY', cashbox: account.cashbox,
          previousAtLocal: previousAt, occurredAtLocal: at,
          expectedMinor: previousClosing.toString(), actualMinor: base.toString(),
          differenceMinor: (base - previousClosing).toString() });
        reconciled = false;
      }
      closing = base + sum;
      previousClosing = closing;
      previousAt = at;
    }
    return {
      cashbox: account.cashbox, ok: reconciled,
      rowCount: account.rowCount, validatedRowCount: account.validatedRowCount, groupCount: times.length,
      startsAtLocal: times[0] ?? null, endsAtLocal: times.at(-1) ?? null,
      openingMinor: reconciled && opening !== null ? opening.toString() : null,
      closingMinor: reconciled && closing !== null ? closing.toString() : null,
      signedTotalMinor: account.invalidAmounts ? null : account.amounts.toString(),
    };
  });
  allTimes.sort(compare);
  return {
    version: 1, rule: 'balance_before_timestamp_group_plus_row_amount', ok: errors.length === 0,
    rowCount: rows.length, validatedRowCount, groupCount: results.reduce((sum, account) => sum + account.groupCount, 0),
    startsAtLocal: allTimes[0] ?? null, endsAtLocal: allTimes.at(-1) ?? null,
    signedTotalMinor: invalidAmounts ? null : total.toString(), accounts: results, errors,
  };
}
