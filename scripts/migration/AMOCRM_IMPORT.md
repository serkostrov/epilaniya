# amoCRM CSV → клиенты и заявки: review/apply runbook

Этот порядок относится только к файлу SHA-256
`8214cf736277d4a857f380d76cac39e0ed447d0e1496b79a2b6f1ca16f5165f5`
(7 345 уникальных amo lead ID). Постоянный **проектный namespace**
`epilaniya:amocrm:main` не является ID amo-провайдера; перед другой выгрузкой
нужно подтвердить, что она из того же аккаунта. Не переносить `sourceTenant`
с другого аккаунта. Сами CSV и приватный план содержат персональные данные.

## Итог применения 26.09.2026

На рабочем контуре `crm.epilaniya.ru`, сеть `515236727552475137`, после
проверенного backup через WF‑01 подтверждены 814 новых клиентов, затем через
WF‑27 пять пакетов из 1 019 заявок. `final-lead-readback.json` содержит
1 019 заявок и 1 833 amo-scoped external IDs (814 клиентских, 1 019
заявочных); локальный `reconcile_amocrm_import_ledger.py` сверил 1 019/1 019
строк с исходным CSV. В `.runtime/migration-files/index.json` исходный файл
отмечен `partially-imported`, а 6 326 остальных ID сохранены в приватном
`pending/amocrm-leads-2026-09-26.remaining.jsonl`. Не запускать тот же plan
с новыми ключами для оставшихся строк; сначала разрешить их связи.

Приёмочный read-only cursor API вернул ровно 1 019 уникальных заявок с
`client_id`, список `/leads` — 1 019, правая карточка показывает этап/клиента.
Отдельный информационный бюджет сделки в 1 019 импортированных заявок пока
не материализован: исходное поле `Бюджет ₽` остаётся в CSV. Это не платёж
и не выручка; добавлять его нужно отдельным проверяемым дополнением, без
повторного импорта исходных клиентов и заявок.

## Текущее доказательство и граница

- Аудит: `.runtime/amo-leads-audit-20260926/approved-namespace/{summary.json,lead-review.jsonl}`.
- Read-only слепок после настройки 9 точных этапов и канала
  `amocrm_import`: `.runtime/amo-leads-audit-20260926/crm-snapshot-after-wf24-with-names.json`.
- Приватный утверждённый plan:
  `.runtime/amo-leads-audit-20260926/preapply-plan/plan.json`,
  SHA-256 `0291d269048ba37c5b2dff99823a5ec6cf59eaf35b259fa07c1d063bbbb20a7b`.
  Отдельное identity approval (все 814 YC-ID, mode 0600):
  `.runtime/amo-leads-audit-20260926/preapply-plan/approval.json`,
  SHA-256 `ff5f84d7de484985e50eeb4be328289e5876584b120b60c7acf05705910b0f46`.
  Когорта: 814 новых клиентов / 1 019 заявок. Остальные строки остаются
  pending/review. План не содержит исполнимых WF-27 записей: у шаблонов нет
  `client_id`, пока WF-01 не вернул и не подтвердил целевую карточку.
- Source `ID клиента, Yclients` в этой выгрузке закрепляется как
  `external_ids(source_system=amocrm, source_tenant=epilaniya:amocrm:main,
  entity_kind=clients, external_id=yc-client-id-from-amo:<ID>)` **атомарно с
  WF-01**. Это не подтверждённая связь UI YCLIENTS ↔ старый XLS/CRM.
- Финансы, визиты, брони, касания и WF-03-переходы не создаются.

## 1. Повторить офлайн-аудит и план

Из корня checkout; файлы в `.runtime` сохранять с mode 0600, каталоги 0700.
Новые выгрузки не заменяют исходный CSV.

