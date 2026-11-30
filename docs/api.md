# Epilaniya: контракт API для будущей админки

Контракт соответствует обработчикам нового проекта. React в этой поставке не подключён. Источник машинных схем — [`modules/domain/contracts.mjs`](../modules/domain/contracts.mjs), экспорт `WORKFLOW_INPUT_SCHEMAS`: 33 самостоятельные JSON Schema draft 2020-12, по одной для `request` каждого workflow. Файл не загружает окружение, БД или Node API и пригоден для импорта в инструменты клиента.

Схемы описывают канонические входные данные. Сейчас их общий валидатор не подключён к command engine: фактические проверки выполняют обработчики и транзакционное хранилище. Существование записей, роли, филиалы, версии правил, деньги, свободное время, состояние продукта и подтверждения проверяются сервером после проверки формы JSON.

## Адреса и авторизация

Локальная изолированная установка: Corteza — `http://127.0.0.1:18082`, доменный API — `http://127.0.0.1:18083`. При переносе окружения адрес API задаётся конфигурацией клиента. Секреты `.runtime` не попадают в браузер или документацию.

Клиент получает OAuth Bearer token через настроенный вход Corteza и передаёт `Authorization: Bearer <token>` на `/v1/*`. Доменный сервер проверяет token через Corteza `/auth/oauth2/userinfo`, затем читает действующие роли, активность сотрудника и назначения филиалов. `actorId` из тела браузерного запроса не задаёт исполнителя. `/internal/workflows/*` предназначен для защищённого мостика Corteza; браузер его не вызывает.

| Запрос | Фактический ответ |
|---|---|
| `GET /health` | `{ok, service, nativeVersion, handlers, integrations}`; проверяет доступность БД. |
| `GET /v1/me` | `{userId, networks}` — ID пользователя и сети его активных назначений. |
| `GET /v1/schema?networkId=…` | `{modules, workflows, actor}`. Модуль: `handle`, `label`, `writeMode`, `fields`. Workflow содержит `code`, `title`, `inputSchema` из общего каталога. Actor содержит текущие роли, ID сотрудника и разрешённые филиалы. |
| `GET /v1/records/:module?networkId=…` | `{records, total, offset, limit}` после применения прав. |
| `GET /v1/records/:module/:recordID?networkId=…` | Одна доступная запись; недоступная запись возвращает 404. |
| `POST /v1/records/:module?networkId=…` | Создание разрешённой CRUD/config записи из `{values}`; 201 и запись. |
| `PATCH /v1/records/:module/:recordID?networkId=…` | Изменение из `{expectedRevision, values}`; 200 и новая версия записи. |
| `POST /v1/actions/WF-01` … `WF-33` | Выполнение штатного workflow из `{operationKey, request}`. |

Полный каталог `WORKFLOW_INPUT_SCHEMAS` доступен как исходный модуль и через `workflows[].inputSchema` в `/v1/schema`. Для формирования меню недостаточно наличия кода: сервер отдельно проверяет роль и область действия команды.

Для браузера с другого origin используется `FRONTEND_ORIGINS` в окружении доменного сервера: список точных origin через запятую. По умолчанию он пуст; `*` не используется. Разрешённому origin сервер возвращает CORS для `GET, POST, PATCH, OPTIONS` и заголовков `Authorization, Content-Type, Idempotency-Key`; его preflight получает 204. Неуказанный origin получает `ORIGIN_NOT_CONFIGURED` на OPTIONS. Это подготовка транспорта; React здесь не запускается.

## Чтение и типы

Идентификаторы `networkId`, `recordID`, ссылки на записи, пользователей и файлы — **строки из цифр**. Не преобразовывать их через `Number`. `revision` — число. Суммы — строки целых копеек, например `"125050"`; отрицательный результат отчёта также остаётся строкой. Ввод обычной суммы ограничен диапазоном `0…999999999999999`; операции поступления/расхода требуют положительную сумму. WF-19 имеет свой явно указанный в схеме предел адаптера.

Доли `discountBps` и `personalDiscountBps` — строки целых базисных пунктов: `"1500"` = 15%, `"10000"` = 100%. Количества, часы и смены — десятичные строки с точностью до четырёх знаков: `"1"`, `"0.5000"`, `"7.5"`. Даты периодов — `YYYY-MM-DD`; обе границы периода включены. Время — ISO 8601 с часовым поясом, предпочтительно UTC `Z`. Филиал хранит свой часовой пояс для расписания.

Записи имеют форму `{recordID, module, revision, createdAt, updatedAt, ownedBy, …поляМодуля}`. Поля записей соответствуют blueprint и используют `snake_case`; поля команд обычно используют `camelCase`. JSON поля уже декодированы в объекты/массивы. Булевы поля — `true`/`false`. Native числовые поля записи, включая счётчики, могут возвращаться строками. Внутренняя `_branchIds` не является полем CRUD и не должна отправляться обратно.

