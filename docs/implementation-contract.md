# Implementation contract

Approved scope: complete Corteza configuration for the 85-module blueprint and 33 workflows, adjacent transactional domain module, disabled integration placeholders, internal tests, native Corteza operator UI. On 2026-09-11 the user additionally authorized a separate React/Next.js frontend with shadcn/ui, Storybook, local Linux deployment and API/browser verification. Existing frontend references remain read-only; old business backend must not be inspected or copied.

## React phase

`frontend` owns presentation, reusable components, a cookie-based OAuth session and
an authenticated same-origin transport to the public domain API. Keep user tokens
out of client JavaScript. Business mutations must still execute native workflows;
permitted ordinary configuration edits retain revision checks. UI filters and
pagination are server-backed and scoped to the current live network/branch access.
Ports: frontend 127.0.0.1:18084, Storybook 127.0.0.1:18085. TEST data and disabled
providers only. The user authorized reversible UX/architecture choices and isolated
provisioning; new irreversible business rules still require clarification.

Historical YCLIENTS booking reports use `legacy_visits`, not active `visits`.
Source client XLS rows receive file/row provenance keys via WF-27; phone and
full name are matching evidence, not a stable identity or merge key. When a
source row has exactly one CRM client mapping in the same network, reads may
show `client_candidate_id`; `filter.client_candidate_id` on `legacy_visits`
returns that client's reviewable source history. Both directions enforce live
client/archive read permissions and branch scope. A shared phone never merges
different source people or creates duplicate active contacts. Archive markers
do not reserve calendar time or imply an end time, payment, employee assignment,
or a confirmed native YCLIENTS record ID.

For a source-only record, the normal card may correct its status through WF-34,
with the current revision and a reason. This changes only the source correction;
it does not create a native visit, a slot, a delivery or a payment. Preserve all
other source and correction values. Materialization remains an explicit WF-37
operation with its own preview and safeguards.

`GET /v1/legacy-visits/:id/history` projects WF-34 audit events for an accessible
source row, enforcing the current network, source module and branch permissions.
It returns neither raw audit snapshots nor client IDs. If a referenced client is
not readable, its change details and reason are hidden; free-text reasons also
require audit-module read access, as do personal or free-text field changes.
Missing original override values are described
as source data rather than reconstructed. Cursor scope includes the actor,
permissions, source revision and branch scope. Materialized rows use native
visit history instead.

The domain API and WF-34 receipt replay project source JSON to the fields needed
by the card. The original snapshot remains unchanged for internal source and
materialization checks. Native Corteza field ACL is a separate access boundary;
the domain projection alone does not establish that a native user cannot read
raw source fields. Validate native RBAC with the intended restricted identity
before asserting that protection for direct Corteza access.

## Shared files and ownership
- Root: modules/domain, package.json, tests/domain, docs overall, API/command logic.
- runtime agent: scripts/runtime and .runtime provisioning only.
- configuration agent: config/generated, config/seed, scripts/config, docs/configuration.md. Do not change approved config/design source silently.
- integration agent: modules/integrations, tests/integrations, docs/integrations.md, docs/frontend-reference.md.

## Processes
- PostgreSQL 127.0.0.1:18962, own database and state in .runtime.
- Corteza native server/UI 127.0.0.1:18082, pristine platform/corteza tag 2024.9.10 SHA 3835dfc4ac8bd89381753f09042ad147a4502576.
- Node domain/integration API 127.0.0.1:18083. Runtime secrets generated into .runtime files, never committed or printed. No external provider calls while connections disabled.

## Code deployment and configuration preservation

Routine code deployment must preserve live database records, policy versions, payroll schemes, native permissions, workflow definitions, runtime registry, credentials and session keys. It must not invoke configuration provisioning, seed, scope synchronization or action-schema writes. Frontend artifacts exclude these resources.

Domain startup performs read-only schema readiness. Schema changes are a separate explicit release step; EPILANIYA_MIGRATE_ON_START=true is an opt-in bootstrap for a prepared isolated installation. Full config apply requires --bootstrap and refuses an existing native configuration, including soft-deleted metadata. Use narrow version-aware migrations for an existing installation. See docs/ci-cd.md and docs/deploy-bootstrap.md.