```sh
umask 077
AMO_SRC=media/inbound/openclaw-staged-646091f4-b033-474d-a90a-45816720c7b4/input-amocrm_export_leads_2026-09-26---0ecffec3-65af-49e1-be61-2ff670918b7e.csv
AMO_AUDIT=.runtime/amo-leads-audit-20260926/approved-namespace
AMO_SNAPSHOT=.runtime/amo-leads-audit-20260926/crm-snapshot-after-wf24-with-names.json
AMO_PLAN_CANDIDATE=.runtime/amo-leads-audit-20260926/new-client-plan
AMO_NETWORK=515236727552475137
sha256sum "$AMO_SRC" .runtime/amo-leads-audit-20260926/preapply-plan/plan.json
python3 scripts/migration/audit_amocrm_leads.py --leads "$AMO_SRC" --yclients-ui-dir .runtime/handoff-20260925/yclients-clients-ui --yclients-clients-stage .runtime/legacy-xls-stage-20260925/clients-2359a37a7e07b252db7cf3161b9e3b8c43d0381dbd7c930be444ec4052dc863b.jsonl --imported-clients-manifest-dir .runtime/legacy-client-visits-20260925/clients --imported-contacts-plan .runtime/legacy-client-visits-20260925/contacts.jsonl --source-tenant epilaniya:amocrm:main --crm-snapshot "$AMO_SNAPSHOT" --network-id "$AMO_NETWORK" --output-dir "$AMO_AUDIT" >/dev/null
python3 scripts/migration/prepare_amocrm_new_clients.py --leads "$AMO_SRC" --lead-review "$AMO_AUDIT/lead-review.jsonl" --audit-summary "$AMO_AUDIT/summary.json" --crm-snapshot "$AMO_SNAPSHOT" --network-id "$AMO_NETWORK" --output-dir "$AMO_PLAN_CANDIDATE"
python3 -m unittest discover -s tests/migration -p 'test_*amocrm*.py'
node --test tests/domain/amocrm-client-import.test.mjs tests/domain/amocrm-import-inspection.test.mjs tests/domain/import-inspection.test.mjs tests/domain/command-schema.test.mjs
```

Перед любой записью взять **новый** read-only слепок CRM и снова выполнить
аудит/план на нём. Запуск слепка на CRM-хосте через SSH (оператор задаёт
`AMO_SSH_HOST` и `AMO_SSH_KEY`; в репозиторий их не записывать):

```sh
AMO_SNAPSHOT=.runtime/amo-leads-audit-20260926/crm-snapshot-preapply.json
ssh -i "$AMO_SSH_KEY" -o BatchMode=yes "$AMO_SSH_HOST" "python3 - --network-id 515236727552475137" < scripts/migration/snapshot_amo_reconciliation.py > "$AMO_SNAPSHOT"
chmod 600 "$AMO_SNAPSHOT"
python3 -m json.tool "$AMO_SNAPSHOT" >/dev/null
```

Новый слепок меняет SHA аудита/плана: старое одобрение на прежний план более
не применимо. Не перезаписывать уже утверждённый `preapply-plan/plan.json`
при повторном аудите: сравнить candidate отдельно. Нужен review фактического
`plan.json` и отдельный приватный
`approval.json`, который фиксирует SHA плана, SHA CSV, network, tenant, reviewer,
UTC-время и явный список утверждённых YC-ID. Формат:
`epilaniya.amocrm-new-client-approval.v1`, флаг
`confirmNewClientIdentityReview=true`; поля проверяет
`materialize_amocrm_lead_packets.py`. Не генерировать одобрение автоматически
из количества строк.

## 2. Жёсткие условия перед WF-01/WF-27

До первого применения — backup (проверенные `database.dump` и
`runtime-private.tar.gz`). Родительский релизный оператор выполняет targeted
native/schema merge, **не** общий `scripts/config/apply.py`: он меняет и
другие живые настройки. `scripts/config/generate.py` читает registry, но **не
добавляет** в него новые fields/uniqueKeys. Проверить на рабочем хосте:

1. `config/design/04-configuration-blueprint.json`: `leads` = 27 полей,
   включая 12 read-only provenance полей, unique key
   `network_id+source_system+source_tenant+source_record_id`.
2. `config/generated/registry.json`: те же 27 полей **с фактическими native
   fieldID** и `uniqueKeys=[["network_id","source_system","source_tenant","source_record_id"]]`.
   Старое состояние 15 полей / `[]` — блокер. Native `compose_module_field`
   также должен иметь все 27 полей. Нельзя считать локальный blueprint live
   схемой до readback.
3. На общем `compose_record` должен быть уникальный partial index,
   ограниченный `rel_namespace`, `rel_module=<lead moduleID>`,
   `deleted_at IS NULL` и непустым source tuple. Ключ индекса:
   `(values #>> '{network_id,0}', values #>> '{source_system,0}',
   values #>> '{source_tenant,0}', values #>> '{source_record_id,0}')`.
   Индекс должен быть проверен из `pg_indexes`, не только создан командой.
4. Развёрнутый domain-код WF-01 import-mode и WF-27 lead-mode совпадает с
   review; native `WF-01`/`WF-27` доступны миграционному superuser, обычный
   интерактивный WF-01 не показывает технические import-поля.
5. В рабочей сети ровно 9 активных lead states с точными названиями amo;
   технический канал `code=amocrm_import` активен, YC-филиалы активны.
   Текущий слепок — свидетельство, а не гарантия на момент apply.
6. Проверить актуальные contacts/names, `external_ids` и receipts перед каждой
   пачкой. Появление кандидата, изменённого ФИО/телефона/этапа → review, без
   переноса на другую карточку. Результат пробного WF-27 preview должен иметь
   `issues=[]` и ожидаемый `counts.leads`.

## 3. Resume-safe host runner: два отдельных live approval

`run_amocrm_live_import.py` запускается **на CRM-хосте**, где доступны
`/srv/epilaniya`, local Corteza/domain API, PostgreSQL и приватный admin token.
По умолчанию это dry-run: только read-only live snapshot, schema/index и
collision checks. `--apply` — единственный переключатель записи. Он требует
новый private live approval, не создаёт его и не заменяет review.

Рецензент создаёт `clients-live-approval.json` с mode 0600 **после** проверки
точных файлов и backup; минимальная точная схема:

```json
{
  "format": "epilaniya.amocrm-live-command-approval.v1",
  "phase": "clients",
  "planSha256": "0291d269048ba37c5b2dff99823a5ec6cf59eaf35b259fa07c1d063bbbb20a7b",
  "identityApprovalSha256": "ff5f84d7de484985e50eeb4be328289e5876584b120b60c7acf05705910b0f46",
  "sourceFileSha256": "8214cf736277d4a857f380d76cac39e0ed447d0e1496b79a2b6f1ca16f5165f5",
  "networkId": "515236727552475137",
  "sourceTenant": "epilaniya:amocrm:main",
  "approvedClientCount": 814,
  "approvedLeadCount": 1019,
  "authorizeCommandWrites": true,
  "reviewedBy": "<reviewer>",
  "approvedAtUtc": "<UTC ISO-8601 after identity approval>",
  "backupReference": "/srv/epilaniya/.runtime/backups/20260926T014151Z",
  "domainFileSha256": {
    "modules/domain/crm/clients.mjs": "<reviewed live SHA-256>",
    "modules/domain/contracts.mjs": "<reviewed live SHA-256>",
    "modules/domain/operations/command-schema.mjs": "<reviewed live SHA-256>",
    "modules/domain/operations/operations.mjs": "<reviewed live SHA-256>"
  }
}
```