Фильтр `filter.<field>=<value>` означает точное равенство, несколько фильтров соединяются через AND. Пример:

```text
GET /v1/records/visits?networkId=…&filter.client_id=…&filter.branch_id=…&limit=100&offset=0
GET /v1/records/receivables?networkId=…&filter.client_id=…&limit=100&offset=0
GET /v1/records/sale_items?networkId=…&filter.sale_id=…
```

`limit`: по умолчанию 100, максимум 500. `offset`: от 0. Текущая выборка упорядочена по ID; сервер не реализует текстовый поиск, пользовательскую сортировку, OR, фильтрацию по диапазону или API экспорта. Верхняя граница исходной выборки — 100000 записей; `total` относится к видимой части этой выборки. Будущий журнал не должен обещать диапазонный поиск, которого этот endpoint пока не предоставляет.

В `values` отправляются только изменяемые поля. Серверные суммы, источники первого касания, статусы проведения, ID операций, принадлежность сети и другие `read_only` поля нельзя записывать обычным PATCH. Модули `command`, `derived`, `technical` не принимают raw CRUD. Сотрудники и назначения доступа изменяются WF-29. Опубликованные версии правил неизменяемы; публикация — WF-24. Настройки подключения из публичного чтения исключают `secret_ref` и `settings_json`.

Новый черновик версионного правила создаётся через `POST /v1/records/:module?networkId=…` с `values.policy_key` и изменяемыми настройками. Сервер под блокировкой семейства и сети назначает `version` как максимальную версию этого `policy_key` плюс один и устанавливает `publication_state:"draft"`; это поле можно опустить. Передавать `version` вручную запрещено. Параллельное создание двух черновиков получает разные последовательные версии. Для создания заявки используется WF-02, для сопоставления источника — WF-16: эти команды заполняют обязательные серверные поля `stage_id` и `normalized_key` соответственно.

```js
// current получен из GET; networkId является параметром маршрута.
const patchBody = {
  expectedRevision: current.revision,
  values: { note: 'Перезвонить в согласованное время' },
};
```

## Вызов, результат и повтор

```js
const operationKey = crypto.randomUUID(); // сохранить вместе с намерением
const request = { networkId, clientId, cashAccountId, categoryId, amountMinor: '10000' };
const response = await fetch(`${apiBase}/v1/actions/WF-09`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ operationKey, request }),
});
const outcome = await response.json();
```

`operationKey` — строка длиной 8–200 символов, уникальная для одного намерения. Альтернатива поля тела — заголовок `Idempotency-Key`; при наличии обоих используется поле тела. Для повторной передачи после обрыва связи сохраняются **тот же ключ и то же тело**. Изменение тела под старым ключом даёт `IDEMPOTENCY_CONFLICT`. Новое решение пользователя, например другое время после конфликта, получает новый ключ. `CONCURRENT_UPDATE` допускает повтор прежней операции; такой конфликт не замораживает неудачный ответ навсегда. Права проверяются заново и при выдаче сохранённого результата.

API передаёт запрос в штатный Corteza workflow как typed inputs:

```js
{
  request: { '@type': 'String', '@value': JSON.stringify(request) },
  operationKey: { '@type': 'String', '@value': operationKey },
}
```

Браузер отправляет обычный объект, а не этот внутренний формат. Workflow определяет invoker и вызывает транзакционную команду. Успех возвращается как `{ok:true, operationId, result, workflow, sessionId}`. `result` зависит от действия и перечислен ниже. `sessionId` может отсутствовать, если API восстановил итог по сохранённой квитанции после ошибки внешней оболочки workflow. Доменный `operationId` служит основной ссылкой на операцию и аудит.

Ошибка команды: `{ok:false, operationId?, error:{code,message,details}, workflow?, sessionId?}`. Ошибка до запуска команды может не иметь `operationId`. Использовать HTTP status вместе с `error.code`, а не сравнивать русское сообщение.

| Состояние | Реакция интерфейса |
|---|---|
| 401 `UNAUTHENTICATED` | Повторный вход Corteza. |
| 403 `ROLE_FORBIDDEN`, `BRANCH_FORBIDDEN`, `NETWORK_FORBIDDEN` | Показать отсутствие доступа; обновить текущий контекст. |
| 403 `COMMAND_REQUIRED`, `READ_ONLY_FIELD` | Использовать бизнес-действие или разрешённое поле. |
| 404 `NOT_FOUND` | Запись отсутствует или недоступна. |
| 409 `REVISION_CONFLICT` | Перечитать запись и показать изменение; не перезаписывать автоматически. |
| 409 `SLOT_CONFLICT`, `NETWORK_DEBT`, `HOLD_EXPIRED` | Показать конкретное ограничение и доступное действие. |
| 409 `CONCURRENT_UPDATE` | Повторить неизменённый запрос с тем же ключом после короткой задержки. |
| 422 ошибка ввода/правил | Сохранить введённые данные, привязать `details.field` к полю, если оно указано. |
| 503 `INTEGRATION_NOT_CONFIGURED` | Показать «Интеграция не настроена»; успешной отправки нет. |
| Сетевой timeout/обрыв | Результат неизвестен клиенту; повторить тот же ключ, не создавать второе намерение. |

