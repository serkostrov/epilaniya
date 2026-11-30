# Локальная Corteza

Текущие ограничения проверки зарплаты: [сверка CRM и YCLIENTS](../../docs/execution/2026-11-02-payroll-reconciliation.md).

Отдельное окружение Epilaniya на Linux x86_64 и macOS Apple Silicon: Corteza 2024.9.10, PostgreSQL 16, штатные приложения Corteza. Исходный сервер закреплён на commit `3835dfc4ac8bd89381753f09042ad147a4502576`. React-приложение запускается отдельным процессом и использует эти локальные API.

Из корня проекта:

```sh
git submodule update --init --depth 1 platform/corteza
python3 scripts/runtime/runtime.py prepare
python3 scripts/runtime/runtime.py build
python3 scripts/runtime/runtime.py start
python3 scripts/runtime/runtime.py provision-admin
python3 scripts/runtime/runtime.py status
python3 scripts/runtime/runtime.py issue-token
python3 scripts/runtime/verify.py
```

`prepare` загружает pinned Go, Sass и штатные приложения для текущей платформы с проверкой SHA-256. Для заранее подготовленных публичных assets той же платформы разрешён `prepare --reuse-assets-from /path/to/public-assets`, в котором должны быть только подкаталоги `go`, `dart-sass`, `webapp`. Они копируются независимыми файлами (APFS clone на macOS, reflink при поддержке на Linux). Иные файлы источника не читаются и не копируются.

Нужен установленный PostgreSQL 16: на Linux автоматически выбирается `/usr/lib/postgresql/16/bin`, на macOS — `/opt/homebrew/opt/postgresql@16/bin`. Используются только бинарники; системный cluster PostgreSQL не меняется. Для сборки нужен C toolchain (`cc`/`gcc`). Go и Sass хранятся в `.runtime`; сборка по умолчанию использует две параллельные задачи, лимит можно задать через `GOMAXPROCS`.

Админка: http://127.0.0.1:18082/admin/. Compose: http://127.0.0.1:18082/compose/. Workflows: http://127.0.0.1:18082/workflow/. Вход: http://127.0.0.1:18082/auth/login.

Пароль локального администратора хранится в `.runtime/admin-credentials.json`, секреты и параметры — в `.runtime/environment.json`; права файлов `0600`. Повторный запуск сохраняет существующие значения. Эти файлы нельзя коммитить, переносить из другого проекта или публиковать. Локальные API-токены выдаются командой `python3 scripts/runtime/runtime.py issue-token` и сохраняются только в `.runtime`.

```sh
python3 scripts/runtime/runtime.py exec import /absolute/path/to/config.yaml
python3 scripts/runtime/runtime.py stop
```

PostgreSQL слушает только `127.0.0.1:18962`. База, пользователь, cookies, storage и PID принадлежат этому проекту. Скрипт отказывается подключаться к занятому чужим процессом порту и останавливает сервер только после проверки пути бинарника. Данные находятся в `.runtime/postgres` и `.runtime/storage`; команда `stop` их сохраняет.

Порты меняются до первого старта в `.runtime/environment.json`. После смены HTTP-порта нужно проверить OAuth redirect URL штатного webapp-клиента. `EPILANIYA_PG_BIN` позволяет указать другой каталог PostgreSQL 16; его использует и применение конфигурации. Runtime не регистрируется в systemd/launchd и не публикуется в интернете.

Серверный код проекта запускается отдельно на порту 18083. Интеграции провайдеров отключены до явной настройки ключей и адресов.

Только для новой пустой установки после первого запуска Corteza примените конфигурацию и создайте изолированные данные для проверки. Эти команды не являются обновлением действующего TEST или PROD:

```sh
npm install
python3 scripts/config/generate.py
python3 scripts/config/apply.py --bootstrap
python3 scripts/config/seed.py
npm run migrate
npm run seed:test
python3 scripts/runtime/provision-capability-reader.py
python3 scripts/config/sync-scopes.py
python3 scripts/config/provision-worker.py
python3 scripts/runtime/provision-operator.py
python3 scripts/local.py start
python3 scripts/config/verify.py
python3 scripts/config/probe-bridge.py
python3 scripts/config/probe-scopes.py
node scripts/verify-api.mjs
```

Обычный запуск domain API проверяет схему только чтением. До первого старта схема должна быть подготовлена явной `npm run migrate`; повторный bootstrap существующей конфигурации запрещён. Рабочий выпуск запускается локально без Docker и GitHub Actions по [контракту выпуска](../../docs/ci-cd.md).

`scripts/local.py start` поднимает Corteza, domain API и TEST worker, `status` проверяет их состояние, `stop` сохраняет данные. Неактивная setup-сеть и её черновики не становятся рабочими настройками от запуска тестов. `seed:test` создаёт отдельную сеть с кодом `TEST_*` и сохраняет ID в `.runtime/test-fixture.json`.

Для перехода существующей установки на native матрицу действий сначала выберите
начальный набор прав по `docs/actions-audit/corteza-authority.md`. Команда
`python3 scripts/runtime/migrate-action-access.py --baseline effective` показывает
изменения без применения; `--baseline native` оставляет текущие native grants.
Флаг `--apply` применяет выбранный набор после согласования. Технический OAuth
client для проверки прав хранится только в `.runtime/capability-client.json`.

