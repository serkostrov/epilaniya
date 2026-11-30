# Изолированные компоненты

`npm run storybook` открывает каталог на `127.0.0.1:18085`.
`npm run build-storybook` собирает статический каталог в `storybook-static/`.

Все имена, ID, телефоны и визиты в stories вымышлены. Stories не обращаются к API
и не передают команды. Проверка реальных сценариев выполняется отдельно через
Next.js и изолированный backend.

Компоненты находятся рядом со своими stories:

- `components/shared`: PageHeader, FilterBar, DataTable, Pagination, StatusBadge,
  состояния загрузки/ошибки/пустого списка.
- `features/shell`: навигация, контекст сети/филиала, desktop sidebar и mobile Sheet.
- `features/calendar`: CalendarBoard и раскладка времени без загрузки данных.
- `features/commands`: формы клиентов, записей, продаж, оплат и табеля,
  предварительный расчёт, сверка и её расхождения.
- `features/records`: редактор справочника услуг.

Контролируемые компоненты получают состояние и callbacks от экранов. API, права,
URL-параметры и бизнес-действия остаются в контейнерах. CalendarBoard принимает
время с offset и часовой пояс; отображаемая ячейка не подтверждает свободный слот.

Примеры показывают основные состояния; addon a11y включён с `test: "error"`.
Точечные проверки временной раскладки:

```sh
node --import tsx --test src/features/calendar/time-layout.test.ts
```
