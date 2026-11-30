# Telegram relay для подтверждения телефона

Relay принимает webhook Telegram и передаёт подписанные события в backend. Он не хранит состояние и не принимает решение о подтверждении: срок действия state, соответствие номера, защита от повторов и устойчивое хранение находятся в backend. Токен бота должен находиться только в relay. Сервис требует Node.js 22 или новее и не требует дополнительных пакетов.

Настройки окружения (значения ниже — примеры названий, не секреты):

```dotenv
TELEGRAM_RELAY_ENABLED=false
TELEGRAM_BOT_TOKEN=
TELEGRAM_WEBHOOK_SECRET=
PHONE_RELAY_SHARED_SECRET=
PHONE_CORE_CALLBACK_URL=https://backend.example/api/public-phone/telegram
PORT=8080
```

Для включения установите `TELEGRAM_RELAY_ENABLED=true`, токен бота, секрет webhook и общий секрет для backend. Секрет webhook должен содержать 32–256 символов из букв латинского алфавита, цифр, `_` и `-`; общий секрет — не менее 32 байт. Передайте те же секреты в соответствующие защищённые настройки Telegram и backend. URL callback — фиксированный HTTPS endpoint `/api/public-phone/telegram`, без параметров, логина и пароля. Неполная или неверная конфигурация возвращает 503.

HTTP-сервис запускается командой `node services/telegram-phone-relay/index.mjs` и принимает `POST /telegram`. Serverless-точка входа — `services/telegram-phone-relay/index.handler`: она принимает событие с `httpMethod`, `path`, `headers`, `body` и `isBase64Encoded`, как в HTTP-интеграции Yandex Cloud Functions. Публичный HTTPS URL webhook должен маршрутизировать запросы на `/telegram`; при настройке функции проверьте фактическую передачу пути шлюзом.

Для архива функции поместите `index.js`, `index.mjs`, `relay.mjs` и `package.json`
из каталога сервиса в корень ZIP, выберите Node.js 22 или новее и entry point
`index.handler`. `index.js` — совместимый CommonJS-адаптер к общему ESM-коду.
Зависимостей для установки нет. Конкретная платформа, URL шлюза, передача пути
`/telegram`, переменные и сетевой доступ проверяются при развёртывании.

После создания бота и размещения сервиса webhook регистрируется вручную через Telegram Bot API `setWebhook`: укажите публичный HTTPS URL с путём `/telegram` и `secret_token`, равный `TELEGRAM_WEBHOOK_SECRET`. Не помещайте токен или секрет в документацию, журнал команд или логи. Регистрация webhook, создание аккаунтов и развёртывание данным кодом не выполняются.

Relay принимает только личные сообщения, где положительные безопасные целые идентификаторы отправителя и чата совпадают. `/start <state>` передаёт state из 32–64 символов base64url; контакт принимается только с собственным `contact.user_id`. Текстовый номер и чужой контакт не подтверждаются. В подписанное событие включается `sentAt` — целое время `message.date` от Telegram в секундах Unix. Сообщения с некорректной датой или отклонением от времени relay больше 10 минут игнорируются; backend независимо проверяет свежесть `sentAt`. Callback подписан HMAC-SHA256 от `timestamp + "." + raw JSON` в заголовках `x-phone-relay-timestamp` и `x-phone-relay-signature`. Backend должен проверять подпись, допустимый возраст timestamp и повторы, а также возвращать только `{ "ok": true, "action": "request_contact" | "verified" | "rejected" | "ignored" }`.

Для запросов к backend и Telegram отключены переходы по перенаправлениям, действует тайм-аут пять секунд и ограничение ответа 16 КиБ. При ошибке backend или Telegram relay возвращает 503, чтобы Telegram мог повторить доставку. При повторах возможны повторные сообщения пользователю; дедупликация и идемпотентность событий — обязанность backend. Выбор доступного региона размещения за пределами России и проверка задержек выполняются отдельно; доступность конкретного региона у провайдера здесь не предполагается.

Локальные тесты используют только mock fetch и не отправляют сообщения:

```sh
node --test tests/public-booking/telegram-relay.test.mjs
```
