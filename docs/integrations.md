# Интеграции Epilaniya

Все четыре внешних адаптера поставляются выключенными. Реальные адреса API, аккаунты, каналы, ключи, механизм проверки webhook и контракты поставщиков ещё не заданы. В рабочем коде нет неявного `fetch` к поставщику. Даже после заполнения реквизитов адаптер без реализации возвращает `INTEGRATION_NOT_CONFIGURED`. Протокольные реализации и имитации подключаются явно; имитации находятся только в `tests/integrations`.

Очередь inbox/outbox, транзакционное хранение событий, leases, повторы, сверка неизвестного результата и обработчики WF-17–WF-21 реализованы. Внешняя отправка и доставка не проверены: пользователь пока разрешил заготовки интеграций и внутренние тесты.

## Файлы и экспорт

- `modules/integrations/providers.mjs`: `PROVIDER_DEFINITIONS`, `CONNECTION_TEMPLATES`, `CONNECTION_SETTINGS_SCHEMA`, `normalizeConnection`, `validateConnection`, `createProviderAdapter`, `createAdapterRegistry`.
- `modules/integrations/schemas.mjs`: `PAYLOAD_SCHEMAS`, `ENVELOPE_SCHEMA`, `validateEnvelope`. Это контракт нормализованных событий Epilaniya, не описание формата внешнего API.
- `modules/integrations/workflow-schemas.mjs`: JSON Schemas запросов WF-17–WF-21, `WORKFLOW_INPUT_SCHEMAS`, доступные для будущей админки.
- `modules/integrations/queue.mjs`: `createIntegrationQueue`, не зависящая от конкретной БД.
- `modules/integrations/persistence.mjs`: `integrationTransaction`, `createIntegrationPersistence`, `createPersistedIntegrationQueue`. Работают через root `Database`/`Transaction` с теми же `integration_events`, которые показывает Corteza.
- `modules/integrations/workflows.mjs`: `integrationHandlers` / `handlers`, `processAuthenticatedInbox`, `loadIntegrationConnection`, `applyProviderReceipt`, `renderMessageTemplate`.
- `modules/integrations/http.mjs`: `receiveProviderWebhook`, HTTP вход для провайдера с загрузкой подключения из БД, проверкой исходного тела адаптером и записью inbox.
- `modules/integrations/index.mjs`: общие экспорты без загрузки доменных обработчиков. Обработчики импортируются отдельно из `workflows.mjs`.

## Настройка провайдера и подключения

В `providers` находятся код провайдера, `adapter_key`, назначение и объявленные возможности. `active=true` означает присутствие в справочнике, а готовность подключения проверяется отдельно.

| Адаптер | Назначение | Исходящие операции | Входящие события | Поиск для сверки |
|---|---|---|---|---|
| `sipout` | Телефония | `call.start` | `call.updated` | `call.lookup` |
| `wazzup` | Переписка | `message.send` | `message.received`, `message.status` | `message.lookup` |
| `yookassa` | Платежи | `payment.create`, `refund.create` | `payment.status`, `refund.status` | `payment.lookup`, `refund.lookup` |
| `2b_calls` | Разбор звонков | `analysis.submit` | `analysis.completed` | `analysis.lookup` |

Шаблоны для `integration_connections` — экспорт `CONNECTION_TEMPLATES`. Генератор конфигурации должен копировать их, добавляя `network_id`, `provider_id` и принадлежность филиалам. Приложение передаёт адаптеру `adapter_key` из связанного провайдера. Поля подключения:

- `enabled=false`;
- `external_account_id` — реальный внешний аккаунт после настройки; в начальной конфигурации пустое поле или явный маркер `__NOT_CONFIGURED__`, если обязательность native формы требует значения;
- `channel_codes_json=[]` — только явно подтверждённые каналы; наличие Telegram не включает Max автоматически;
- `secret_ref` — ссылка вида `env:EPILANIYA_WAZZUP_*`, а конкретные переменные перечислены в `settings_json.credentials_env`.

`settings_json` содержит:

