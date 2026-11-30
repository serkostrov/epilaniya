# Epilaniya · запуск для разработчика

Откройте эту папку в терминале. В папке готовые исходники на базе GitHub `main` `cc4dd9012b24d792aa0019156f1cb14ce9fe8404` с колесом подарков из PR #77 и актуальным отображением исторических аппаратов в CRM. Исходники Corteza закреплены на `3835dfc4ac8bd89381753f09042ad147a4502576`. Запуск ниже создаёт свою PostgreSQL, локальные учётные записи и сеть с вымышленными данными. Все приложения слушают только `127.0.0.1`.

[Локальный запуск](#1-подготовка) · [Карта кода](handover/ARCHITECTURE.md) · [Колесо подарков](#колесо-подарков) · [Импорт YCLIENTS](handover/YCLIENTS.md)

- [CRM](frontend/src/) и [доменный API](modules/domain/) — приложение сотрудников и бизнес-команды.
- [Виджет](widget/src/features/) — публичная запись и колесо подарков.
- [Импорт YCLIENTS](scripts/migration/yclients/) — нормализация, подготовка, запуск и сверка. [Схема](config/design/) и [миграции SQL](migrations/domain/) описывают хранение и процессы.

## 1. Подготовка

Поддерживаются **Linux x86_64** и **macOS Apple Silicon**. Нужны **Node.js 24.19.0**, npm, **PostgreSQL 16** (только установленные бинарники), **Python 3.9+**, `curl` и C toolchain. На macOS установите Command Line Tools, на Linux — компилятор C и инструменты сборки. Штатные каталоги PostgreSQL — `/opt/homebrew/opt/postgresql@16/bin` и `/usr/lib/postgresql/16/bin`. Если бинарники в другом месте, передайте `EPILANIYA_PG_BIN` с их каталогом. Системную службу PostgreSQL для этого запуска поднимать не нужно.

Выберите отдельную распакованную рабочую копию без `.runtime`. Проверьте контрольные суммы до генерации локального registry. Убедитесь, что порты 18082, 18083, 18084, 18086 и 18962 свободны. Используйте новый обычный терминал без переменных рабочего окружения и ключей провайдеров.

```sh
node --version
npm --version
python3 --version
shasum -a 256 -c --quiet handover/SOURCE.sha256
npm ci
npm --prefix frontend ci
npm --prefix widget ci
```

На Linux подойдёт `sha256sum -c`. Для скачивания зависимостей нужны npm, go.dev, GitHub Releases и публичный Registry Docker для статических файлов Corteza. Docker daemon локальному сценарию не нужен.

## 2. Первая настройка БД и Corteza

Выполните блок один раз в чистой рабочей копии. `prepare` проверяет и загружает Go 1.24.1, Sass 1.69.5 и webapp Corteza 2024.9.10. Сборщик проверяет SHA всех файлов server, собирает точный публичный срез и записывает квитанцию в `.runtime`. Штатный `runtime.py build` предназначен для Git-подмодуля и проверяет его HEAD. Плоская поставка запускается через `handover/build-corteza.py`.

```sh
set -e
umask 077
export LC_ALL=C

python3 scripts/runtime/runtime.py prepare
python3 handover/build-corteza.py
mkdir -p config/auth
python3 scripts/runtime/runtime.py start
python3 scripts/runtime/runtime.py provision-admin
python3 scripts/runtime/runtime.py issue-token

registry_dir=$(mktemp -d)
registry="$registry_dir/registry.json"
GITHUB_ACTIONS=true RUNNER_TEMP="$registry_dir" EPILANIYA_REGISTRY="$registry" \
  python3 scripts/ci/fresh-registry.py
EPILANIYA_REGISTRY="$registry" python3 scripts/config/generate.py
GITHUB_ACTIONS=true RUNNER_TEMP="$registry_dir" EPILANIYA_REGISTRY="$registry" \
  python3 scripts/config/apply.py --bootstrap --ci-fresh-registry
install -m 600 "$registry" config/generated/registry.json
rm -- "$registry"
rmdir -- "$registry_dir"

python3 scripts/config/seed.py
npm run migrate
node --env-file=.runtime/domain.env scripts/deploy/schema_migrations.mjs --apply \
  --through 0003_oauth_attempt_registry --commit cc4dd9012b24d792aa0019156f1cb14ce9fe8404

npm run seed:test

python3 scripts/runtime/provision-capability-reader.py
GITHUB_ACTIONS=true GITHUB_WORKSPACE="$PWD" python3 scripts/ci/action-audit.py
python3 scripts/runtime/migrate-action-access.py --baseline native --apply
python3 scripts/runtime/provision-access-manager.py
python3 scripts/config/sync-scopes.py
python3 scripts/config/provision-worker.py
python3 scripts/runtime/provision-operator.py
python3 scripts/local.py start
python3 scripts/frontend.py prepare
```

Переменные `GITHUB_ACTIONS` и `RUNNER_TEMP` здесь действуют только на показанные локальные вызовы. Это штатный путь создания полей с новыми ID в пустом namespace. Обычный `apply.py --bootstrap` в этом срезе останавливается на проверке ID полей `retail_items`. Не повторяйте bootstrap поверх частично заполненной базы. Для новой попытки используйте новую рабочую копию и пустую БД. Если скрипт остановился, проверьте `.runtime/logs/` и остановите запущенные им службы по инструкции ниже.

Команда `npm run migrate` подготавливает схему domain для пустой локальной БД и включает SQL `0016_gift_wheel`. Отдельная команда с `--through 0003` регистрирует базовый слой и создаёт таблицы сессий и OAuth. Подготовленный TEST-seed создаёт назначения услуг по филиалам и публикует тестовую схему мотивации после создания компонентов. Генератор матрицы действий выводит ожидаемые права из blueprint. Штатная команда с `--baseline native` проверяет рабочие grants пустой локальной инсталляции и записывает квитанцию, необходимую для запуска API. Следующий скрипт регистрирует локальные метки ролей, которыми domain пользуется при входе.

Файлы `.runtime/domain.env` и `.runtime/frontend.env` скрипты создают сами. CRM получает строку этой БД в первом терминале. Пароль тестового оператора — в `.runtime/frontend-operator.json`, пароль администратора Corteza — в `.runtime/admin-credentials.json`. Эти файлы принадлежат локальной копии. `.env.example` документирует отдельные настройки подтверждения телефона, по умолчанию они выключены. Для первого запуска копировать его в `.env` не требуется.

## 3. Открыть приложения и проверить

**Терминал 1**, из корня проекта:

```sh
db_dsn=$(sed -n 's/^DB_DSN=//p' .runtime/domain.env)
FRONTEND_SESSION_DATABASE_URL="$db_dsn" NEXT_TELEMETRY_DISABLED=1 \
  python3 scripts/frontend.py dev
```

**Терминал 2**, из того же корня:

```sh
WIDGET_ID=epilaniya-demo WIDGET_API_ORIGIN=http://127.0.0.1:18083 \
  NEXT_TELEMETRY_DISABLED=1 npm --prefix widget run dev -- --webpack
```

| Что | Адрес и ожидаемое поведение |
| --- | --- |
| Corteza | [`18082/auth/login`](http://127.0.0.1:18082/auth/login), собственный экран входа |
| Domain API | [`18083/health`](http://127.0.0.1:18083/health), HTTP 200 и `ok: true` при доступной БД |
| CRM | [`18084/login`](http://127.0.0.1:18084/login), переход в Corteza OAuth. Войдите локальным оператором. Рабочая область использует TEST-сеть. |
| Виджет записи | [`18086/book`](http://127.0.0.1:18086/book), HTTP 200. Для записи нужна опубликованная TEST-ссылка и каталог. |
| Колесо подарков | [`18086/book/gift-wheel`](http://127.0.0.1:18086/book/gift-wheel), отдельная форма в том же приложении. Для выдачи подарка нужны TEST-настройки, указанные ниже. |

**Терминал 3**, из того же корня:

```sh
python3 scripts/local.py status
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18082/healthcheck
curl -fsS http://127.0.0.1:18083/health
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18084/api/domain/v1/leads/1/timeline
curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:18086/book
```

Защищённый маршрут CRM без сессии должен вернуть **401**. В TEST уже есть вымышленные филиалы, мастер, услуга и настройки записи. Тесты загрузки и отправки виджета записи запускаются командой `npm --prefix widget run test:unit` на синтетических данных. Для штатного браузерного регресса нужны страница-демо на 18088 и обновление fixture для `slots-page` в этом срезе. Старые provisioning-скрипты виджета записи закреплены за ID прежнего TEST-контура. Для настоящей локальной записи сначала нужна отдельная проверенная настройка своей ссылки, филиалов, origin и служебного актёра.

Остановите CRM и виджет клавишами `Ctrl+C` в их терминалах. Затем остановите локальные API, worker, Corteza и PostgreSQL. При следующем запуске используйте `npm run local:start` и команды двух терминалов. Первый bootstrap повторять не нужно.

```sh
npm run local:stop
```

## Колесо подарков

Колесо из [PR #77](https://github.com/rothenberger01/epilaniya/pull/77) открывается в том же приложении `widget/`. У формы собственный маршрут `/book/gift-wheel?widget=ID&api=ORIGIN`. Сервер выбирает приз и выдаёт купон, а CRM сохраняет сделку и задачу менеджеру. Визит, платёж и отправка сообщения в этом сценарии отсутствуют.

Проверки доменной логики колеса запускаются из корня проекта на вымышленных данных:

```sh
npm run test:gift-wheel
```

Для браузерного демо оставьте запущенным виджет из терминала 2. На Linux со штатным `/usr/bin/chromium` скрипт сам подставляет тестовые настройки и купон `TEST-CODE`, а для встраивания поднимает локальную страницу на порту 18089. Если порт занят, укажите свободный через `GIFT_WHEEL_PARENT_PORT`. Публичные операции перехватывает тест.

```sh
GIFT_WHEEL_WIDGET_ORIGIN=http://127.0.0.1:18086 GIFT_WHEEL_PARENT_PORT=18089 \
  node widget/scripts/browser-gift-wheel.mjs
```

Чтобы собрать приложение с записью и колесом, выполните `npm --prefix widget run build`. Для запуска результата на том же порту остановите dev-процесс и выполните `npm --prefix widget start`.

Для проверки штатной выдачи используйте отдельную TEST-сеть с одним филиалом. Настройте bot и разрешённые origin по [инструкции колеса](docs/gift-wheel-installation.md). В CRM откройте `/settings/leads` → «Колесо подарков». На тестовой странице загрузчик берётся из `/book/embed/gift-wheel/v1/loader.js`. Атрибут `data-widget` задаёт ID акции, `data-api` — origin API. Затем откройте «Сделки» и блок «Подарки» у тестовой заявки. Акция изначально выключена. Подключение к действующему сайту требует отдельного выпуска, проверки журнала миграций и утверждённых условий.

## Код, импорт и рабочий выпуск

- [Карта компонентов и схемы](handover/ARCHITECTURE.md) ведёт к frontend, API, виджету, native workflows, SQL и правилам записи, денег и зарплаты.
- [Перенос YCLIENTS](handover/YCLIENTS.md) описывает исходный срез, формат манифеста, офлайн-проверку и границы применения.
- [Состояние, рабочие отличия и эксплуатация](handover/STATUS.md) связывает GitHub с REG.Cloud, фактически прочитанными версиями, интеграциями и комплектом релизов.