## Data
Use blueprint config/design/04-configuration-blueprint.json. Native Compose owns configuration/ordinary CRUD modules; dedicated epilaniya_<handle> tables are proposed for command/derived/technical modules and must remain natively readable through DAL. Match native record system columns and JSON values codec so the same authoritative rows are seen in native UI and by commands. Root generic store will resolve per-module table from generated registry; do not build a second projection/database as financial truth. Native Compose JSON field values are arrays; confirm exact compatible storage in a live probe. Money is integer minor units, record IDs strings, quantities fixed decimals, timestamps UTC.

Config registry JSON config/generated/registry.json must contain namespaceID, modules[handle]: {moduleID, table, writeMode, fields:[blueprint fields with native fieldID if available]}, workflows[code]:{workflowID,handle,stepID}, roles[handle]:roleID. Native table column mapping must be documented there if not standard.

The staff calendar renders regular visit records through the same components
and permissions for manual and verified imported entries. The client visit
history and visit filters request `projection=visit_records` to count and
return only regular visits within the actor's read scope. Older incomplete
regular visits can still use their verified source link to display a missing
staff name. Authorized record reads retain the separate source evidence.
During the transition, the staff calendar keeps the previously visible
unpaired active source starts for today and future dates in that branch's
time zone. It uses the existing authorized source view and point marker.
The marker does not create a regular visit or a reservation. A linked regular
visit takes its place. The client visit history and past calendar continue to
show regular visits.

Command service uses PostgreSQL transactions, advisory locks per client/reservation resource, database non-overlap constraints, repeat keys and expected revision. Read paths enforce live user/branch/field permissions. Posted facts immutable, reversal facts explicit. Invariants described in blueprint remain mandatory. User-facing business policies stay draft until chosen; internal test fixtures may publish labelled test policies in a separate test namespace/network. No invented customer production settings.

## Workflow bridge (no core patches)
Native workflows use httpRequestSend to POST to http://127.0.0.1:18083/internal/workflows/<WF-code>. Internal request body {actorId: string(invoker), request: <JSON-string or object payload>, operationKey: <string>}. invoker is injected by Corteza session service, not accepted from user request. Header authorization is private runtime-generated DOMAIN_WORKFLOW_SECRET, injected at provision time, never included in checked-in export, hidden from operator read/trace access. Domain independently loads current user/roles from Corteza DB and validates action/scope; never trust request actor_id.
Native workflows must have real trigger/step definitions, errors and usable input contracts; not disabled placeholders. Add prepare/execute/result branches where needed, keep business invariant atomic in one call. Before broad generation prove one workflow with forged invoker input, operator execute-only access, no secret leakage from traces, and actual callback result. If secure native bridge is impossible, report before changing architecture.

Public API authenticates Corteza Bearer token via /auth/oauth2/userinfo or equivalent validated native method, then loads live roles/status from DB. Future action endpoint must dispatch native workflows, rather than quietly bypass configured processes. Direct raw writes to critical modules denied through native role rules, including direct API. Native super-admin remains controlled maintenance identity, not everyday operator.

## Integration contract
No external credentials yet. Providers SipOut, Wazzup, YooKassa and 2B Calls have adapter interfaces and explicit INTEGRATION_NOT_CONFIGURED responses. Placeholder config includes enabled=false, public webhook base/template, provider API base/template, account/channel IDs and secret env references; no valid-looking generated provider credentials or fake successful delivery. Inbox/outbox jobs persisted, bounded attempts/leases, unknown effect requires reconciliation. Mock providers only in tests.

### Manual Wazzup linking

WF-18 links an exact configured Telegram chat to an existing client.
Administrators can select any active branch they can access. Selected leads
also require WF-03, the same client, an accessible active branch and the current
revision. An administrator can open the chat from the explicitly linked lead.
The connection's branch settings still govern automatic routing and message
dispatch.

### Outgoing-call correlation (draft)
A call started through WF-18 snapshots the provider account with the originating
client, optional lead, branch and number. An authenticated `call.updated` may
link a call to that exact client and lead only when its provider call ID has a
unique completed outbox receipt or applied reconciliation and a trusted inbox
verification and the outbox receipt attest the same provider account. An account value in the event
payload alone is not that proof. At dispatch, call operations without an account snapshot or with a changed
connection account fail before calling the adapter. The provider adapter must
attest the effective authenticated account in its receipt; a missing or
mismatched attestation after dispatch is an unknown effect and cannot be retried
without reconciliation. This check does not lock the connection across the
network request: the attestation must come from provider evidence, not from an
echo of the request. The current SipOut adapter supplies no such proof; records with missing proof retain call history for review without a new
client or lead association. Explicit account, client, branch, phone and existing
link conflicts fail closed. No caller or deal is inferred from a telephone
number for a correlated outgoing call. Recording playback follows the separate contract below.