```json
{
  "schema_version": 1,
  "external_api_base_url": "",
  "public_webhook_base_url": "",
  "public_webhook_path_template": "/api/integrations/webhooks/{connection_id}",
  "external_webhook_registration_url": "",
  "external_account_id": "",
  "external_channel_id": "",
  "webhook_verification_mode": "unconfigured",
  "endpoints": { "message.send": "", "message.lookup": "" },
  "credentials_env": {
    "api_token": "EPILANIYA_WAZZUP_API_TOKEN",
    "webhook_secret": "EPILANIYA_WAZZUP_WEBHOOK_SECRET"
  },
  "business_defaults": {
    "cash_account_id": "",
    "income_category_id": "",
    "call_branch_id": "",
    "call_source_id": "",
    "call_assignee_employee_id": "",
    "analysis_connection_id": ""
  },
  "timeout_ms": 10000
}
```

Пример показывает форму настройки Wazzup. Поле `endpoints` для каждого адаптера содержит его операции из таблицы. В коде не зафиксированы непроверенные адреса поставщиков. Наш URL собирается из `public_webhook_base_url` и маршрута `/api/integrations/webhooks/<connection_id>`. `external_webhook_registration_url` оставлен для адреса регистрации webhook на стороне поставщика. Значения секретов не кладутся в Compose, события, ответы диагностики и аудит.

Имена заготовок секретов:

| Адаптер | Переменные окружения |
|---|---|
| SipOut | `EPILANIYA_SIPOUT_API_TOKEN`, `EPILANIYA_SIPOUT_WEBHOOK_SECRET` |
| Wazzup | `EPILANIYA_WAZZUP_API_TOKEN`, `EPILANIYA_WAZZUP_WEBHOOK_SECRET` |
| ЮKassa | `EPILANIYA_YOOKASSA_API_SECRET` |
| 2Б Звонки | `EPILANIYA_2B_CALLS_API_TOKEN`, `EPILANIYA_2B_CALLS_WEBHOOK_SECRET` |

Названия `webhook_secret` обозначают место будущего секрета, а не утверждают конкретный способ подписи провайдера. Реализация `verifyWebhook` должна соответствовать проверенному контракту выбранного поставщика. Для ЮKassa отдельный секрет webhook не выдумывается; режим проверки остаётся `unconfigured` до реализации подтверждённого механизма.

`validateConnection` возвращает `configured`, `missing`, готовность объявленных операций и факт наличия переменных. Она не делает сетевой запрос. Проверка реквизитов не означает отправку, доставку или оплату.

## Адаптеры

Реализация подключается явно:

```js
const adapters = createAdapterRegistry({
  env: process.env,
  implementations: {
    // wazzup: validatedWazzupImplementation
  }
});
```

Реализация обязана предоставить три функции:

1. `execute({connection, settings, secrets, envelope, operationKey, signal})` — отправляет конкретную команду и возвращает `{status: 'accepted' | 'pending', provider_reference}`. Для `payment.create` также возвращает реальную `confirmation_url` и срок `expires_at`. Произвольное тело ответа поставщика не сохраняется.
2. `verifyWebhook({connection, settings, secrets, rawBody, headers, remoteAddress})` — проверяет исходные байты и подлинность по контракту поставщика; возвращает `{verified:true, envelope}`. После этого Epilaniya проверяет схему, тип события, канал и внешний аккаунт. Возврат браузера из оплаты не является этим webhook.
3. `reconcile({connection, settings, secrets, envelope, operationKey, signal})` — проверяет, было ли выполнено неизвестное исходящее действие, по устойчивому ключу/идентификатору поставщика.

Успешное выполнение `execute` отмечает приём команды поставщиком. `delivered`, `read` и `paid` принимаются отдельно через проверенные события. `execute` с результатом `delivered` считается некорректной квитанцией и переводит действие в сверку.

Необходимые свойства протокола проверяются при подключении конкретного поставщика: идемпотентность, повторная доставка webhook, последовательность статусов, разрешённые каналы, подпись/аутентификация, лимиты, получение результата по ключу. Разные внешние протоколы заменяются адаптером; доменные правила не меняются вместе с URL или ключом.

## Очередь и атомарность

Очередь использует поля blueprint `integration_events`: сеть, подключение, направление, тип, ключ, полезные данные, состояние, попытки, время следующей попытки и lease. Метаданные выполнения находятся в `result_json.queue`; дополнительная таблица финансовой истины не создаётся.

`integrationTransaction(tx)` добавляет к root транзакции следующие hooks:

```text
findEventByKey(connectionId, direction, dedupeKey)
insertEvent(row)
getEvent(id)
updateEvent(id, partial)
listEvents({direction, states, now, limit})
nextId()
```