## Поля всех 33 действий

В таблицах `networkId` обязателен для **каждой** строки и опущен ради краткости. `?` обозначает необязательное поле. `reason?` доступен всем действиям для аудита; там, где требуется причина, она указана без `?`. Объекты и точные варианты `oneOf` раскрыты в машинных схемах.

### Клиенты, заявки и журнал

| Код | Request | Result |
|---|---|---|
| WF-01 | Хотя бы `clientId`, `fullName` или непустой `contacts`. Дополнительно `birthDate?`, `note?`, `personalDiscountBps?`, `responsibleEmployeeId?`, `contacts?:[{kind,value,primary?}]`, `sourceId?`, `occurredAt?`, `sourceSystem?`, `rawSource?`, `evidence?`, `expectedRevision?`. | `{client}`. Контакты нормализуются и проверяются на дубли. Персональная скидка требует роли управляющего. |
| WF-02 | `sourceId` и `clientId` либо поля создания клиента из WF-01. `branchId?`, `origin?`, `responsibleEmployeeId?`, `serviceId?`, `preferredAt?`, `nextContactAt?`, `externalEventId?`, `note?`. | `{lead}` со связанным касанием источника. При существующем `clientId` поля создания клиента не обновляют его. |
| WF-03 | `leadId`, `stateId`; `actionCode?`, `declineReasonId?`, `reason?`, `expectedRevision?`. | `{lead}`. Допустимость перехода и причина отказа зависят от настройки состояний. |
| WF-04 | Обычный визит: `clientId`, `branchId`, `employeeId`, `startsAt`, `items:[{serviceId,quantity?,discountBps?,resourceId?,clientProductUnitId?}]`; `resourceId?`, `policyId?`, `sourceId?`, `leadId?`, `seriesId?`, `origin?`, `purpose?`, `discountBps?`, `sumDurations?`, `durationMinutes?`, `note?`. Поле `mode` отсутствует. | `{visit,items}`. Рабочий интервал, отпуск и перерыв описаны отдельным вариантом ниже. |
| WF-05 | `visitId`, `mode`. Для `move`: `startsAt`, `branchId?`, `employeeId?`, `resourceId?`, `itemResources?:{[visitItemId]:resourceId}`, `policyId?`. Для `cancel`: `stateId`, `reason`, `actionCode?`. В обоих вариантах `expectedRevision?`. | `{visit}`. Проверяются срок изменения, назначение сотрудника, аппараты и конфликт времени. |
| WF-06 | `visitId`, `stateId`; `actionCode?`, `expectedRevision?`, `reason?`. | `{visit,deliveries}`. Завершение создаёт факты оказания и расход продукта атомарно; повторное завершение не удваивает их. |
| WF-07 | Поля обычного визита WF-04, но `startsAtList:[ISO,…]` вместо `startsAt`, без `mode` и `seriesId`. От 1 до 52 дат. | `{series,visits}`; каждый элемент `visits` содержит `{visit,items}`. Конфликт откатывает всю серию. |

WF-04 рабочий интервал: `{mode:"work_interval",branchId,employeeId|resourceId,kind,startsAt,endsAt,intervalId?,expectedRevision?,note?}`. Указывается ровно одна цель: сотрудник либо аппарат. `kind`: `work`, `break`, `absence`, `maintenance`. Для обновления используется `intervalId`. Ответ `{interval}`. Изменение длительности обычного визита через `durationMinutes` требует управляющую роль и `reason`.

`origin`: `admin`, `widget`, `integration`, `import`. `purpose`: `new_sale`, `repayment`, `existing_product`. Отсутствующее значение обычного визита получает defaults обработчика: `admin` и `new_sale`; права, цены, длительность и правила допуска берутся с сервера.

### Продажи, оплата и продукты

| Код | Request | Result |
|---|---|---|
| WF-08 | `clientId`, `branchId`, `sellerId`, `sourceId`, `items`; `salesPolicyId?`, `accountingPolicyId?`, `visitId?`, `leadId?`, `number?`, `soldAt?`, `note?`, `installments?:[{dueAt,amountMinor}]`, `payment?`. | `{sale,items,receivables,products,payment,existingCreditAllocations}`. Старый разрешённый аванс зачитывается без нового прихода денег. |
| WF-09 | `clientId`, `cashAccountId`, `categoryId`, `amountMinor`; `saleId?`, `visitId?`, `policyId?`, `occurredAt?`, `allocations?:[{receivableId,amountMinor}]`, `connectionId?`, `providerPaymentId?`, `paymentIntentId?`. | `{movement,allocations,unallocatedMinor}`. `providerPaymentId` требует `connectionId`; это ссылки на подтверждённый внешний факт, не способ признать браузерный возврат оплатой. |
| WF-10 | `productId`, `mode`, `reason`. `mode:"restore"` дополнительно требует `movementId` исходного списания; `mode:"expire"` требует фактически истёкший срок. | Restore: `{product,reversal}`; expire: `{product}`. |
| WF-11 | `saleId`, `items:[{saleItemId,quantity?}]`, `reason`; `branchId?`, `cashAccountId?`, `categoryId?`. | `{refund,movement?}`. Если есть денежный возврат, касса и статья обязательны по результату расчёта. Отмена неоплаченного обязательства не требует движения денег. |
| WF-12 | `clientId`. | `{metrics}`; сетевые и филиальные показатели пересчитываются по фактам. |