Runner сравнивает эти hashes с файлами на host, проверяет 27 native fields,
registry/blueprint unique key и DB unique index, фиксирует actor из `/v1/me`.
Доменный сервис должен быть перезапущен на reviewed release: совпадение файлов
само по себе не доказывает, какой код уже загружен процессом. Использовать
проверенный release/readback оператора. Перед запуском файлы CSV, plan,
identity approval и live approval перенести в один приватный каталог на host;
не выкладывать их публично.

```sh
cd /srv/epilaniya
umask 077
AMO_LIVE=/srv/epilaniya/.runtime/amocrm-live-20260926
AMO_SRC="$AMO_LIVE/source.csv"
AMO_PLAN="$AMO_LIVE/plan.json"
AMO_IDENTITY="$AMO_LIVE/approval.json"
AMO_CLIENT_APPROVAL="$AMO_LIVE/clients-live-approval.json"
AMO_STATE="$AMO_LIVE/state"
sha256sum "$AMO_SRC" "$AMO_PLAN" "$AMO_IDENTITY"
python3 scripts/migration/run_amocrm_live_import.py --phase clients --source-csv "$AMO_SRC" --plan "$AMO_PLAN" --identity-approval "$AMO_IDENTITY" --live-approval "$AMO_CLIENT_APPROVAL" --state-dir "$AMO_STATE"
```

Последняя команда должна вернуть `newClientCandidates=814`,
`alreadyLinkedExactClients=0`, `leadTemplates=1019` в первом запуске.
Если появилось расхождение — остановиться и повторно review, не менять
approval или план в существующем state. Только после сверки выполнить
**ту же команду** с `--apply`. При таймауте перезапускать её без изменения
token/actor, файлов, approval или state dir. Перед POST runner durable fsync
сохраняет точные WF-01 key/body/hash; после ответа читает DB receipt.
`COMMAND_OUTCOME_UNKNOWN_REPLAY_SAME_ENVELOPE` означает только повтор
исходной команды. Ошибка/коллизия с сохранённым receipt — review, не новый key.
После всех 814 receipt runner снимает fresh readback и проверяет каждую
mapping/карточку/единственного владельца телефона через materializer; затем
сохраняет `$AMO_STATE/client-readback.json` (0600).

```sh
python3 scripts/migration/run_amocrm_live_import.py --phase clients --source-csv "$AMO_SRC" --plan "$AMO_PLAN" --identity-approval "$AMO_IDENTITY" --live-approval "$AMO_CLIENT_APPROVAL" --state-dir "$AMO_STATE" --apply
python3 scripts/migration/materialize_amocrm_lead_packets.py --plan "$AMO_PLAN" --approval "$AMO_IDENTITY" --crm-readback-snapshot "$AMO_STATE/client-readback.json" --source-csv "$AMO_SRC" --output-dir "$AMO_LIVE/lead-packets"
python3 scripts/migration/verify_amocrm_packet_sources.py --source-csv "$AMO_SRC" --packet-manifest "$AMO_LIVE/lead-packets/manifest.json"
sha256sum "$AMO_LIVE/lead-packets/manifest.json"
```

До WF-27 рецензент отдельно проверяет materialized exact packet files и
создаёт **второй** `leads-live-approval.json` (0600): те же общие поля,
`phase="leads"` и добавленный `packetManifestSha256=<полный SHA manifest>`.
Первый approval не может утверждать ещё неизвестные CRM `client_id`.

```sh
AMO_LEAD_APPROVAL="$AMO_LIVE/leads-live-approval.json"
AMO_PACKETS="$AMO_LIVE/lead-packets/manifest.json"
python3 scripts/migration/run_amocrm_live_import.py --phase leads --source-csv "$AMO_SRC" --plan "$AMO_PLAN" --identity-approval "$AMO_IDENTITY" --live-approval "$AMO_LEAD_APPROVAL" --packet-manifest "$AMO_PACKETS" --state-dir "$AMO_STATE"
python3 scripts/migration/run_amocrm_live_import.py --phase leads --source-csv "$AMO_SRC" --plan "$AMO_PLAN" --identity-approval "$AMO_IDENTITY" --live-approval "$AMO_LEAD_APPROVAL" --packet-manifest "$AMO_PACKETS" --state-dir "$AMO_STATE" --apply
```