Сохраняются root методы `get/list/create/update/lock` и контекст сети/бизнес-операции. Dedupe выполняется под advisory lock; выборка доступных заданий использует `FOR UPDATE SKIP LOCKED`. Поля ID нормализуются в строки, `attempts` — в число. Все строки записываются root codec в native таблицу из registry.

```js
const queue = createPersistedIntegrationQueue({
  database: db,
  adapters,
  actorId: verifiedServiceUserId,
  networkId,
});

// В той же tx, где создаётся сообщение, intent или другая бизнес-запись:
await queue.enqueueOutbox(integrationTransaction(tx), {
  connection,
  envelope,
  operationKey: commandKey,
  operationId: tx.operationId,
});

// Root HTTP route передаёт реальные rawBody/headers после ограничения размера:
await queue.receiveInbox({ connection, request: { rawBody, headers, remoteAddress } });

await queue.runOutboxOnce({
  workerId,
  getConnection,
  onReceipt: applyProviderReceipt,
});

await queue.runInboxOnce({
  workerId,
  handle: (tx, envelope, event) =>
    processAuthenticatedInbox(tx, serviceActor, event.id, context),
});
```

Входящий обработчик выполняет только транзакционные изменения БД или создание outbox. Вызов поставщика внутри этой транзакции запрещён. Root должен построить действующего `serviceActor` по своей модели ролей и сети; тело webhook не определяет пользователя или сеть.

HTTP сервер подключает `POST /api/integrations/webhooks/:connectionId` отдельно от пользовательского bearer входа. Размер исходного тела ограничен 512 КиБ. Подключение и сеть выводятся из записи БД; обязательная проверка подлинности остаётся в `verifyWebhook`. На выключенном подключении маршрут отвечает `INTEGRATION_NOT_CONFIGURED`, бизнес-записи не создаются.

После приёма подписи в inbox сохраняется только нормализованное событие и признак проверки. Исходные заголовки и тело с возможными ключами не сохраняются. Ключ уникален в пределах `(connection_id,direction,dedupe_key)`; повтор с другими бизнес-данными даёт `INTEGRATION_DEDUPE_CONFLICT`.

| Ситуация | Поведение |
|---|---|
| Два worker одновременно | Одно задание получает один lease |
| Подключение выключено/не реализовано | `failed`, `INTEGRATION_NOT_CONFIGURED`, внешнего вызова нет |
| Подтверждённый временный отказ без эффекта | `retry` с экспоненциальной задержкой и тем же ключом |
| Общая сетевая ошибка, timeout, неверная квитанция | `unknown_effect`; повторная отправка заблокирована |
| Истёк lease исходящего задания | `unknown_effect`, потому что процесс мог отправить команду до остановки |
| Истёк lease входящего задания | Повтор после отката незавершённой транзакции |
| Поздний ответ старого worker | Не может перезаписать результат: проверяется токен lease |
| Завершился лимит попыток | `failed`, требуется разбор причины |

Пределы по умолчанию: 5 попыток, задержка 1 секунда с ростом до 5 минут, lease 30 секунд. Запрос поставщика ограничивается меньшим из timeout подключения и срока lease. Сверок неизвестного результата по умолчанию не более 5.

```js
await queue.reconcile(eventId, {
  workerId,
  resolve: async (event, { signal }) => ({
    outcome: 'applied', // либо not_applied, либо unknown
    provider_reference: verifiedProviderId,
    evidence: { source: 'provider lookup by operation key', checked_at: actualCheckTime },
  }),
});
```

`applied` требует реальный внешний ID и основание. `not_applied` разрешает повтор только с основанием и в пределах первоначального лимита. Без основания остаётся `unknown_effect`. Сверка не помечает сообщение доставленным и не проводит платёж. Ошибки сохраняются как коды, без исходных текстов исключений, в которых могли оказаться секреты.

## Workflows