### SipOut call recordings (EP-012)

A completed `call.updated` can schedule one recording per call when the
verified inbox account matches the active SipOut connection and the stored
call belongs to the deal, client and branch. The authenticated SipOut
source must attest the account and map the call journal's `callid` to
`external_call_id`. The worker polls the Cabinet User API using a private
account/key pin. It stores its cursor, lease and inbox events in PostgreSQL.
A payload account claim does not authorize a recording.

For an authenticated CDR without a known outgoing operation, an existing
call link stays in place. A new link requires one active owner of the remote
phone in the network. The worker's WF-17 processing selects that client's most
recently created open deal that existed when the call started. A network-wide
connection has no default branch and no branch restrictions. Its call inherits
the selected deal's branch, if assigned. A connection configured with a default
branch retains its branch filter. The first routing decision is retained. A
hidden or shared number does not create a client or deal. A verified outgoing
receipt still takes precedence when available. Unanswered outbound CDR rows are
recorded without audio. The CDR answer flag alone does not enable inbound
missed-call routing.

WF-17/WF-20 enqueue the job in the call transaction. The worker downloads
from the fixed SipOut endpoint after ten minutes, with up to eight attempts.
A recording GET has no external side effect, so an expired lease can be
retried without reconciliation. The worker rechecks the account and deal
before saving the complete WAV and finishing the job in one transaction.

`epilaniya_call_recordings` is private domain storage, keyed by network and
call. `calls.recording_file` remains a Corteza attachment reference. The
timeline returns only `has_recording`. The audio route rechecks current lead
and call visibility and their exact link before serving WAV bytes, including
range requests. A call with no branch remains visible only to users with network
access to all branches and permission to read the call and deal. The provider URL is not returned. No analysis is scheduled.

### Missed-call lead routing (draft)
This draft path is disabled unless trusted internal context explicitly sets
`sipoutMissedCallLeadVerified` to boolean true. No production runtime sets it,
and neither provider nor user input can set it. Without that capability the
legacy call path is unchanged. With it, a verified normalized SipOut
`call.updated` event with direction `in` and state `missed` may create a client and lead only for a valid phone with no active
contact owner. Known callers are linked without a new lead; ambiguous or hidden
numbers require review. The call identity is connection plus external call ID;
call and contact locks and one transaction prevent duplicate leads on retries.
The target is the single active initial stage in `primary`, with code
`amo_primary_new` («Новая заявка»). Changed or ambiguous configuration fails closed. The
operation does not dispatch lead automation, tasks, audio processing or outbound
calls. A previous answered, completed or failed phase conflicts with a later missed
phase. Once missed, a late ringing phase is ignored; conflicting terminal
phases require review without changing the stored outcome. A provider-specific mapping to `missed` is not established:
no SipOut source may be activated on the basis of this internal contract alone.

## Числовой alias архивного визита по webhook

WF-27 `yclients-webhook-archive-alias-v1` с записью
`yclients_webhook_archive_aliases` связывает числовой `externalId` последнего
неотозванного webhook с уже материализованным и состоявшимся архивным визитом.
В строке передаются `receiptId`, `payloadSha256`, `visitId`, `expectedRevision`,
`legacyVisitId`, `expectedLegacyRevision`; обычный пакет и входные файлы
закреплены SHA-256. Доступны только сетевой суперпользователь с WF-27,
предпросмотр и применение по `previewHash` с проверенной резервной копией.

Проверяются филиал источника, исходный архивный ключ/хеш и связанные успешные
импорты, текущие ревизии и обратная ссылка, единственность контакта и пары
контакт/время создания во всей сети, исходный исполнитель и сопоставление
сотрудника, время начала в часовом поясе филиала, посещение, актуальность и
отсутствие отмены источника, занятые числовые ключи. Применение создаёт только
`import_runs` и `external_ids` с аудитом. Повтор подтверждённого alias не
создаёт второй ключ и не переписывает его происхождение. Цена и состав услуг
не используются для этой операции, а существующий путь обновления визита
продолжает проверять их без послаблений. Alias сам по себе не подтверждает
оплату и не создаёт оказание, расписание или денежное движение. Последующее
обычное обновление принимает происхождение alias, но сверяет локальный визит и
услуги с исходным архивом, не считая alias принятым снимком обновления.