Позиция WF-08: `{kind,quantity?,discountBps?,unitPriceMinor?,visitItemId?,productCode?}` и ссылка по виду: `serviceId` для `service`, `retailItemId` для `retail`, `productTemplateId` для `package`/`certificate`. Абонемент и сертификат задаются отдельной позицией с количеством 1. `unitPriceMinor` требует управляющую роль и `reason`. Состав, количество и скидки проверяются сервером; итоговую сумму позиции клиент не передаёт.

`payment` в WF-08 использует поля WF-09 без `clientId` и `saleId`: они подставляются из новой продажи. График рассрочки обязан сходиться с суммой продажи. Даты проведённых денег/продаж не могут лежать в будущем или закрытом периоде. WF-11 сейчас выполняет внутренний возврат напрямую; отдельного `mode:"preview"` у этого обработчика нет.

### Правила, задания и интеграции

| Код | Request | Result |
|---|---|---|
| WF-13 | `clientId?`. Без него — активные клиенты сети в пределах текущего batch. | `{clientsChecked,categoriesAdded,categoriesRevoked,tasksCreated}`. |
| WF-14 | `entityKind`, `recordId`, `actionCode`, `dueAt`; `dedupeKey?`, `ruleId?`, `payload?`. | `{action,duplicate?}`. Разрешённые actionCode: `send_message`, `start_call`, `refresh_metrics`, `refresh_hints`, `create_task`. |
| WF-15 | `actionId?`, `limit?` от 1 до 100, по умолчанию 20. | `{processed:[{id,state}]}` для готовых заданий. |
| WF-16 | Поиск: `{mode:"resolve",sourceSystem,rawKey}`. Запись сопоставления: `{sourceSystem,rawKey,channelId,reason,clientId?}` **без mode**. | Поиск: `{channelId}`; запись: `{alias}`. `clientId` в записи означает исправление первого источника этого клиента с аудитом. |
| WF-17 | Проверка: `{action:"check",connectionId}`. Обработка: `{eventId}` ранее проверенного inbox. | Проверка: `{configured,missing,…}`; обработка: бизнес-результат события либо `{processed:false,eventId,state:"retry"\|"failed",errorCode,nextAttemptAt,requiresAttention}` с сохранённой попыткой. Raw webhook в этом request запрещён. |
| WF-18 | `mode` (`message` или `call`), `branchId`, `connectionId`, `clientId`, `contactId`. Сообщение: `threadId`, текст `text` либо `templateId` с `variables?`, либо непустые `attachmentIds`; `employeeId?` для звонка. | Сообщение: `{state:"queued",message,eventId}`; звонок: `{state:"queued",eventId,callId:null}`. |
| WF-19 | `branchId`, `connectionId`, `clientId`, `purpose`, `amountMinor`, `currency`; `saleId?`, `visitId?`, `reservationId?`, `policyId?`, `description?`, `returnUrl?`. | `{state:"queued",intent,eventId,confirmationUrl:null}`. Настоящий URL появляется из квитанции провайдера. |
| WF-20 | `eventId` проверенного `call.updated`. | Звонок и результат связывания; скрытый/неоднозначный номер остаётся на проверке. |
| WF-21 | Отправка: `{callId,connectionId,scriptVersion?}`. Результат: `{eventId}` проверенного `analysis.completed`. | Отправка: `{state:"queued",eventId,callId,analysisId:null}`; результат: запись разбора. |

`payload` задания WF-14 соответствует request целевого WF-18/WF-12/WF-13; `networkId` берётся из задания, `clientId` может быть получен из исходной записи. Для сообщения/звонка необходимо явно передать правильный `mode` и параметры подключения, контакта, филиала и диалога. Для `create_task` используется `{title}`.

Для WF-18 текст и шаблон одновременно не передаются. Вложения должны уже принадлежать клиенту. Исходящий диалог должен существовать и иметь фактический внешний ID. Для звонка без `employeeId` используется сотрудник текущего actor; если такого назначения нет, поле требуется явно.

