# Инструкции

Защищённый маршрут `/instructions`: девять тем, шаги слева, меню справа на
desktop и над текстом на мобильном экране. В шагах используются 12 PNG
настоящих React-компонентов с вымышленными данными. Подзаголовков нет.

Страница не читает клиентские данные и не выполняет бизнес-команды.
Проверку сессии наследует от `(workspace)/layout.tsx`. Режим мастера,
перенаправляющий страницы на `/calendar`, определяется общей оболочкой.

## Источники текста

Названия полей и кнопок сверены с production source mirror от 30.09.2026:
`visits/visit-detail.tsx`, `visit-editor.tsx`, `visit-status-actions.tsx`,
`commands/command-dialog.tsx`, `schema-fields.tsx`, `calendar/calendar-page.tsx`,
`pages/client-page.tsx`, `communications/communications-page.tsx`.
Оплата и расписание сверены с новыми компонентами соседних worktree `c67e`
и `86da`; источники и хеши указаны в `capture-source/README.md`.

В инструкциях указано, что оплата картой регистрируется после успешной операции
на терминале, списание абонемента завершает визит, а интервалы расписания
сохраняются по одному дню. Неизвестный результат оплаты повторяют сохранённым
запросом в исходной записи.

## Регистрация меню

Элемент `features/shell/navigation.ts` добавляет координатор:

```ts
{ href: "/instructions", label: "Инструкции", icon: CircleHelp, group: "Система", modules: ["visits", "clients", "communication_threads"] },
```

`CircleHelp` уже импортирован. `AppShell` показывает элемент пользователю,
читающему хотя бы один из перечисленных модулей. Изменение навигации не входит
в коммиты модуля инструкций.

## Интерфейсы

- `InstructionsPage({ guide?: string | string[], screenshots?: InstructionScreenshots })`
  — серверный совместимый компонент без workspace hooks.
- `resolveInstruction(value)` — известная тема, иначе добавление записи;
  при повторном `guide` берёт первое значение.
- `instructionHref(id)` — `/instructions?guide=…`.
- `InstructionScreenshots` — частичный реестр `{src, alt, width, height}`;
  изображения находятся в `/instructions/*.png`.
- `instructionCapturePlan` — Storybook ID, файл, область снимка и действие
  для каждого кадра.

## Снимки

| Файл                          | Компонент / область                |
| ----------------------------- | ---------------------------------- |
| 01-journal.png                | CalendarBoard                      |
| 02-new-visit.png              | SchemaFields WF-04: основные поля  |
| 03-client-form.png            | SchemaFields WF-01: имя и контакты |
| 04-message-history.png        | MessageTimeline                    |
| 05-move-visit.png             | VisitDetail → VisitEditor          |
| 06-visit-status.png           | VisitDetail: кнопки статусов       |
| 07-client-card.png            | ClientPage                         |
| 08-cash-payment.png           | VisitPayment: наличные             |
| 09-card-payment.png           | VisitPayment: карта                |
| 10-package-payment.png        | VisitPayment: выбранный абонемент  |
| 11-employee-schedule.png      | EmployeeScheduleWeek               |
| 12-employee-schedule-form.png | EmployeeScheduleDialog             |

Съёмка выполнена на VM2 одним headless Chromium с отдельным контекстом.
Все ответы `/api/domain` подставлены из `capture-api.mjs`; записи вымышлены,
контакт использует `example.invalid`. Внешние запросы блокируются, попытка
бизнес-команды останавливает съёмку. PNG просмотрены вручную.

Снимки показывают отдельные состояния компонентов. Они не подтверждают
приём денег, списание абонемента, отправку сообщения или сохранение расписания.
Форма WF-04 показывает основные поля, кадр статуса — кнопки без формы
подтверждения, клиентская форма обрезана перед служебным полем «Действие».

## Повторная съёмка на VM2

Сборки и браузер запускают последовательно, по согласованию с координатором.
Из корня интегрированного проекта:

```sh
npm --prefix frontend run build-storybook
python3 -m http.server 18085 --bind 127.0.0.1 --directory frontend/storybook-static
```

В другой сессии той же VM:

```sh
node frontend/src/features/instructions/capture-screenshots.mjs --origin http://127.0.0.1:18085 --output /tmp/epilaniya-instruction-captures
```

Скрипт создаёт кандидат `candidate-screenshots.json`; публикацию автоматически
не выполняет. Перед переносом PNG и реестра проверить каждое изображение.
Для обновления отдельных кадров передать `--keys cashPayment,cardPayment`.
Кандидат реестра содержит только выбранные ключи; остальные записи сохранить.

Копии новых компонентов нужны только для Storybook; runtime-страница их
не импортирует. При обновлении UI сверить текст и переснять нужные кадры.

## Проверка

На VM2 общая сборка Storybook и `npm run typecheck` прошли.
Съёмка завершилась сообщением `Captured 12 component regions` без browser errors
и попыток записи. Логи: `/tmp/epilaniya-instruction-evidence/` на VM2.
Проверка маршрута, доступа, переходов и адаптивности в запущенном Next.js
остаётся частью общей интеграционной приёмки. Бизнес-сценарии в TEST проверяют
отдельно по правилам контуров проекта.

Лёгкие проверки из `frontend`:

```sh
./node_modules/.bin/tsx --test tests/instructions.test.ts
npm run typecheck
node --check src/features/instructions/capture-screenshots.mjs
```

Наличная и карточная формы пересняты после исправления повторного поля
«Продавец»: в каждом кадре один выбор продавца. Остальные десять PNG
при этом обновлении сохранены. Лог пересборки: `storybook-payment-refresh.log`,
лог съёмки: `capture-payment-refresh.log` в том же каталоге на VM2.

После обновления копии оплаты Storybook и съёмка двух кадров прошли.
Последний общий typecheck требует интеграции новой сигнатуры `executeAction`:
в общей `lib/api.ts` пока три аргумента, а свежий компонент передаёт четвёртым
исходный user ID. Изменение общего API остаётся за координатором; копия
компонента сохраняет актуальный вызов без обходов проверки пользователя.