Lead dry-run заново материализует пакет во временный приватный каталог на
**текущем** CRM snapshot и сравнивает SHA каждого packet с reviewed manifest;
никаких WF-27 вызовов/attachment uploads в dry-run нет. Apply по каждой
пачке журналирует exact preview key/body, проверяет `issues=[]`, затем
журналирует exact apply key/body/previewHash/backup, читает DB receipt и
построчно сверяет native leads+external_ids с CSV. State и row-ledger приватны;
для каждого packet/readback создаются отдельные неизменяемые файлы под
`$AMO_STATE/readbacks/` и `$AMO_STATE/row-ledgers/`; exact paths и SHA
сохраняются в `$AMO_STATE/ledger.json`.
после частичного apply индекс показывает `partially-imported`, не `imported`.
На CRM-хосте runner **не** обновляет локальный `.runtime/migration-files/index.json`
по умолчанию: исходный index может ссылаться на абсолютный путь исходного CSV
в другом checkout. Параметр `--migration-index` добавлять только если запись
index по SHA содержит ровно тот же resolved `source` path, что `--source-csv`.
Иначе перенести последний readback snapshot (путь в `ledger.json`) и exact
packet manifest в исходный checkout,
выполнить `reconcile_amocrm_import_ledger.py` там с исходным CSV и index;
при успешной проверке он выставит `partially-imported`.
При пользовательской правке этапа повторная сверка или WF-27 даст collision:
скрипт остановится и не перезапишет этап. Если upload завершился без ответа до
сохранения attachment ID, повтор может создать лишнее вложение, но не
бизнес-карточку; после сохранения preview тело и IDs не меняются.

## 4. Ручная проверка контракта WF-01/WF-27 (не второй путь apply)

### Точные поля и семантика

Одобренный private plan содержит для каждого YC-ID **точные**
`wf01OperationKey` и `wf01Request`. Ключ включает SHA исходного CSV:
повтор того же файла сохраняет key/body/actor, новый экспорт получает новый
receipt, а атомарный amo-scoped `external_ids` предотвращает вторую карточку
при неизменном контакте. Отправлять одну пару как
`POST /v1/actions/WF-01` с телом
`{"operationKey":"<plan key>","request":<plan request>}` через bearer
миграционного superuser. Не добавлять `sourceId`: WF-01 иначе создаст текущее
acquisition-касание. Сохранить полное тело, actor, key и результат приватно
**до следующего запроса**; при неизвестном исходе повторять только исходные
actor/key/body. Новый key при таймауте запрещён. Ошибки
`AMO_CLIENT_CONTACT_COLLISION`, `AMO_CLIENT_NAME_COLLISION` и
`AMO_CLIENT_MAPPING_CONFLICT` требуют review, не автоматического merge.

После WF-01 снять свежий слепок `snapshot_amo_reconciliation.py`. Он содержит
read-only `clientCommandReceipts`, `clientExternalIds`, имена/телефоны
карточек. Материализатор проверит requestHash receipt, успешный clientId,
атомарную amo-scoped mapping и единственного владельца телефона:

```sh
python3 scripts/migration/materialize_amocrm_lead_packets.py --plan "$AMO_PLAN" --approval "$AMO_IDENTITY" --crm-readback-snapshot "$AMO_STATE/client-readback.json" --source-csv "$AMO_SRC" --output-dir "$AMO_LIVE/lead-packets"
python3 scripts/migration/verify_amocrm_packet_sources.py --source-csv "$AMO_SRC" --packet-manifest "$AMO_LIVE/lead-packets/manifest.json"
```

