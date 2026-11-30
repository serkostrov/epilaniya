# Выпуск кода и сохранение конфигурации

Обычный выпуск frontend устанавливает артефакт приложения и сохраняет действующую базу, native-конфигурацию Corteza, runtime registry, OAuth-параметры и ключи сессий. Он не выполняет seed, provisioning, синхронизацию scopes или миграцию схемы.

## Git и фактический PROD

Снимок исходников PROD от 31.10.2026 сохранён отдельным коммитом. Контрольные суммы — `docs/releases/2026-10-31-production-source-manifest.json`. Это снимок исходников и статических файлов, не дамп данных и не доказательство происхождения старой работающей сборки.

`config/generated/registry.json` содержит структурную привязку последнего снятого окружения: native ID не переносимы между независимыми установками. Этот файл и остальные `config/generated` не входят в артефакт frontend и не заменяют серверную конфигурацию при выпуске. Действующие настройки, политики, схемы мотивации и назначения прав остаются в БД. Начальные defaults применимы только при первоначальной настройке пустой установки.

Изменения схемы БД и native-конфигурации выпускаются отдельными выбранными миграциями. Для уже настроенной установки запрещено запускать полный `scripts/config/apply.py`; ограничения и поддерживаемый bootstrap описаны в `docs/deploy-bootstrap.md`.

## Локальный выпуск frontend

Штатный выпуск Epilaniya запускается с рабочего компьютера без Docker и GitHub Actions. Actions для репозитория остаются выключенными. Просмотр кода и согласованные локальные проверки обязательны. Push в `main` ничего не устанавливает.

Перед выпуском сверьте состав с работающим frontend, совместимость с текущим backend и затронутый пользовательский сценарий в изолированной CRM. Используйте вымышленные данные и отдельный headless-контекст. Новые ошибки блокируют выпуск. Техническая проверка пакета и HTTP-ответов не заменяет проверку пользовательского сценария.

Используйте чистую отдельную копию проверенного коммита `main`, Python 3.9+ и Node `24.19.0`. Пакет и отчёты храните вне checkout.

```sh
git fetch origin main
release_commit=$(git rev-parse origin/main)
git switch --detach "$release_commit"
release_dir="$PWD/../epilaniya-frontend-release-$release_commit"
mkdir -p "$release_dir"
python3 scripts/deploy/local_frontend_release.py build \
  --commit "$release_commit" --node "$(command -v node)" \
  --archive "$release_dir/frontend.tar.gz" --receipt "$release_dir/build.json"
```

На Mac добавьте к команде `build` параметры `--linux-reference /путь/к/проверенному-linux-пакету.tar.gz` и `--reference-sha SHA256` из квитанции этого пакета. Скрипт переносит только Linux x64 Sharp и libvips из пакета с тем же frontend lockfile. Он сверяет переносимые байты со старым манифестом. Возьмите проверенный пакет активного или предыдущего выпуска из сохранённых артефактов. При изменении lockfile соберите тот же точный коммит на нативной Linux x64 glibc-машине с Node той же версии и проверенным SSH-доступом.

`release_ssh_host` — существующий SSH-адрес REG.Cloud. Укажите `--identity /путь/к/ключу`, если ключ не указан в SSH-конфигурации. Для проверки Linux используйте существующую операторскую учётную запись, которая может запустить временный процесс от `epilaniya`. Для установки подходит существующий deploy-пользователь с принудительным запуском frontend-helper. Ключи остаются на рабочем компьютере.

```sh
python3 scripts/deploy/local_frontend_release.py status --host "$release_ssh_host"
python3 scripts/deploy/local_frontend_release.py smoke --host "$release_ssh_host" \
  --archive "$release_dir/frontend.tar.gz" --receipt "$release_dir/build.json" \
  --evidence "$release_dir/linux-smoke.json"
python3 scripts/deploy/local_frontend_release.py install --host "$release_ssh_host" \
  --expected-current "$current_frontend_commit" \
  --archive "$release_dir/frontend.tar.gz" --receipt "$release_dir/build.json" \
  --evidence "$release_dir/linux-smoke.json" --install-receipt "$release_dir/install.json"
```

Подставьте `current_frontend_commit` из свежего `status`. Проверка Linux запускает точный пакет на свободном loopback-порту и проверяет Sharp, страницу входа, отказ API без сессии и SHA обслуженного JavaScript. Параметр `smoke --feature-marker` позволяет выбрать файл по устойчивой строке изменённой функции. Временный процесс не подключается к рабочему domain или БД. Установщик принимает точные байты пакета после сверки `origin/main`, манифеста, размера, SHA-256, результата Linux-проверки и текущей версии. После установки отдельно перечитайте `status`, публичную страницу входа и закрытый API. Сверьте SHA обслуживаемого файла изменённой функции и сохраните результаты вместе с архивом и квитанцией.

