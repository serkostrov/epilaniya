import {requireThat} from '../errors.mjs';
import {digest} from '../store.mjs';
import {isPaidSourceFormat} from './payroll-source-paid-read.mjs';
import {isPayrollSourceTotalsSnapshot} from './payroll-source-scope.mjs';
import {payrollPreviewFactsHash, payrollPreviewSettingsHash} from './payroll-source-preview.mjs';
import {importedPayrollAssignment} from './payroll-assignment-source.mjs';
import {sourceLocalToInstant} from '../imports/source-visit-plan.mjs';

const LIMIT = 1000;
const sha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = value => typeof value === 'string' && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
const revision = value => Number.isSafeInteger(value) && value > 0;
const day = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
const previousDay = value => new Date(Date.parse(value) - 86400000).toISOString().slice(0, 10);
const fields = (value, names) => value && typeof value === 'object' && !Array.isArray(value) &&
  Object.keys(value).sort().join(',') === [...names].sort().join(',');
const fail = (ok, code, message) => requireThat(ok, code, message, 409);
const active = snapshot => ['source', 'verified'].includes(snapshot.status);
const snapshotScope = (snapshot, assignment) => snapshot.coverage_json?.paidServiceProof?.sourceEmployeeId === assignment.source_employee_id ||
  snapshot.coverage_json?.employeeControls?.some(row => row.employeeId === assignment.employee_id);

function verifyCabinetObservation(source, evidence) {
  const cabinetDate = day => day.split('-').reverse().join('.');
  const {capturedAt, sourceTenant, sourceSchemeId, sourceRuleId, sourceEmployeeId, staffName, validFrom, services} = evidence;
  const assignments = source?.schemeSummary?.[sourceTenant];
  const days = source?.daysByBranch?.[sourceTenant];
  const assigned = Array.isArray(assignments) && assignments.filter(row =>
    row[0] === sourceSchemeId && row[1] === sourceRuleId && row[2] === sourceEmployeeId &&
    row[3] === staffName && row[4] === cabinetDate(validFrom));
  fail(source?.capturedAt === capturedAt && assigned?.length === 1 && source.ruleUrls?.[sourceRuleId] &&
    Array.isArray(days) && services.every(line => {
      if (line.workDate < validFrom || line.workDate > capturedAt.slice(0,10) ||
          !line.sourceKey.startsWith(`yclients:${sourceTenant}:`)) return false;
      const selected = days.filter(row => row.date === cabinetDate(line.workDate));
      if (selected.length !== 1 || selected[0].staff.filter(name => name === staffName).length !== 1) return false;
      const column = selected[0].staff.indexOf(staffName) + 1;
      const matches = selected[0].rows.filter(row => row[0] === line.time && Array.isArray(row[column]))
        .flatMap(row => row[column].slice(1)).filter(row => row[0] === 'fa fa-usd' && row[1] === line.serviceTitle);
      const amount = matches.length === 1 && /^([0-9]+)(?:\.([0-9]{1,2}))?$/.exec(String(matches[0][2]).replace(/[\s\u00a0]/g,'').replace(',','.'));
      return amount && BigInt(amount[1]) * 100n + BigInt((amount[2] ?? '').padEnd(2,'0')) === BigInt(line.amountMinor);
    }), 'PAYROLL_ASSIGNMENT_REVISION_EVIDENCE', 'Исходный кабинет не подтверждает дату назначения или построчные суммы');
}