В WF-19 `new_sale` требует `saleId` или `visitId`, `existing_product` — проведённую продажу `saleId`, `repayment` — существующий долг, не меньший суммы. `reservationId` требует соответствующий `visitId` и действующую временную бронь. Валюта должна совпадать с валютой сети. Возврат браузера по `returnUrl` не подтверждает оплату.

Все внешние подключения в поставке выключены. Вызов WF-18/WF-19/отправки WF-21 завершится `INTEGRATION_NOT_CONFIGURED`, пока не подключена проверенная реализация провайдера. `queued`, приём провайдером, доставка и оплата — разные факты. Полный контракт: [`integrations.md`](integrations.md). Вход поставщика `POST /api/integrations/webhooks/:connectionId` принимает до 512 КиБ исходного тела и аутентифицируется адаптером; браузер не имитирует эти события.

### Зарплата, версии, импорт и отчёты

| Код | Request | Result |
|---|---|---|
| WF-22 | `mode:"create_period"` + `periodFrom`, `periodTo`; `mode:"record_attendance"` + `employeeId`, `branchId`, `workDate`, `hours`, `shifts`, `source`, `approve?`, `expectedRevision?`; `mode:"calculate"` + `periodId` **либо** `periodFrom`, `periodTo`, а также `branchIds?`, `employeeIds?`, `accountingRunId?`; `mode:"adjust_prior"` + `periodId`, `priorLineId`, `sourceEntity`, `sourceRecordId`, `reason`, `confirm:true`. | Соответственно `{period}`, `{attendance}` либо `{period,run,lines,total_minor}` для расчёта/корректировки. |
| WF-23 | `periodId`, `runId`; `confirmScope?`. | `{period,run,total_minor}`; закрывается именно текущий воспроизводимый расчёт. Неполный состав требует `confirmScope:true`. |
| WF-24 | `module`, `recordId`; `effectiveFrom?`, `effectiveTo?`. | `{policy,release}`. Только версии `booking_policies`, `sales_policies`, `accounting_policies`, `attribution_policies`, `motivation_schemes`, `automation_rules`. |
| WF-25 | Preview: `mode:"preview"`, `family`, `oldPolicyId`, `newPolicyId` и параметры соответствующего расчёта. Activate: `mode:"activate"`, `previewRunId`, `expectedWatermark`. | Preview: `{run,difference,breakdown,old_policy,new_policy}`. Activate: `{previewRunId,…результатРасчёта}`. |
| WF-26 | `mode:"scan"`; либо `mode:"preview"`, `caseId`, `canonicalClientId`; либо `mode:"merge"`, те же ID, `previewHash`, `confirm:true`, `reason`, `fieldResolution?`. | Scan `{candidates}`; preview `{caseId,canonicalClientId,affected,paidBeforeMinor,previewHash}`; merge `{case,affected}`. |
| WF-27 | `mode` (`preview` или `apply`), `sourceSystem`, `sourceFileIds`, `checksums`, `mappingVersion`, `records`; `sourceTenant?`. Apply дополнительно `previewHash`, `confirm:true`, `backupReference`. | `{run,previewHash,issues,inserted,skipped,supportedModules}`. |
| WF-28 | `periodFrom`, `periodTo`, `branchIds?`. | `{run,report,tasks}`; `report` содержит `ok`, `issues`, `cash_balances`, `checked_at`. Суммы автоматически не исправляются. |
| WF-29 | `employeeId` для изменения либо `employee` для создания; `userId?`, `employee?`, `branches?`, `roles?`, `expectedRevision?`. | `{employee,requiresFreshLogin,scopeSynchronization}`; возможен `followup:{state:"pending",code:"ACCESS_SCOPE_SYNC_PENDING"}` во внешнем ответе. |
| WF-30 | `mode` (`expense` или `transfer`), `cashAccountId`, `categoryId`, `amountMinor`. Transfer требует `destinationAccountId`. Expense: `channelId?`, `incurredAt?`, `periodFrom?`, `periodTo?`, `allocation?`, `note?`. Оба: `occurredAt?`. | `{movement,expense?}`. Для статьи с обязательным источником нужен `channelId`. |
| WF-31 | `periodFrom`, `periodTo`, `policyId`, `mode` (`preview` или `activate`), `branchIds?`. | `{run,entries,totals}`. |
| WF-32 | `periodFrom`, `periodTo`, `policyIds`, `basis` (`sales`, `cash`, `revenue`, `debt`), `mode` (`preview` или `activate`), `branchIds?`; для revenue — `accountingRunId`. | `{run,entries,totals}` по каждой модели отдельно. |
| WF-33 | `periodFrom`, `periodTo`, `metricIds`, `attributionRunId`, `policyId`, `branchIds?`. | `{run,reports}`. Значение метрики может быть `null` с `reason`; отсутствующие затраты не превращаются в ноль. |