Последняя команда пересчитывает **каждый** `source_row_sha256` и CSV
`source_csv_record_ordinal` против исходного CSV до загрузки вложений.
Сервер WF-27 сейчас проверяет формат этих двух полей, SHA реально приложенного
CSV и exact JSON packet, но **не пересчитывает строки CSV**: без этого
preflight нельзя заявлять row-level provenance.

Затем на CRM-хосте для каждого JSON-пакета из manifest:

1. Повторно проверить его bytes/SHA/count и исходный CSV SHA; загрузить CSV
   **и точный JSON packet** как native attachments в модуль `import_runs`
   через `scripts.migration.yclients.live_catalog.upload`. Из его ответа сохранить
   оба `attachmentID` и checksum в приватный state. CSV можно переиспользовать
   между пачками; packet attachment у каждой пачки свой.
2. Сохранить до сетевого вызова полный preview request/key:
   `networkId, mode=preview, sourceSystem=amocrm,
   sourceTenant=epilaniya:amocrm:main, sourceFileIds=[csvID,packetID],
   checksums={csvID:csvSHA,packetID:packetSHA},
   mappingVersion=<manifest.mappingVersion>, records=<exact packet array>`.
   Вызывать только native action `/v1/actions/WF-27`; прямой CRUD запрещён.
3. Проверить `issues=[]`, `counts.leads=len(packet)` и сохранить
   `previewHash` **до apply**. Если changed/unknown, снова read-only
   reconcile, не менять тело и не продолжать слепо.
4. Сохранить полное apply request/key до вызова: то же тело, только
   `mode=apply`, `confirm=true`, `previewHash=<ровно ответ preview>`,
   `backupReference=<проверенный backup>`. Повтор при таймауте — только
   исходный key/body/actor. Проверить `inserted+skipped=len(packet)`.
5. После каждой пачки read-only readback `leads` и `external_ids`, затем
   ledger ниже. Изменённый пользователем этап при повторе даст
   `EXTERNAL_ID_COLLISION`: WF-27 не перезаписывает его; оставить review.

Используемый upload/command helper и пример сохранения состояния:
`scripts/migration/yclients/live_catalog.py:upload,workflow` и
`scripts/migration/yclients/import_legacy_visit_archive.py`. Он не является готовым
amo live-runner; не запускать его с amo-пакетами.

## 5. Построчный readback и статус исходного CSV

Read-only слепок источника после пачки (сохранить локально 0600):

```sh
AMO_LEDGER_SNAPSHOT=.runtime/amo-leads-audit-20260926/ledger-readback.json
ssh -i "$AMO_SSH_KEY" -o BatchMode=yes "$AMO_SSH_HOST" "python3 - --network-id 515236727552475137" < scripts/migration/snapshot_amocrm_import_ledger.py > "$AMO_LEDGER_SNAPSHOT"
chmod 600 "$AMO_LEDGER_SNAPSHOT"
python3 scripts/migration/reconcile_amocrm_import_ledger.py --source-csv "$AMO_SRC" --packet-manifest "$AMO_PACKETS" --ledger-snapshot "$AMO_LEDGER_SNAPSHOT" --output-dir "$AMO_LIVE/ledger-manual-check" --migration-index .runtime/migration-files/index.json
```

Ledger требует точной внешней mapping каждой заявки, совпадения всех native
полей с packet и SHA/ordinal с исходным CSV; приватный `verified-rows.jsonl`
содержит построчное доказательство. При 1 019/7 345 подтверждённых заявок
`index.json` получает **`status=partially-imported`**, `verifiedImportedRows=1019`,
`totalSourceRows=7345`, ссылку на manifest. Остальные 6 326 строк —
pending/review, не импортированные. CSV нельзя переводить в `imported/`
по успешному preview, WF-01 или одному chunk. При нуле подтверждённых строк
index остаётся `pending`. Слепок не атомарен; при расхождении сделать новый
readback и остановить применение до разбора.