export async function revisePayrollAssignment(tx, actor, request, {authorize, get, verifyEvidence, readSource, preview, validateRule}) {
  const {action,recordId,expectedRevision,values} = request;
  const bind = action === 'assignment_bind';
  const {employeeId, branchId, schemeId, expectedSchemeRevision, validFrom, snapshots, evidence, evidenceFileId,
    evidenceFileSha256, sourceFileId, stage, previewHash, previousAssignmentId, expectedPreviousRevision} = values;
  fail(id(recordId) && revision(expectedRevision) && id(employeeId) && id(branchId) && id(schemeId) &&
    revision(expectedSchemeRevision) && (!bind || id(previousAssignmentId) && previousAssignmentId !== recordId && revision(expectedPreviousRevision)) && day(validFrom) && Array.isArray(snapshots) && snapshots.length > 0 &&
    snapshots.length <= LIMIT && snapshots.every(row => fields(row, ['id', 'revision']) && id(row.id) && revision(row.revision)) &&
    new Set(snapshots.map(row => row.id)).size === snapshots.length &&
    id(evidenceFileId) && sha256(evidenceFileSha256) && id(sourceFileId) && sourceFileId !== evidenceFileId &&
    ['preview', 'apply'].includes(stage) && (stage === 'apply' ? sha256(previewHash) : previewHash === undefined),
  'PAYROLL_ASSIGNMENT_REVISION_INVALID', 'Укажите текущую версию, даты, точные исходные снимки и этап операции');
  fail(fields(evidence, ['format', 'capturedAt', 'sourceSha256', 'sourceTenant', 'sourceEmployeeId', 'sourceSchemeId',
    'sourceRuleId', 'staffName', 'validFrom', 'services']) && evidence.format === 'epilaniya.yclients-assignment-correction.v1' &&
    typeof evidence.capturedAt === 'string' && evidence.capturedAt.endsWith('Z') &&
    Number.isFinite(Date.parse(evidence.capturedAt)) && evidence.capturedAt.slice(0, 10) >= validFrom &&
    sha256(evidence.sourceSha256) && [evidence.sourceTenant, evidence.sourceEmployeeId, evidence.sourceSchemeId, evidence.sourceRuleId].every(id) &&
    typeof evidence.staffName === 'string' && evidence.staffName.trim().length > 0 && evidence.validFrom === validFrom && Array.isArray(evidence.services) && evidence.services.length > 0 &&
    evidence.services.length <= LIMIT && evidence.services.every(row => fields(row, ['sourceKey','workDate','time','serviceTitle','amountMinor']) &&
      /^yclients:[1-9]\d*:([1-9]\d*):service:[1-9]\d*$/.test(row.sourceKey) &&
      day(row.workDate) && /^([01]\d|2[0-3]):[0-5]\d$/.test(row.time) &&
      typeof row.serviceTitle === 'string' && row.serviceTitle.trim().length > 0 && /^\d{1,15}$/.test(row.amountMinor)) &&
    new Set(evidence.services.map(row => row.sourceKey)).size === evidence.services.length,
  'PAYROLL_ASSIGNMENT_REVISION_EVIDENCE', 'Нужен исходный снимок назначения и контроль по каждой услуге');

  // Match WF-27's lock order. Neither an import nor a payroll close may commit
  // between preflight and the assignment / snapshot writes.
  await tx.lock(`payroll-source-settings:${tx.networkId}`);
  await tx.lock(`import:${tx.networkId}:yclients:${evidence.sourceTenant}`);
  await tx.lock(`payroll-configuration:${tx.networkId}`);
  await tx.lock(`reporting:${tx.networkId}`);
  await tx.lock(`payroll-assignment:${tx.networkId}:${employeeId}`);
  const attachmentRequest = {sourceFileIds:[evidenceFileId,sourceFileId], checksums:{[evidenceFileId]:evidenceFileSha256,[sourceFileId]:evidence.sourceSha256}};
  await verifyEvidence(tx, actor, attachmentRequest, {packet:evidence, privateImportRequired:true});
  const {source} = await readSource(tx, actor, attachmentRequest, {apiFileId:sourceFileId});
  verifyCabinetObservation(source, evidence);

  const list = async (module, where) => {
    const rows = await tx.list(module, {where, limit:LIMIT+1});
    fail(rows.length <= LIMIT, 'PAYROLL_ASSIGNMENT_REVISION_SCAN_LIMIT', 'Область проверки превышает допустимый размер');
    return rows;
  };
  const current = await get('employee_motivation', recordId);
  const employee = await get('employees', employeeId);
  const branch = await get('branches', branchId);
  const historical = bind ? await get('employee_motivation',previousAssignmentId) : current;
  const original = importedPayrollAssignment(historical);
  const currentParameters = current.individual_parameters_json ?? {};
  const historicalParameters = historical.individual_parameters_json ?? {};
  const sameIdentity = row => row.employee_id === employeeId && row.branch_id === branchId;
  const canBind = bind && current.scheme_id === schemeId && current.valid_from === validFrom &&
    !current.source_tenant && !current.source_employee_id && !current.source_assignment_key &&
    !Object.keys(currentParameters).length && historical.revision === expectedPreviousRevision &&
    historical.valid_to === previousDay(validFrom) && historicalParameters.importedDates;
  const canSplit = !bind && current.valid_from < validFrom && Object.keys(currentParameters).every(key => key === 'importedDates');
  fail(current.revision === expectedRevision && sameIdentity(current) && sameIdentity(historical) &&
    historical.source_tenant === evidence.sourceTenant && historical.source_employee_id === evidence.sourceEmployeeId &&
    historical.source_assignment_key && original && day(original.valid_from) && original.valid_from < validFrom &&
    day(current.valid_from) && (!current.valid_to || current.valid_to >= validFrom) &&
    (canBind || canSplit) && (!employee.hired_on || employee.hired_on <= validFrom) && (!employee.left_on || employee.left_on >= validFrom),
  'PAYROLL_ASSIGNMENT_REVISION_CONFLICT', 'Текущее или прежнее исходное назначение изменилось либо не покрывает дату перехода');
  fail(branch.active === true && (await list('employee_branches', {employee_id:employeeId, branch_id:branchId})).some(row => row.active === true),
    'PAYROLL_EMPLOYEE_BRANCH_REQUIRED', 'Нет активного назначения сотрудника в филиале');
  const aliases = where => list('external_ids', {source_system:'yclients', ...where});
  const employeeAliases = await aliases({source_tenant:evidence.sourceTenant, entity_kind:'employees', external_id:evidence.sourceEmployeeId});
  const branchAliases = await aliases({entity_kind:'branches', external_id:evidence.sourceTenant, target_module:'branches'});
  fail(employeeAliases.length === 1 && employeeAliases[0].target_module === 'employees' && employeeAliases[0].target_record_id === employeeId &&
    branchAliases.length === 1 && branchAliases[0].target_record_id === branchId,
  'PAYROLL_ASSIGNMENT_REVISION_MAPPING', 'Нет точного сопоставления филиала и сотрудника с YCLIENTS');

  const start = Date.parse(sourceLocalToInstant(`${validFrom}T00:00:00`, branch.timezone));
  const currentEnd = current.valid_to ?? '9999-12-31';
  const peers = (await list('employee_motivation', {employee_id:employeeId})).filter(row =>
    row.recordID !== current.recordID && (!row.branch_id || row.branch_id === branchId));
  fail(!peers.some(row => row.valid_from <= currentEnd && current.valid_from <= (row.valid_to ?? '9999-12-31')),
    'MOTIVATION_ASSIGNMENT_OVERLAP', 'Назначения сотрудника в филиале пересекаются');
  const loadGraph = async schemeRecordId => {
    const scheme = await get('motivation_schemes', schemeRecordId);
    const links = await list('payroll_scheme_rules', {scheme_id:schemeRecordId});
    fail(links.length === 1 && links[0].branch_id === branchId && String(links[0].sort_order) === '0' && !links[0].criterion_id,
      'PAYROLL_ASSIGNMENT_REVISION_GRAPH', 'Нужна опубликованная схема с одним стандартным правилом');
    authorize(links[0]);
    const rule = await get('payroll_rules', links[0].rule_id);
    const source = scheme.source_scheme_json;
    fail(scheme.calculation_mode === 'yclients_v1' && source?.sourceSchemeId === scheme.source_scheme_id &&
      source?.sourceTenant === evidence.sourceTenant && source?.standardRuleId === rule.source_rule_id &&
      Array.isArray(source?.conditionalRules) && source.conditionalRules.length === 0 && source.capturedAt === scheme.effective_from &&
      rule.effective_from === scheme.effective_from && rule.branch_id === branchId &&
      rule.rule_json?.sourceTenant === evidence.sourceTenant && rule.rule_json?.sourceRuleId === rule.source_rule_id &&
      [scheme, rule].every(row => row.source_tenant === evidence.sourceTenant && row.publication_state === 'published' &&
        sha256(row.source_hash) && sha256(row.content_hash) && Date.parse(row.effective_from) <= start &&
        (!row.effective_to || Date.parse(row.effective_to) > start)),
    'PAYROLL_ASSIGNMENT_REVISION_GRAPH', 'Правило и схема не образуют подтверждённую версию YCLIENTS');
    validateRule(rule.rule_json);
    return {schemes:[scheme], links, rules:[rule]};
  };
  const oldGraph = await loadGraph(historical.scheme_id);
  const newGraph = await loadGraph(schemeId);
  fail(schemeId !== historical.scheme_id && newGraph.schemes[0].revision === expectedSchemeRevision &&
    newGraph.schemes[0].source_scheme_id === evidence.sourceSchemeId && newGraph.rules[0].source_rule_id === evidence.sourceRuleId,
  'PAYROLL_ASSIGNMENT_REVISION_GRAPH', 'Новая версия схемы не совпадает с подтверждённым назначением YCLIENTS');
  const sourceKey = `scheme:${evidence.sourceSchemeId}:employee:${evidence.sourceEmployeeId}:from:${validFrom}`;
  fail(!(await aliases({source_tenant:evidence.sourceTenant, entity_kind:'employee_motivation', external_id:sourceKey})).length &&
    !peers.some(row => row.source_assignment_key === sourceKey),
  'PAYROLL_ASSIGNMENT_REVISION_MAPPING', 'Исходное назначение уже сопоставлено');

  const scoped = (await list('payroll_source_snapshots', {branch_id:branchId,source_tenant:evidence.sourceTenant}))
    .filter(row => active(row) && row.period_from <= currentEnd && row.period_to >= current.valid_from && snapshotScope(row, historical));
  const affected = scoped.filter(row => isPaidSourceFormat(row.source_format));
  fail(affected.length === snapshots.length && affected.every(row =>
    row.period_from === row.period_to && row.period_from >= validFrom && snapshots.some(ref => ref.id === row.recordID && ref.revision === row.revision)),
  'PAYROLL_ASSIGNMENT_REVISION_SNAPSHOT_SET', 'Укажите все затронутые снимки с точными ревизиями и датами');
  fail(scoped.every(row => isPaidSourceFormat(row.source_format) || isPayrollSourceTotalsSnapshot(row)),
    'PAYROLL_ASSIGNMENT_REVISION_SNAPSHOT_SET', 'Есть исходный расчёт, требующий отдельного версионирования');

  const periods = (await list('payroll_periods', {})).filter(row => row.period_from <= currentEnd && row.period_to >= current.valid_from);
  const affectedIds = new Set(affected.map(row => row.recordID));
  const factIds = new Set();
  // WF-27 imported the historical graph before the operational dates were applied.
  const oldHash = payrollPreviewSettingsHash({...oldGraph, assignments:[bind ? original : current]});
  const sourceBaseByKey = new Map();
  for (const snapshot of affected) {
    authorize(snapshot);
    const facts = await list('payroll_source_facts', {snapshot_id:snapshot.recordID});
    fail(snapshot.status === 'source' && snapshot.timezone === branch.timezone &&
      !snapshot.coverage_json.paidAssignmentBinding && snapshot.coverage_json.settingsHash === oldHash &&
      (!bind || !original.valid_to || snapshot.period_to <= original.valid_to) &&
      facts.length > 0 && facts.every(row => row.employee_id === employeeId && row.source_employee_id === historical.source_employee_id &&
        row.work_date === snapshot.period_from && row.branch_id === branchId && row.fact_kind === 'service') &&
      payrollPreviewFactsHash(facts) === snapshot.coverage_json.factsHash,
    'PAYROLL_ASSIGNMENT_REVISION_SNAPSHOT_CHANGED', 'Исходные факты или закреплённая версия назначения изменились');
    for (const fact of facts) {
      authorize(fact);
      fail(!sourceBaseByKey.has(fact.source_key), 'PAYROLL_ASSIGNMENT_REVISION_SNAPSHOT_CHANGED', 'Исходная услуга повторяется в активных снимках');
      sourceBaseByKey.set(fact.source_key,fact.amount_minor);
      factIds.add(fact.recordID);
    }
  }
  const referencesSource = ref => ref?.entity === 'payroll_source_facts' && factIds.has(ref.id) ||
    ref?.entity === 'payroll_source_snapshots' && affectedIds.has(ref.id);
  const inScope = run => {
    const scope = run.policy_versions_json?.scope;
    return scope?.completeNetwork === true ||
      ((!Array.isArray(scope?.branchIds) || scope.branchIds.includes(branchId)) &&
       (!Array.isArray(scope?.employeeIds) || scope.employeeIds.includes(employeeId)));
  };
  const expenses = await list('expenses',{employee_id:employeeId});
  fail(!expenses.some(row => (row.payroll_run_id || row.payroll_period_id) && (!row.payroll_period_id || periods.some(period => period.recordID === row.payroll_period_id))),
    'PAYROLL_ASSIGNMENT_REVISION_FROZEN', 'С периодом сотрудника уже связана выплата');
  for (const period of periods) {
    const runs = await list('payroll_runs', {period_id:period.recordID});
    fail(['open','calculated'].includes(period.state) || runs.length && !runs.some(inScope),
      'PAYROLL_ASSIGNMENT_REVISION_FROZEN', 'Зарплатный период сотрудника закрыт');
    fail(!runs.some(run => inScope(run) || run.policy_versions_json?.source_refs?.some(referencesSource)),
      'PAYROLL_ASSIGNMENT_REVISION_FROZEN', 'Настройки или факты уже закреплены в ведомости');
  }
  const savedLines = await list('payroll_lines', {employee_id:employeeId, branch_id:branchId});
  fail(!savedLines.some(row => referencesSource({entity:row.source_entity,id:row.source_record_id}) ||
    row.parameters_snapshot_json?.sources?.some(referencesSource)),
  'PAYROLL_ASSIGNMENT_REVISION_FROZEN', 'Исходный факт закреплён в зарплатной строке');

  const closed = {...current, valid_to:previousDay(validFrom),
    individual_parameters_json:{importedDates:{from:original.valid_from,to:original.valid_to??null}}};
  const correction = {operationId:tx.operationId, evidenceFileId, evidenceFileSha256, sourceFileId, sourceSha256:evidence.sourceSha256,
    capturedAt:evidence.capturedAt, validFrom, previousAssignmentId:historical.recordID};
  const successor = {network_id:tx.networkId, employee_id:employeeId, branch_id:branchId, scheme_id:schemeId, valid_from:validFrom,
    valid_to:current.valid_to??null, source_tenant:historical.source_tenant, source_employee_id:historical.source_employee_id,
    source_assignment_key:sourceKey, individual_parameters_json:{sourceAssignmentCorrection:correction}};
  const rebound = (snapshot, next) => ({...snapshot.coverage_json,
    paidAssignmentBinding:{assignmentId:next.recordID, previousAssignmentId:historical.recordID, previousSettingsHash:oldHash,
      settingsHash:payrollPreviewSettingsHash({...newGraph,assignments:[next]}), operationId:tx.operationId}});
  const virtual = bind ? {...current,...successor,revision:current.revision+1} : {...successor,recordID:'9223372036854775807',revision:1};
  const dates = affected.map(row => row.period_from).sort();
  const selection = {periodFrom:validFrom, periodTo:dates.at(-1), branchIds:[branchId], employeeIds:[employeeId]};
  const baseline = await preview(tx, actor, selection);
  const calculated = await preview(tx, actor, selection, {assignments:bind?[virtual]:[closed,virtual],
    snapshots:affected.map(row => ({...row, coverage_json:rebound(row,virtual)}))});
  const relevant = plan => plan.lines.filter(line => factIds.has(line.source_record_id) && line.source_entity === 'payroll_source_facts');
  const rowValues = lines => lines.map(line => ({
    sourceKey:line.parameters_snapshot_json.calculation.sourceKey, workDate:line.parameters_snapshot_json.workDate,
    amountMinor:line.amount_minor, baseMinor:line.base_minor,
  })).sort((a,b) => a.sourceKey.localeCompare(b.sourceKey));
  const before = rowValues(relevant(baseline)), after = rowValues(relevant(calculated));
  const observed = evidence.services.map(({sourceKey,workDate,amountMinor}) => ({sourceKey,workDate,amountMinor})).sort((a,b) => a.sourceKey.localeCompare(b.sourceKey));
  const sourceBase = ({sourceKey, workDate, baseMinor}) => ({sourceKey,workDate,baseMinor});
  const sourceAmount = ({sourceKey, workDate, amountMinor}) => ({sourceKey,workDate,amountMinor});
  const sameBasis = bind
    ? before.length === 0 && after.every(row => row.baseMinor === sourceBaseByKey.get(row.sourceKey))
    : before.length === factIds.size && digest(before.map(sourceBase)) === digest(after.map(sourceBase));
  fail(sameBasis && after.length === factIds.size && digest(after.map(sourceAmount)) === digest(observed),
  'PAYROLL_ASSIGNMENT_REVISION_CONTROL_MISMATCH', 'Пересчёт не совпал с теми же услугами, базами и подтверждением YCLIENTS');

  const otherRows = plan => plan.lines.filter(line => !factIds.has(line.source_record_id) || line.source_entity !== 'payroll_source_facts')
    .map(line => digest({entity:line.source_entity,id:line.source_record_id,base:line.base_minor,amount:line.amount_minor,
      calculation:line.parameters_snapshot_json?.calculation})).sort();
  fail(digest(otherRows(baseline)) === digest(otherRows(calculated)),
    'PAYROLL_ASSIGNMENT_REVISION_OTHER_LINES', 'Пересчёт меняет начисления за пределами подтверждённых услуг');
  const confirmation = digest({networkId:tx.networkId, actorId:actor.id, recordId, expectedRevision, schemeId, expectedSchemeRevision,
    ...(bind ? {action,previousAssignmentId,expectedPreviousRevision} : {}),
    oldHash, targetHash:payrollPreviewSettingsHash({...newGraph,assignments:[]}), validFrom, snapshots:[...snapshots].sort((a,b)=>a.id.localeCompare(b.id)),
    evidenceFileId, evidenceFileSha256, sourceFileId, before, after});
  const sum = lines => lines.reduce((total,row) => total + BigInt(row.amountMinor),0n);
  const result = {action,stage,branchId,employeeId,previousValidTo:bind?historical.valid_to:closed.valid_to,validFrom,
    snapshotCount:affected.length, lineCount:after.length, previousAmountMinor:sum(before).toString(), amountMinor:sum(after).toString(),
    deltaMinor:(sum(after)-sum(before)).toString(), previewHash:confirmation, payoutReady:false};
  if (stage === 'preview') return result;
  fail(previewHash === confirmation, 'PAYROLL_ASSIGNMENT_REVISION_PREVIEW_CHANGED', 'Исходные данные или сверка изменились после предпросмотра');
  let next;
  if (bind) {
    const {source_tenant,source_employee_id,source_assignment_key,individual_parameters_json} = successor;
    next = await tx.update('employee_motivation',current.recordID,
      {source_tenant,source_employee_id,source_assignment_key,individual_parameters_json},{expectedRevision,audit:true});
  } else {
    await tx.update('employee_motivation',current.recordID,
      {valid_to:closed.valid_to,individual_parameters_json:closed.individual_parameters_json},{expectedRevision,audit:true});
    next = await tx.create('employee_motivation',successor,{audit:true});
  }
  await tx.create('external_ids', {source_system:'yclients', source_tenant:next.source_tenant, entity_kind:'employee_motivation',
    external_id:sourceKey, target_module:'employee_motivation', target_record_id:next.recordID}, {audit:true});
  for (const snapshot of affected) await tx.update('payroll_source_snapshots', snapshot.recordID,
    {coverage_json:rebound(snapshot,next)}, {expectedRevision:snapshot.revision,audit:true});
  return {...result, previousAssignmentId:historical.recordID, newAssignmentId:next.recordID};
}