Для WF-22 часы от 0 до 24, смены от 0 до 1 за день; `source` — объект с основанием фактического табеля. Схема не делает утверждение автоматически: `approve` задаётся явно. Назначения и версия мотивации берутся из сохранённой конфигурации. Для расчёта в WF-25 `family:"accounting"` нужны даты; `attribution` — даты, `basis` и `accountingRunId` при revenue; `payroll` — `periodId` или даты, с необязательными `employeeIds`, `branchIds`, `accountingRunId`. После предпросмотра нужен неизменённый срез и опубликованная новая версия.

WF-22 `adjust_prior` создаёт отдельную корректировку закрытого начисления в открытом/рассчитанном более позднем периоде. Права: owner/financier. `priorLineId` — исходная строка активного run закрытого периода; `sourceEntity` зависит от зафиксированного основания: `refund_items` для `package_sales`, проведённый refund из `money_movements` для `paid_sales`, активное отрицательное сторно из `accounting_entries` для `recognized_revenue`. Поддержаны процентные компоненты с исходными floor/cap; другие компоненты отклоняются до записи. Новая строка хранит `adjusts_line_id`, основание — в `parameters_snapshot_json.adjustment`. Пересчёт открытого периода сохраняет корректировку, WF-23 повторно проверяет её.

```js
const adjustmentRequest = {
  networkId: f.networkId, mode: 'adjust_prior', periodId: r.openPayrollPeriodId,
  priorLineId: r.closedPayrollLineId, sourceEntity: 'money_movements',
  sourceRecordId: r.refundMovementId, reason: 'Возврат оплаты по закрытому начислению', confirm: true,
};
```

`fieldResolution` WF-26 использует поля `full_name`, `birth_date`, `note`, `personal_discount_bps`, `responsible_employee_id`. WF-27 допускает `sourceSystem`: `yclients`, `amocrm`, `platrum`, `test`. Строка импорта: `{module,externalId,data}`; модули: `clients`, `channels`, `source_aliases`, `services`, `retail_items`. Внутри `data` используются native поля `snake_case`, без `network_id`. Preview может содержать неполные поля, чтобы вернуть список проблем. Apply требует корректные обязательные поля модуля, совпадающий previewHash и ссылку на резервную копию; импорт других сущностей этим действием не реализован.

`employee` WF-29 использует `full_name`, `position_id`, `status`, `sales_specialization?`, `phone?`, `email?`, `hired_on?`, `left_on?`. При создании первые три поля обязательны. Ссылка на аккаунт задаётся верхним `userId`. `branches:[{branchId,validFrom?,validTo?,canReceiveVisits?}]` заменяет действующие назначения; пустой массив снимает их. `roles` — точные handles из registry, например `epilaniya-master`; это не название должности и не произвольная строка из интерфейса.

Правила расчётов, поддержанные формулы, атрибуция, фиксированные снимки и ограничения закрытых периодов раскрыты в [`reporting.md`](reporting.md). `branchIds` ограничивает отчёт; без него обычный сотрудник получает только свои назначенные филиалы.

## Примеры request для всех кодов

Следующая функция только строит JSON-совместимые объекты, ничего не отправляет. `f` загружается из `.runtime/test-fixture.json` изолированного проекта; файл содержит ссылки TEST окружения. В браузер он не поставляется. `r` содержит ID, полученные из прежних ответов команд или разрешённых GET: клиент, заявка, визит, продажа и её позиция, продукт и списание, задание, подключения/диалог/контакт, проверенное событие, звонок, зарплатный период/run, новая draft политика, файл импорта, пользователь, метрика и активный расчёт атрибуции. Значения `d` — проверенные даты тестового сценария; свободный слот должен соответствовать рабочим интервалам и опубликованным правилам.