Для alias-only исходный `staff_id` сопоставляется по закреплённому crosswalk с
активным сотрудником текущего визита; ФИО CRM не используется для подбора и
может включать отчество. Текущее начало визита должно совпадать с webhook.
Время и исходное имя исполнителя подтверждаются совместно ровно одной архивной
строкой того же клиента, времени создания, филиала и визита. Если это не
первичная строка визита, отдельно проверяются оба её исходных алиаса и SHA
успешных импортов. Время из одной строки и имя из другой не объединяются;
несколько подходящих строк остаются неоднозначностью.

## Configurable roles in the React admin (2026-09-12)

`/settings/access` owns the presentation for creating roles, editing their access
and assigning existing human users. `GET /v1/access` and
`GET /v1/access/changes/:id` require live WF-29 execute permission. Mutations use
WF-29 modes `access_role_save` and `access_assign_roles`; role/user version hashes
are mandatory for updates. Staff details and branch assignments retain the staff
mode of the same command. The old unversioned `roles` payload is rejected.

Corteza owns role identities, memberships and native workflow execute rules.
Project roles are global within this isolated namespace; assigning a role affects
all of a user's networks. The domain validates the actor's active assignment in
every affected network. Protected service roles, native system roles and machine
accounts are not assignable from the human-user screen. A non-maintenance user
cannot remove their final WF-29 permission through these actions.

The `epilaniya-namespace` and JSON `epilaniya-access` native role labels store
module read/edit access, finer operation permissions and branch/employee scope.
Workflow permissions are not duplicated in the JSON label. `access-defaults.json`
is a provisioning template only. Runtime reads live native role labels, fails
closed on malformed policies and has no role-name fallback. Native field-level
privacy restrictions remain an additional boundary; the frontend cannot grant
raw transaction writes or reveal workflow definitions and integration secrets.

The standard administrator role defaults to all branches in the employee's
accessible network. Apply this default to existing roles through the audited
role update so that native data scopes are refreshed for every member.

A deal may have no branch. Booking requires access to the visit's selected
branch and to the deal, which must belong to the same client and network.
The visit may be in a different branch. Existing branch-specific booking
confirmation only runs when the deal and the visit belong to its branch.

A durable access outbox records accepted intent before native effects. Roles are
inactive while native execute rules and metadata are being updated. The processor
retries interrupted work under a namespace advisory lock, verifies persisted
state, then restores the role and native data scope. Pending/applying is not
reported as successful application. Membership changes revoke old roles before
adding new ones and attach the protected native application guard first. Old JWT
role sets require a fresh login; native execute rule edits are evaluated without
caching permissions.

Staff scope recovery is persisted independently before native revocation. The
processor waits for the originating PostgreSQL transaction to finish before
rebuilding scope from committed employee rows, including after rollback. A small
separate DB pool prevents this recovery enqueue from deadlocking the command pool.

Server-only native adapters hold private OAuth credentials. Corteza's component
`grant` permission is broad; these credentials are privileged and must never be
sent to frontend code. The writer exposes only fixed role/permission operations
for approved namespace role IDs. Native core is unchanged.

## Lead workspace and public booking

Leads and sales have separate workspace routes. The lead board reads configured
stages and transitions; dragging submits WF-03 with the current record revision
and an idempotency key. Card display preferences are personal presentation state.
The shared stage configuration is changed only through WF-24 `lead_pipeline`,
with native execute permission, a configuration version and a network lock. One
active non-terminal initial stage is required. In-use stages cannot be removed;
generic record writes cannot change lead lifecycle configuration.

The existing lead stages with no `pipeline_key` remain in the legacy pipeline;
no lead, source record or audit history is rewritten. A separate `client_base`
pipeline has its own stages, initial stage, transitions and WF-24 snapshot
version. Omitted `pipelineKey` keeps the legacy contract. WF-02 may select
`client_base` explicitly; ordinary manual and automatic transitions cannot
cross pipeline boundaries. The pipeline list filter derives membership from the
current stage before pagination. Source pipeline labels are historical evidence,
not a current membership or permission to move an existing deal.
New amoCRM lead packets carry `leadPipelineVersion=amocrm-pipeline-stage-v2`;
the source pipeline and source stage must match exactly one active target stage
in that pipeline. When a second pipeline exists, an older unversioned packet
may create a lead only after the same unique pair and target-ID checks; an
ambiguous pair requires review. Existing exactly mapped rows remain idempotent.
Preview hashes include the version when present, retaining old hash semantics
for requests without it. The historic pinned existing-client runner is not a
v2 runner and must not be repinned or run merely because this code is present.

