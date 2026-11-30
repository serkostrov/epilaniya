# Исходники для съёмки

Точные снимки React-компонентов соседних worktree на 30.09.2026.
Компоненты используются только в Storybook. В `employee-schedule-model.ts`
относительный type-import заменён на `@/lib/types`, чтобы копия проходила
общую проверку TypeScript. Остальные файлы сохранены без изменения байтов.
Рабочая страница инструкций не импортирует этот каталог.
Проверка приёма денег и списания здесь не выполняется.

| Файл                         | Источник                                                         | SHA-256                                                          |
| ---------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------- |
| visit-payment.tsx            | c67e/frontend/src/features/finance/visit-payment.tsx             | 174d5c834809051bf1a0372d1113ef6354d701f074e0e4aabeed04b649b7dd1a |
| visit-payment-plan.ts        | c67e/frontend/src/features/finance/visit-payment-plan.ts         | c25cb7369d64ea63fe8ebaab00548c2f6aa012110537a3b69297648879d1bd68 |
| employee-schedule-week.tsx   | 86da/frontend/src/features/calendar/employee-schedule-week.tsx   | fc0ff03721a0e3baa4edba7d80ada6a29f115c269610947838a938cc4fb93b84 |
| employee-schedule-dialog.tsx | 86da/frontend/src/features/calendar/employee-schedule-dialog.tsx | 4d59855d4646f1b9b1fb27029f503b0a51817e7cd2acc94381975a205dd0b026 |
| employee-schedule-model.ts   | 86da/frontend/src/features/calendar/employee-schedule-model.ts   | 5d4c0c790a297f5cc910c3de78d6d1b4882ca9e571358f9f0c8d74bbc3f06a1f |

Хеши в таблице относятся к исходным файлам соседних worktree.

Снимки `08-cash-payment.png` и `09-card-payment.png` обновлены после
исправления повторного поля «Продавец». Источники оплаты повторно скопированы
из `c67e` без изменений; при съёмке используется вымышленный пользователь `901`.