```js
// Только локальный тестовый скрипт:
// const f = JSON.parse(await fs.readFile('.runtime/test-fixture.json', 'utf8'));
function exampleRequests(f, r, d) {
  const n = { networkId: f.networkId };
  const period = { periodFrom: d.periodFrom, periodTo: d.periodTo };
  return {
    'WF-01': { ...n, fullName: 'TEST — контракт API' },
    'WF-02': { ...n, clientId: r.clientId, branchId: f.branchA, sourceId: f.channelId },
    'WF-03': { ...n, leadId: r.leadId, stateId: r.leadTargetStateId },
    'WF-04': { ...n, clientId: r.clientId, branchId: f.branchA, employeeId: f.employeeId,
      startsAt: d.startsAt, resourceId: f.resourceId, items: [{ serviceId: f.serviceId }] },
    'WF-05': { ...n, visitId: r.visitId, mode: 'cancel', stateId: f.states.cancelled,
      reason: 'TEST — отмена записи' },
    'WF-06': { ...n, visitId: r.visitId, stateId: f.states.completed },
    'WF-07': { ...n, clientId: r.clientId, branchId: f.branchA, employeeId: f.employeeId,
      resourceId: f.resourceId, startsAtList: d.seriesStartsAt, items: [{ serviceId: f.serviceId }] },
    'WF-08': { ...n, clientId: r.clientId, branchId: f.branchA, sellerId: f.employeeId,
      sourceId: f.channelId, items: [{ kind: 'service', serviceId: f.serviceId, quantity: '1' }] },
    'WF-09': { ...n, clientId: r.clientId, cashAccountId: f.accountA,
      categoryId: f.incomeCategoryId, amountMinor: '10000' },
    'WF-10': { ...n, productId: r.productId, mode: 'restore', movementId: r.consumeMovementId,
      reason: 'TEST — восстановление конкретного списания' },
    'WF-11': { ...n, saleId: r.saleId, items: [{ saleItemId: r.saleItemId, quantity: '1' }],
      cashAccountId: f.accountA, categoryId: f.incomeCategoryId, reason: 'TEST — возврат' },
    'WF-12': { ...n, clientId: r.clientId },
    'WF-13': { ...n, clientId: r.clientId },
    'WF-14': { ...n, entityKind: 'clients', recordId: r.clientId,
      actionCode: 'refresh_metrics', dueAt: d.futureAt },
    'WF-15': { ...n, actionId: r.scheduledActionId, limit: 1 },
    'WF-16': { ...n, sourceSystem: 'test', rawKey: 'fixture-channel',
      channelId: f.channelId, reason: 'TEST — сопоставление' },
    'WF-17': { ...n, action: 'check', connectionId: r.connectionId },
    'WF-18': { ...n, mode: 'message', branchId: f.branchA, connectionId: r.connectionId,
      clientId: r.clientId, contactId: r.contactId, threadId: r.threadId, text: 'TEST — сообщение' },
    'WF-19': { ...n, branchId: f.branchA, connectionId: r.paymentConnectionId,
      clientId: r.clientId, saleId: r.saleId, purpose: 'existing_product', amountMinor: '10000', currency: 'RUB' },
    'WF-20': { ...n, eventId: r.verifiedCallEventId },
    'WF-21': { ...n, callId: r.callId, connectionId: r.analysisConnectionId, scriptVersion: 'test-v1' },
    'WF-22': { ...n, mode: 'calculate', ...period, employeeIds: [f.employeeId] },
    'WF-23': { ...n, periodId: r.payrollPeriodId, runId: r.payrollRunId, confirmScope: true },
    'WF-24': { ...n, module: 'accounting_policies', recordId: r.draftAccountingPolicyId,
      effectiveFrom: d.effectiveFrom },
    'WF-25': { ...n, mode: 'preview', family: 'accounting', ...period,
      oldPolicyId: f.accountingPolicyId, newPolicyId: r.draftAccountingPolicyId },
    'WF-26': { ...n, mode: 'scan' },
    'WF-27': { ...n, mode: 'preview', sourceSystem: 'test', sourceFileIds: [r.importFileId],
      checksums: { fixture: r.importSha256 }, mappingVersion: 'test-v1',
      records: [{ module: 'clients', externalId: 'fixture-client', data: { full_name: 'TEST — импорт', active: true } }] },
    'WF-28': { ...n, ...period, branchIds: [f.branchA] },
    'WF-29': { ...n, employeeId: f.employeeId, userId: r.testUserId,
      branches: [{ branchId: f.branchA, validFrom: d.periodFrom, canReceiveVisits: true }], roles: ['epilaniya-master'] },
    'WF-30': { ...n, mode: 'expense', cashAccountId: f.accountA,
      categoryId: f.expenseCategoryId, channelId: f.channelId, amountMinor: '1000', note: 'TEST — расход' },
    'WF-31': { ...n, ...period, policyId: f.accountingPolicyId, mode: 'preview' },
    'WF-32': { ...n, ...period, policyIds: f.attributionPolicyIds, basis: 'sales', mode: 'preview' },
    'WF-33': { ...n, ...period, metricIds: [r.metricId], attributionRunId: r.attributionRunId,
      policyId: f.attributionPolicyIds[0] },
  };
}
```

Эти примеры проверяют форму запроса. Они не являются последовательностью для автоматического запуска: отмена и завершение одного визита несовместимы, публикация и закрытие периода меняют состояние, а выключенные интеграции должны отказать. Каждому реальному запуску нужны подходящие отдельные TEST записи и разрешённая роль.

Получение одного запроса из примеров и проверка по схеме не создают бизнес-фактов:

```js
import { WORKFLOW_INPUT_SCHEMAS } from '../modules/domain/contracts.mjs';
const schema = WORKFLOW_INPUT_SCHEMAS['WF-09'];
const body = { operationKey: crypto.randomUUID(), request: exampleRequests(f, r, d)['WF-09'] };
// Валидатор draft 2020-12 получает schema и body.request; HTTP вызывает приложение отдельно.
```

## Соответствие 11 разделам демо

Карточка клиента относится к разделу «Клиенты» и не считается отдельным пунктом навигации. Источники и их ограничения зафиксированы в [`frontend-reference.md`](frontend-reference.md).