The lead activity endpoint merges permitted messages, calls, visits, sales and
stage events chronologically. Each source retains its native/domain read and
branch restrictions. Raw audit payloads and provider credentials are not exposed.
Configured incoming messaging can create a client and lead for an unknown phone;
the current initial stage is used. External providers remain disabled by default.

Staff with WF-04 access can create a single visit with a past start time.
The command applies the usual branch, schedule, service and slot checks.
Historical creation skips booking automation and confirmation.
A single staff booking uses minute precision and has no maximum advance date.
Public booking and series creation follow the published booking window.
A staff WF-04 booking can select an initial attendance state with WF-06
permission. The visit and its slot are written in one transaction. A no-show
does not reserve a slot. Arrival does not record delivery or payment.
An arrived or no-show booking does not send a booking confirmation.

Retail selections in WF-04 and WF-05 edit_retail are unposted visit lines.
They use the branch catalogue price and do not change visit duration, inventory,
or payment. WF-08 links the exact visit line and catalogue item at sale time.
Editing services and consuming procedures preserve the retail lines.

WF-05 change_client uses the visit revision, verifies both the visit and the
replacement client, and rejects visits with financial or delivery facts.
Changing the client detaches a lead belonging to the original client.


The public booking widget is a separate embedded application. Its public API
uses configured booking links, allowed parent/frame origins and short-lived
signed sessions. Public commands enter WF-04 `public_booking`; the existing
transaction engine performs slot locking, idempotency, client/lead creation and
visit creation atomically. Public responses contain a booking receipt only.
The dedicated machine identity must have only this workflow's native execute
permission and cannot use the staff booking modes. Fixture acceptance does not
prove native execution or CRM persistence; provisioning and native acceptance
are tracked separately in `widget-provisioning-plan.md` and `widget-acceptance.md`.

## Lead tasks and inbound automation (2026-09-13)

The approved UX and command/configuration contract is documented in
`config/design/05-lead-automation.md`. Task actions enter WF-13 `task_save`;
lead transitions enter WF-03 with revision checks and registered task effects.
Incoming-message rules use WF-24 `lead_incoming_rules`, an independent digest
snapshot in the existing lifecycle configuration. The authenticated integration
handler invokes those rules only after message deduplication. This does not enable
any provider or replace native workflow permissions with frontend authorization.

## Named transitions and append-only lead history (2026-09-13)

`lifecycle_transitions.name` labels the configured action in both settings and
lead buttons. WF-03 `add_note` appends an audit-backed internal note under the
lead's current network/branch authorization and command idempotency. Notes do
not update the lead's revision. The timeline projects only allowed note fields,
completed tasks and existing activity sources; open tasks have no numeric page
controls. Editor callbacks and stored retries retain the original actor, network,
branch and entity context.

WF-03 `edit_note` accepts the lead ID, original note ID, current note revision
and replacement text. The current revision is the original audit record ID
until the first edit and the latest edit audit record ID after that. The author
must still be able to execute WF-03, read the deal in its current scope and
edit deals. Each change appends an audit event containing the previous
revision and both texts. Timeline and pinned-note reads show the latest text
with the original author and creation time. Pins and lead revision are separate.
Replays recheck the same current authorization and return the original receipt.

## Report source scaling (2026-09-13)

Production reporting does not use Transaction.list's 100000-row source cap.
Sources use numeric keyset pages of at most 500 records. Accounting and
attribution select relevant clients in batches of 50 and retain the full
historical dependency closure required for refunds, original allocation and
rounding. Expenses have independent bounded batches. Cash attribution preserves
both indirectly linked receipts and fully unassigned receipts. Payroll narrows
financial sources per employee and selected period instead of loading every
network source into one snapshot.

Intermediate output lives in indexed PostgreSQL temporary tables with ON COMMIT
DROP. Immutable accounting/attribution output is validated and inserted in
batches of at most 500 through the domain transaction. BigInt/numeric minor-unit
math, original reversal references and active policy versions are preserved.
Analytical aggregation and cross-client cash/attribution reconciliation run in
PostgreSQL; source hashes are consumed incrementally. Report commands use a
repeatable-read transaction and acquire the per-network report mutex before the
MVCC snapshot, retaining source consistency across pages and serializing activation.