| Workflow | Работа обработчика |
|---|---|
| WF-17 | Проверка конфигурации или обработка существующего `eventId`, ранее проверенного адаптером. Raw/нормализованный payload в публичном запросе запрещён. При успехе событие и бизнес-результат фиксируются атомарно; при ошибке бизнес-изменения откатываются до savepoint, а попытка и состояние очереди сохраняются. |
| WF-18 | Проверяет клиента, контакт, филиал, подключение, канал и шаблон. Создаёт исходящее сообщение и outbox или ставит исходящий звонок в очередь. Вложения должны принадлежать клиенту. |
| WF-19 | Проверяет назначение, сумму, валюту сети, клиента, продажу/визит, долг/правило новой продажи и необязательную временную бронь. Создаёт payment intent и outbox. URL появляется только из квитанции поставщика. |
| WF-20 | Проверяет событие звонка, находит звонок по внешнему ID, связывает однозначный номер с клиентом, создаёт заявку для неизвестного номера при настроенных источнике/филиале. Скрытый или неоднозначный номер сохраняется для проверки. Поздняя ранняя фаза не откатывает завершённый звонок. |
| WF-21 | Требует существующую запись звонка и настроенное подключение; ставит разбор в outbox. Проверенный результат связывает со своей исходной операцией и звонком, сохраняет текст/оценки/версию. Вывод разбора не меняет бронирование или явку. |

Неудачная попытка обработки проверенного inbox возвращает успешную квитанцию workflow с `result: {processed:false,eventId,state:"retry"|"failed",errorCode,nextAttemptAt,requiresAttention}`. Это означает, что результат попытки сохранён; бизнес-действие ещё не выполнено. Для `retry` заданы следующая дата и новая числовая попытка, для `failed` дата равна `null` и нужен разбор. Worker должен проверять `result.state`, а ключ следующего запуска строить по номеру сохранённой попытки. Повтор одного ключа возвращает прежний результат и не увеличивает попытки. Вход до `next_attempt_at`, непроверенное событие и ошибки доступа отклоняются до обработки. Сохранённая ошибка содержит только код, без исходного текста исключения.

У исходящего звонка и запроса разбора до ответа нет поддельного внешнего ID: ожидание представлено в outbox/бизнес-операции. Строка `calls`/`call_analyses` появляется с настоящим ID поставщика. Для нового входящего диалога известного клиента создаётся `communication_threads` с фактическим внешним ID. Неизвестный/неоднозначный собеседник требует связывания. Исходящее сообщение сейчас отправляется в существующий диалог; новый холодный диалог требует реализованного контракта провайдера.

Оплата сопоставляется с исходящим запросом и payment intent. Проверяются аккаунт, сумма, валюта и назначение. Проведение использует root `postPayment` (WF-09) внутри той же транзакции, после чего intent получает `paid` и ссылку на денежное движение. Повтор не создаёт второе движение. Поздний успешный платёж по отменённому intent или потерянной брони переводит intent в `unknown` для разбора, не восстанавливая занятое время.

`refund.status` подтверждает только заранее проведённый локальный возврат с заполненными `approved_by`, `approved_at` и `money_movement_id`. Обработчик проверяет сумму, валюту, аккаунт, исходный платёж провайдера, клиента, продажу/распределения и соответствие уже существующего денежного движения. При успехе сохраняется сопоставление внешнего ID возврата; новые движения денег и изменения долга не создаются. Неполный, отменённый или несопоставленный результат требует разбора.

## Проверка

```sh
node --test tests/integrations/*.test.mjs
```

Проверяются отключённые адаптеры, отсутствие внешней отправки, схемы и секреты, границы сети/контакта/файлов, повторная доставка, транзакционный откат, конкуренция worker, истечение lease, fencing позднего ответа, bounded retries, неизвестный эффект, сверка, атомарная обработка inbox и сценарии WF-17–WF-21.

Тестовое хранилище находится только в `tests/integrations`; оно не подменяет рабочую БД. Отдельная проверка использует native PostgreSQL/Corteza через root `Database` и подготовленную `.runtime/test-fixture.json`:

```sh
EPILANIYA_LIVE_TESTS=1 node --test tests/integrations/live-persistence.test.mjs
```

Она создаёт изолированную сеть с названием `TEST — Integration persistence`, использует имитацию поставщика без сети и проверяет native кодирование JSON/чисел, транзакционный откат, одновременный dedupe и получение lease, восстановление после истечения lease, сверку и атомарность inbox. Проверка через штатный `Engine` отдельно подтверждает сохранение неудачной попытки WF-17, идемпотентный replay и успешную следующую попытку после устранения зависимости. После выполнения сеть и провайдер деактивируются, подключение выключается; тестовые записи остаются как свидетельство проверки.

Эти проверки подтверждают внутреннюю обработку и native хранение. Они не подтверждают подписи реальных поставщиков, публичную доступность webhook, доставку сообщений или фактические платежи. Права и пользовательские страницы проверяются общей приёмкой нового проекта.