React/Next.js и Storybook работают отдельными процессами. После backend-подготовки:

```sh
npm --prefix frontend ci
python3 scripts/frontend.py prepare
python3 scripts/frontend.py dev
```

Приложение открывается на `http://127.0.0.1:18084`; callback OAuth — `/auth/callback` этого origin. `prepare` сохраняет OAuth-клиент и ключ cookie в `.runtime/frontend.env` (0600). Браузер вызывает `/api/domain` в Next.js, который передаёт пользовательский токен публичному domain API; CORS для прямого обращения браузера к `18083` здесь не требуется. Сервер проверяет действующие роли и филиалы при каждом запросе.

В другом терминале `npm --prefix frontend run storybook` запускает компоненты на `http://127.0.0.1:18085`. Для production-сборки интерфейса используйте `npm --prefix frontend run build`, затем `python3 scripts/frontend.py start`; build-скрипт использует отдельный `.next-build`, сохраняя `.next` работающего dev-сервера. `scripts/local.py stop` управляет backend-процессами; frontend и Storybook завершаются отдельно в своих терминалах.

В этом loopback runtime установлен `AUTH_REQUEST_RATE_LIMIT=600` запросов в минуту. Corteza по умолчанию объединяет login и OAuth userinfo в общий лимит 60/minute по IP; domain API и worker проверяют пользовательские токены через userinfo с одного локального адреса и исчерпывают его при обычной работе интерфейса. Увеличен только локальный ограниченный лимит; проверка токена, текущих ролей и филиалов сохраняется. Публичное размещение требует отдельной настройки лимитов по реальной топологии доступа.

`provision-operator.py` создаёт обычного TEST-пользователя с ролями администратора и управляющей, доступом только к филиалу А и без super-admin. Его пароль и identity лежат в `.runtime/frontend-operator.json`, API-токен — в `.runtime/frontend-operator-token.json` (0600). Повторный запуск сохраняет пароль и проверяет, что у пользователя не появились посторонние роли или филиалы. Этот пользователь предназначен для браузерной приёмки. Технический TEST worker по-прежнему использует собственные credentials.

`node scripts/runtime/seed-ui-demo.mjs` создаёт шесть вымышленных клиентов и шесть записей на следующий день через public WF-01/WF-04 с токеном этого оператора. Скрипт проверяет TEST-сеть, запрет чужого филиала, отключённые интеграции и свободные рабочие интервалы. План с датами, ключами операций и полученными ID сохраняется в `.runtime/ui-demo.json` до отправки команд; повторный запуск использует прежний план и не дублирует записи. Это демонстрационные данные с отметкой TEST, адресами `example.test` и фиктивными телефонами; внешних отправок нет.

Проверка native workflow bridge временно слушает `127.0.0.1:18086`, чтобы не занимать порты frontend (18084) и Storybook (18085).

`.runtime/domain.env` содержит контракт окружения соседнего серверного модуля: `DB_DSN`, `CORTEZA_BASE_URL`, `DOMAIN_PORT`, `DOMAIN_WORKFLOW_SECRET`, `NETWORK_HANDLE`; права `0600`. В локальном окружении модуль использует роль владельца только этой новой БД, поскольку его транзакции изменяют записи Corteza. Для удалённого размещения отдельно ограничивается роль и доступ к серверным командам.

`verify.py` проверяет HTTP, действительный пароль, cookie-сессию и API с токеном. Это проверка протокола входа; проверка отрисованных после входа экранов выполняется отдельно. Sandbox может запретить PostgreSQL shared memory или локальные сокеты; запускать runtime из обычного терминала либо с разрешением на процессы и loopback-соединения. Ошибка не требует публикации портов: все серверы остаются на loopback.

Актуальные результаты Linux runtime — в `config/generated/linux-runtime-proof.json`, backend suite — в `config/generated/full-test-proof.json`. Browser/Storybook evidence хранится отдельно в `docs/frontend-evidence`; его нельзя подменять успешным native healthcheck или сгенерированной конфигурацией.

Объёмные фикстуры read-query запускаются только с явным
`EPILANIYA_LARGE_TESTS=1` вместе с `EPILANIYA_LIVE_TESTS=1`.
Обычные live-прогоны пропускают сценарий на 200006 временных строк и используют
малый набор назначений сотрудника. Этот флаг не включать для обычной проверки
интерфейса или индексов без отдельно согласованной проверки объёма.

Отдельный рабочий integration worker можно запускать с парой
`EPILANIYA_WORKER_IDENTITY_FILE` + `EPILANIYA_WORKER_TOKEN_FILE` (разные private
JSON внутри `.runtime`). Без overrides сохраняются TEST defaults. Worker
проверяет совпадение JWT subject с identity, а `wait-ready.py domain` — тот же
native user/network. Готовый production unit и последовательность подготовки:
[Wazzup parallel launch](../../docs/integrations/wazzup-parallel-launch.md).
Unit не устанавливается автоматически; рабочие и TEST credentials разделены.

Проект незавершённой проверки Mac-копии для трёх зарплатных профилей WF-27 описан в [журнале реализации](../../docs/execution/2026-11-02-mac-backup-receipts.md). Текущий механизм резервирования остаётся обязательным.