The indexed `epilaniya_report_trace` table stores full attribution evidence and
reconciliation issues atomically with the native calculation run. It is domain
storage, not a second frontend backend. Native business modules remain the
source of truth. Reconciliation details are read through authenticated
`GET /v1/report-runs/:id/issues`; native calculation-run network/branch access
is required. Older runs with embedded issue/trace JSON remain readable.
The finance journal lists saved reconciliation runs through the normal scoped
record read. Only `calculation_runs` accepts the exact read filters
`filter.scope_json.purpose` and `filter.scope_json.branchId`; both are bound SQL
parameters applied after the live network/branch ACL. A selected historical
run is rechecked against the current branch before its summary is displayed.

Command responses preview at most 500 output records and expose full counts;
this does not truncate saved calculation output. Analytical totals include all
contributing rows, while inline source samples show at most 100 of each type.
Temporary tables are removed on commit/rollback and require no export files.
Existing open payroll previews with the previous source-watermark format need a
fresh calculation before close; historical closed runs are not rewritten.

These changes remove the fixed source ceiling and full-network raw snapshots,
but do not establish a measured production capacity. A single client's complete
history, one employee's payroll inputs, policy comparison dimensions, and the
employee output set can still consume memory proportional to their own size.
Representative volume and concurrent-operator testing remains separate; no large
synthetic fixture population is required for this change.

## Finance overview access (2026-10-31)

The `finance_overview` operation grants a managed role access to the finance
overview. Unscoped lists are limited to sales, sale items, money movements and
receivables, subject to existing module permissions. Client metrics, source
accounts and payment intents retain their client-scoped read requirement. For
branch-restricted actors the newly opened unscoped lists hide financial rows
with no confirmed branch; previously permitted client-scoped and direct reads
retain their existing branchless behavior. Unscoped sale-item reads additionally
require the current visible parent sale and sales module access.
The operation does not grant module access, additional branches, raw opening
balance fields, audit fields, attribution/reconciliation reports, or overview
workflow actions. Those checks remain independent. A balance summary requires
both cash-account and money-movement read permissions for a non-owner actor.
It exposes each visible account's full current balance, calculated using opening
balances and posted movements. The opening balance can be inferred from it,
and equals the current balance if no movements exist; field hiding therefore
does not guarantee its confidentiality. The same applies to branch totals.
No default role receives this operation: assign it through the normal managed
role mechanism to the intended employee, after verifying their current identity
and branch scope. The domain authorizes every request from the live actor; the
frontend reflects the server-provided operations and scopes cached summaries to
the current actor and permissions. While financial surfaces are open, the shared
schema cache refreshes periodically. A current-session HTTP 401 hides all open
financial summaries immediately and requires a workspace reload; HTTP 403
limits the affected request and triggers a permission refresh. Temporary network
failures retain already visible data.

## Payroll from paid visit facts (2026-11-11)

Payroll is the sum of independently confirmed daily accruals for completed,
paid visits, including historical YCLIENTS visits imported with exact evidence.
The work date is the visit date in the branch timezone. Source daily or period
salary reports are comparison controls only and never supply a native accrual.
A missing delivery, payment allocation, source settlement, employee mapping or
historically effective rule is an explicit coverage issue, not a zero or a
reason to invent a CRM delivery, payment, price or historical rate. Known
independent facts remain visible without a fabricated complete total. Posted
accruals, payouts and closed runs remain accounting records; reading a range
never posts money. Packages, certificates and reversals retain their financial
contracts and original evidence.

A service covered by a previously paid package or certificate accrues under
the performer's scheme effective on the local service day, using the scheme's
proven basis and the confirmed consumption or allocation. The earlier payment
is not a new receipt on the service day. Distinguish product coverage from a
free service and from unknown settlement. The cash-only historical profile does
not infer product consumption or a calculation basis from zero cash.