При неизвестном итоге сначала прочитайте `status` и журнал установщика. Для восстановления после прерывания используйте `local_frontend_release.py recover --host "$release_ssh_host"`. Для отката используйте `local_frontend_release.py rollback --host "$release_ssh_host"`.

## Установка и откат

`frontend_release.py` устанавливается администратором вне checkout. Его несекретный config `/etc/epilaniya/frontend-release.json`, launcher, releases и их родительские каталоги контролируются root. Frontend запускается systemd от обычного app-пользователя.

Installer принимает ограниченный JSON header и tar по stdin, сверяет SHA-256, размер, manifest, каждый файл и BUILD_ID. Links, опасные пути, env/private files, special files, дубликаты и несовместимый layout запрещены. На диске остаётся резерв не менее 512 MiB; автоматической очистки старых выпусков и резервных копий нет.

Перед переключением фиксируются PID domain и хеши защищённых конфигурационных файлов. Ссылка `current` переключается атомарно; journal и предыдущий target сохраняются. Меняется только собственный systemd dropin frontend и перезапускается только frontend. Launcher читает существующие env files, поэтому ключи cookies и OAuth сохраняются.

После переключения проверяются frontend unit, login HTTP 200, закрытый без сессии API HTTP 401, неизменность domain PID и защищённых файлов. Это техническая проверка выпуска; она не заменяет пользовательскую приёмку ролей и бизнес-сценариев.

При ошибке installer возвращает предыдущий frontend и проверяет восстановление. При первом выпуске удаляет только собственный dropin и возвращает исходный ExecStart. Для прерывания между переключениями предусмотрен явный `recover`; неизвестная topology или дрейф защищённых файлов приводят к HOLD. В журнале сохраняется причина для разбирательства.

Команды helper передаются как одна строка JSON через stdin: `{"action":"status"}`, `{"action":"rollback"}`, `{"action":"recover"}`. Для install нужны поля commit, sha256, size и injectFailure плюс tar. `injectFailure=true` предназначен для контролируемой проверки отката на TEST после успешного health.

Новая версия `status` сообщает `baselineDrift`: смену domain PID и список
изменившихся защищённых путей после установки. Это позволяет отличить работающий
frontend после отдельного backend-релиза от сбоя установки. Проверки неизменности
во время установки, recovery и rollback сохраняются. Поздний дрейф не разрешает
откат к потенциально несовместимой версии. Изменение helper требует отдельной
установки администратора вне checkout; обычный frontend-артефакт его не заменяет.

## Постоянное состояние

Проверенный production 01.11.2026 использует отдельные frontend releases
`/srv/epilaniya-frontend-releases` с `current` и `previous`. PostgreSQL,
storage, параметры окружения и backups остаются в `/srv/epilaniya/.runtime`.
Registry установки остаётся в `/srv/epilaniya/config/generated/registry.json`.
Это разделение жизненного цикла; база и настройки могут физически находиться
на том же сервере. Для резервных копий всё равно нужна отдельная политика
хранения и проверка восстановления.

Три публичных видео `new-visit.mp4`, `payment.mp4`, `schedule.mp4` находятся в
`/srv/epilaniya-shared/instructions`. Nginx-фрагмент
`scripts/deploy/regcloud/epilaniya-instruction-videos.conf` сохраняет URL
`/instructions/<имя>.mp4` независимо от активной версии frontend. Перед
подключением фрагмента скопируй существующие файлы без удаления оригиналов,
проверь контрольные суммы и `nginx -t`; сохрани предыдущую конфигурацию.
Сам артефакт frontend не переносит и не заменяет этот каталог.

## Backend и миграции

Обычный domain start выполняет read-only schema readiness. При отсутствии обязательной схемы старт отклоняется с DOMAIN_SCHEMA_NOT_READY. Bootstrap в изолированной новой установке требует явного `EPILANIYA_MIGRATE_ON_START=true`; для существующего окружения миграцию выбранного релиза следует выполнять отдельно.

Backend устанавливается отдельно с проверенной резервной копией, сверкой действующих файлов и проверкой совместимости. Native процессы, правила и SQL-миграции входят в состав выпуска только при изменении этих компонентов.

Версионные SQL-изменения и журнал описаны в `migrations/README.md`. Runner
`schema_migrations.mjs` по умолчанию показывает read-only план; применение
требует `--apply`, выбранного `--through` и SHA релиза. Локальная публикация frontend этот runner не запускает.

Откат frontend не откатывает БД. Восстановление базы из backup — отдельная операция: оно может удалить более поздние рабочие записи и не запускается автоматически.