| Раздел | Доступные данные/действия нового backend | Что должен учитывать будущий интерфейс |
|---|---|---|
| Обзор сети | `client_metrics`, `client_branch_metrics`, `visits`, `sales_tasks`, `calculation_runs`; WF-12/13/28/31–33. | Показатели имеют разные основания; готового endpoint сводного dashboard пока нет. |
| Журнал | `work_intervals`, `visits`, `visit_items`, `reservations`, `services`, `service_offers`, `employees`, `resources`; WF-04–07. | Диапазонная загрузка календаря потребует отдельного API чтения; конфликт слота обрабатывается сервером. |
| Продажи | `leads`, `lifecycle_states`, `lifecycle_transitions`, `sales_tasks`, `sales`, `sale_items`; WF-02/03/08/14/18. | Переходы берутся из конфигурации; суммы и задолженность не вычисляются из локальных коэффициентов. |
| Клиенты и карточка | `clients`, `client_contacts`, `client_category_links`, метрики, покупки, продукты, посещения, сообщения; WF-01/08–13/18/19/26. | Вкладки читаются отдельными запросами. Для файлов используются действительные ID; отдельного upload endpoint доменного API нет. |
| Долги | `receivables`, `installment_plans`, `payment_allocations`, `client_branch_metrics`; WF-09/12/14. | Непогашенный остаток и просрочка отдельны; зачёт аванса не создаёт новый приход. |
| Сотрудники | `employees`, назначения филиалов/услуг/мотивации, `attendance_records`, зарплатные записи; WF-22/23/29. | Должность, специализация и права — разные поля; график не заменяет фактический табель. |
| Финансы | `cash_accounts`, `money_movements`, `expenses`, `receivables`, `accounting_entries`; WF-08–11/28/30/31. | Разделять ДДС и признанную выручку. Общего действия произвольной отмены проведённого движения и модуля плановых платежей здесь нет. |
| Подсказки | `automation_rules`, `sales_tasks`, `scheduled_actions`; WF-13–15. | Настройка не доказывает выполнение; показывать сохранённые результат и состояние задания. |
| Онлайн-запись | `booking_links`, конфигурация услуг и источников; WF-04/19 с авторизованной ролью. | Публичный анонимный виджет и готовая внешняя ссылка этим API не реализованы; URL из старого демо не используется. |
| Каналы | `channels`, `source_aliases`, `touchpoints`, `attribution_entries`, `analytics_metrics`; WF-16/32/33. | Первый источник и источник продажи — отдельные модели; неизвестное значение остаётся явным. |
| Настройки | Сеть, филиалы, справочники, политики, формы и подключения; разрешённый CRUD, WF-17/24/25/27/29. | Публикация, импорт и изменение доступа выполняются командами; секреты не выводятся в общие формы. |

Сам факт наличия схем не подтверждает отрисовку, удобство или приёмку этих экранов. Следующий слой — подключение клиентского транспорта и проверка сценариев через будущую админку на тех же native данных.

## Финансы и зарплатный интерфейс, 11 ноября 2026

`GET /v1/finance/accounting?networkId=...&branchId=...&runId=...` доступен владельцу с действующим чтением `calculation_runs` и `accounting_entries`. `branchId` и `runId` необязательны. Endpoint выполняется в READ ONLY REPEATABLE READ и возвращает `networkId`, `branchId`, `asOf`, `runs`, `selectedRunId`, `report`. Каждый элемент `runs` содержит `recordID`, `period_from`, `period_to`, `accountingPolicyId` и `branchIds`. Без выбора расчёта `report:null`. Выбранный отчёт содержит точные строки `revenue_minor`, `expenses_minor`, `result_minor`, число `entry_count` и подтверждение `complete:true`. Предварительные и заменённые расчёты исключены. Неполнота видимых проводок, неоднозначность или неподтверждённое основание дают ошибку, не частичный денежный итог.

WF-22 `record_attendance` дополнительно принимает необязательный `createOnly:boolean`. При `true` существующий день того же сотрудника/филиала отклоняется с `ATTENDANCE_ALREADY_EXISTS` до записи. Новый интерфейс использует этот режим для создания и фиксирует `expectedRevision` при изменении выбранной записи.

WF-30 `payroll_payout` дополнительно принимает необязательный `accrualBranchId`. При его наличии касса и все начисления сотрудника в выбранном run должны относиться к этому филиалу. Несоответствие возвращает `PAYROLL_PAYOUT_BRANCH_ALLOCATION_REQUIRED` до записи. Наличие подтверждённых исходных выплат/корректировок или нескольких филиалов начисления не даёт новой UI-форме права считать остаток доступным для выплаты: сервер overview отдельно возвращает `payoutReady` в строке и coverage.

Сценарии, совместимость со старым backend и сопоставление с официальной справкой YCLIENTS описаны в [изменении рабочего пространства](execution/2026-11-11-finance-payroll-workspace.md).