The native YCLIENTS-mode visit adapter requires a matching service delivery,
visit item and posted sale, full receivable coverage, and exact allocations to
posted client receipts. Visit and branch identities, local work date, effective
rule, allocation totals, receipt scope and cancellation/reversal links are
checked. A completed delivery without its own sale item may use the subsequently
linked visit item only when the posted sale points back to the same visit;
conflicting explicit links are rejected. An ordinary product consumption also
requires the original product sale to be fully settled against the original
sale branch; issuing or consuming an unpaid package is not payment evidence.
A source opening without a proven financial basis remains unresolved. A fully
certificate-covered receivable uses its verified allocation chain.
Mixed cash/certificate settlement requires both exact coverage components;
certificate consumption by an unverified different holder and partial refunds
remain blocked pending exact financial proof. A refund whose original accrual lies outside the selected range remains
an explicit prior-period adjustment issue; it is not inferred or allocated. For a full cash refund, its posted movement,
refund items, original allocation reversals and matching delivery reversal are
checked. Payment evidence is evaluated at read time and the accrual is assigned
to the visit's local day. Incomplete visits are reported separately; read-only
preview retains independent confirmed rows but never advertises a complete
payable total. WF-22 fails on an unresolved item.

WF-37 creates visits and items but does not itself create deliveries or payment
links; WF-38 does not link its imported cash movements to visits or sales. The
existing `payroll_source_facts` proof confirms a source fact and its settings,
but does not establish an exact visit-to-delivery-to-payment settlement chain;
it must not be treated as payment evidence. Supporting unmaterialized history
requires a separately versioned importer proof binding the original tenant and
visit/item keys, performer, branch-local date, immutable service and amount,
paid settlement and its reversals, attachment hashes and the effective rule.
The binding must be unique and verifiable against the imported originals and
must not create a CRM delivery, payment or accounting movement. A proposed
versioned packet must bind, for each row, source tenant, visit and item keys,
branch and employee mappings, branch-local visit date, service identity, exact
quantity and final price, settlement key and exact amount, settlement state and
reversal keys, effective rule version and dates, and SHA-256 proofs of the
original visit and settlement attachments. Such a packet is not yet accepted:
the existing profile stays backward compatible and remains comparison-only. Until that proof
is implemented, missing links are gaps rather than zero. A totals-only snapshot
with an actually empty fact inventory does not block reading confirmed native
facts, but also cannot prove the historical coverage required to save a run.
Primary source fact snapshots retain the overlap guard.

## Payroll for new CRM operations (2026-10-31)


WF-22 also accepts published `yclients_v1` assignments. It verifies the original
rule/scheme graph and exact branch, employee and catalog aliases, then uses the
same minor-unit calculator as source reconciliation. The observed settings apply
only on and after their actual capture/effective date; historical validity is
not inferred. Completed service deliveries credit the performer on the visit's
local work date. Posted retail sale items credit the seller on the local sale
date. A booking, receipt or sale of a package alone is not an additional service
commission. Package procedures use cumulative allocation of their issued
revenue. Certificate allocations record the actual consumption as coverage.

The read-only current preview and WF-22 share the same native fact plan. Source
reports remain comparison evidence. A proven totals-only snapshot does not
replace native visit facts; a snapshot containing primary source facts still
blocks overlapping calculation. Unproven historical completeness is shown as a
gap and prevents saving an incomplete run. WF-22 creates a new reproducible run; command replay
with the original key does not create a second accrual. WF-23 rebuilds the plan
and checks its watermark and all line signatures before closing.

YCLIENTS lines have no native `component_id`: their immutable parameter snapshot
contains `calculationMode`, local `workDate`, full rule/scheme/assignment,
calculation input and primary source references. Legacy native component lines
still require their actual component. A run containing only dated YCLIENTS lines
has `scope.dailyLines:true`; its day/range projection selects actual work dates
and validates the whole run total. Payments and remaining payable balance are
unknown for a partial period and are never divided across days.

An empty proven fact set has an explicit zero marker. Missing source catalog
identity/category, cost/VAT inputs, unapproved attendance, unsupported conditional
rules, ambiguous package discounts and returns from another calculation period
block the affected calculation. Unknown inputs are not zeroed. Same-period
reversals retain the original rounded reward. Fixed hourly/daily parts use
approved actual attendance and do not pay planned work intervals.

WF-27 profile `yclients-payroll-catalog-v1` adds exact service/goods category
aliases in `external_ids`. It requires private original packet bytes, existing
item aliases, branch membership, revision-bound preview and a verified backup.
The known global service catalog additionally requires its exact branch offer
alias; goods require a branch-scoped source alias. It changes no rates,
assignments, customer records, accruals or payments.

The page enables WF-22 only for `calculationReady`, independent of payout
readiness. Closing requires one whole current native run and `closingReady`.
The personal salary endpoint includes visible native periods without granting
generic access to rules or other employees. Local TEST evidence does not
establish production publication or current catalog completeness.

### Service accruals and daily totals

For CRM service percentages, the actual discount reduces the service price.
Certificate coverage contributes to the proof of payment and leaves the price
in the commission base. The calculation stores the price, payment coverage and
commission base separately. The reference calculator can still apply the
captured YCLIENTS rules when reconciling historical reports.

In a partially paid YCLIENTS visit, the API import can include a service with
an exact package debit and a fully paid package purchase. It requires a separate
service with a positive amount due and no linked service payment. That service
is left out of the imported accruals and the period still reports partial coverage.
When the earlier purchase shares a client-account debit with a service, the
import reconciles both allocations to that purchase document and debit. Only the
amount allocated to the package covers its purchase.

Migration `0008_payroll_service_projection` adds internal service accruals and
daily employee and branch totals. The projection uses the CRM preview
calculator and keeps its coverage issues. The overview uses projected amounts
for registered months after authorization and saved-period selection.
Individual filters and ranges with non-additive components use the existing
calculator. An incomplete month exposes verified rows and withholds the
confirmed total. Approved runs and payouts continue to come from the ledger.

On the intended environment, apply the migration and run
`node scripts/deploy/register-payroll-projection.mjs --network-id <id>
--actor-id <admin-id> --month YYYY-MM`. Run
`scripts/deploy/refresh-payroll-projection.mjs` with the scoped network and
actor environment variables. REG.Cloud uses its own payroll service and
timer so a long calculation does not delay other integration queues.
Enable `EPILANIYA_PAYROLL_PROJECTION=1` for the API after the first result.
Register again after restoring the database, changing the tracked native
schema or updating the projection version.

Source writes append one journal entry per transaction and network. The worker
rebuilds a registered month from a repeatable-read snapshot. Changes outside
that snapshot remain pending. A future payment date also triggers a refresh.
During a refresh, the overview displays a status and withholds the old
amounts. The worker rebuilds the registered month after dependency
changes to account for cross-branch payments and products.

## Explicit service completion (2026-11-06)

WF-06 `complete_services` accepts only `networkId`, `visitId`, `mode`, a
mandatory `expectedRevision` and optional `reason`. After active arrival it
completes every service position atomically while preserving visit state and
advancing revision. An ordinary or certificate-funded service requires a
matching posted sale line; a procedure product cannot carry a sale line.
Existing quantity, return, product ownership, source, expiry and debt rules
remain in force. Any existing delivery blocks a new completion; the original
operation key is replayed with current authorization. The command creates no
sale, receivable or payment.

The scoped visit payment context may expose `serviceCompletion` for an actor
with WF-06 and the required read permissions. Its availability is structural;
the command rechecks current product and financial policy. Delivery state uses
matching immutable facts, and source-package coverage requires a verified
source pool and current service/branch binding. A product assignment alone is
not proof of consumption. Incomplete or conflicting histories require review.

The narrow historical prepaid-package source profile accepts one proven service
and one consumption on the branch-local work day, backed by a prior settled
purchase and a matching revaluation. Original files are private and pinned by
checksum; source history is an importer attestation at a cutoff. The service's
ordinary gross equals the consumed value plus the revaluation difference.
Separate source-visit and consumption keys prevent duplicate accruals, while a
single purchase may back distinct consumptions. Source gaps remain explicit;
reading or importing the evidence creates no CRM delivery, receipt, product
movement or accounting entry.

The historical cash import may also bind a complete single-document set of
multiple distinct services to one separately proven cash operation per service.
Every source line, operation and attested active-history row must match exactly;
their totals agree and the attested cancelled set is empty. A document is
imported and read atomically, retains stable per-service keys and cannot create
payments or duplicate CRM facts. The single-service contract remains valid.

## Website gift wheel (2026-11-12)

The separately authorized lead-only gift widget uses native WF-02 `public_gift_wheel`, WF-24 `gift_wheel_settings`, and WF-03 `gift_wheel_status`. Its transaction, identity, repeat limits, consent snapshots, nonfinancial gift states and temporary business rules are specified in [gift-wheel-contract.md](gift-wheel-contract.md). Installation is prepared without changing GameLead or publishing the website; see [gift-wheel-installation.md](gift-wheel-installation.md).
