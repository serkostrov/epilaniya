import json
from pathlib import Path
from collections import Counter

OUT = Path(__file__).resolve().parent
OUT.mkdir(exist_ok=True)
MODULES = []
ENUMS = {
 'publication': 'draft=Черновик;published=Опубликовано;retired=Снято с действия',
 'document': 'draft=Черновик;posted=Проведено;cancelled=Отменено',
 'active_employee': 'active=Работает;inactive=Не работает',
 'specialization': 'lead=Лидоруб;farmer=Фермер;hunter=Хантер;master=Мастер',
 'contact': 'phone=Телефон;email=Почта;messenger=Мессенджер',
 'origin': 'admin=Администратор;widget=Виджет;integration=Интеграция;import=Импорт',
 'assignment': 'manual=Вручную;rule=Правило;import=Импорт',
 'item': 'service=Услуга;package=Абонемент;certificate=Сертификат;retail=Товар',
 'product': 'package=Абонемент или курс;certificate=Сертификат',
 'interval': 'work=Работа;break=Перерыв;absence=Отсутствие;maintenance=Обслуживание аппарата',
 'reservation': 'held=Временная бронь;confirmed=Подтверждено;released=Освобождено',
 'purpose': 'new_sale=Новая продажа;repayment=Погашение долга;existing_product=Купленный продукт',
 'touch_purpose': 'acquisition=Привлечение;reactivation=Повторное привлечение;service=Обслуживание',
 'payment': 'unpaid=Не оплачен;partial=Частично;paid=Оплачен;refunded=Возвращён',
 'account': 'cash=Наличные;bank=Расчётный счёт;acquiring=Эквайринг',
 'money': 'receipt=Поступление;expense=Расход;refund=Возврат;transfer=Перемещение',
 'finance_category': 'income=Доход;expense=Расход;transfer=Перемещение',
 'receivable': 'open=Не погашено;partial=Частично;settled=Погашено;cancelled=Отменено',
 'product_state': 'active=Активен;exhausted=Исчерпан;expired=Истёк;cancelled=Отменён',
 'unit': 'procedure=Процедуры;money=Номинал',
 'product_movement': 'issue=Начислить;consume=Списать;restore=Восстановить;expire=Истечение;cancel=Аннулировать',
 'debt_basis': 'any_outstanding=Любой непогашенный остаток;overdue_only=Только просроченный долг',
 'repayment_branch': 'any_branch=Любой филиал;origin_branch=Филиал долга',
 'recognition': 'sale_posted=По продаже;service_delivered=По оказанию;payment_received=По оплате',
 'allocation': 'relative_prices=Пропорционально ценам;fixed_weights=Заданные веса',
 'expiry': 'no_auto_income=Без автопризнания;recognize_remainder=Признать остаток',
 'period': 'cash_date=Дата денег;sale_date=Дата продажи;service_date=Дата услуги;accrual_date=Дата начисления',
 'attribution': 'first_client_source=Первый источник клиента;sale_source=Источник продажи;weighted_touches=Доли касаний',
 'direct': 'keep_direct=Прямой источник;last_known_nondirect=Последний известный непрямой',
 'metric_basis': 'sales=Продано;cash=Поступило;revenue=Выручка;debt=Долг',
 'accounting_entry': 'revenue=Выручка;expense=Расход;reversal=Сторно',
 'calculation': 'accounting=Учёт;attribution=Атрибуция;analytics=Аналитика;policy_preview=Проверка правил',
 'run': 'queued=Ожидает;running=В работе;succeeded=Готово;failed=Ошибка;cancelled=Отменено',
 'motivation_basis': 'fixed=Оклад;hours=Часы;shifts=Смены;visits=Дошедшие;package_sales=Абонементы;paid_sales=Оплаты;recognized_revenue=Выручка;target_bonus=Выполнение плана',
 'formula': 'fixed_amount=Сумма;rate_times_quantity=Ставка на количество;percentage=Процент;threshold=Пороги;expression=Проверенная формула',
 'payroll': 'open=Открыт;calculated=Рассчитан;approved=Утверждён;closed=Закрыт',
 'provider': 'telephony=Телефония;messaging=Переписка;payments=Платежи;call_analysis=Разбор звонков',
 'direction': 'in=Входящее;out=Исходящее',
 'message': 'queued=Ожидает;sent=Отправлено;delivered=Доставлено;read=Прочитано;failed=Ошибка',
 'automation': 'inactive_client=Потерянный клиент;product_ending=Заканчивается продукт;debtor=Должник;unconfirmed_visit=Не подтверждено;category=Категория',
 'job': 'pending=Ожидает;claimed=Выполняется;done=Готово;retry=Повтор;failed=Ошибка;cancelled=Отменено;unknown_effect=Неизвестен результат',
 'operation': 'accepted=Принято;running=Выполняется;succeeded=Готово;rejected=Отклонено;failed=Ошибка;unknown_effect=Неизвестен результат',
 'duplicate': 'proposed=Кандидат;confirmed=Подтверждено;merged=Объединено;rejected=Отклонено',
 'legacy_visit_review': 'client_candidate=Есть кандидат клиента;needs_review=Требуется проверка',
 'view': 'list=Список;form=Форма;board=Доска;report=Отчёт;custom=Специальный экран',
 'action': 'workflow=Workflow;command=Команда;navigation=Переход',
 'release': 'draft=Черновик;validated=Проверено;approved=Согласовано;applied=Применено;rolled_back=Конфигурация откачена',
 'payment_intent': 'created=Создано;pending=Ожидает;paid=Оплачено;cancelled=Отменено;expired=Истекло;unknown=Требуется сверка',
}
ENUMS = {k:dict(x.split('=',1) for x in v.split(';')) for k,v in ENUMS.items()}

def parse_field(line):
    name, label, typ, *tail = [s.strip() for s in line.split('|')]
    flags = ''.join(c for c in typ if c in '!~^')
    typ = typ.rstrip('!~^')
    f = dict(name=name, label=label, logical_type=typ, required='!' in flags, read_only='~' in flags, required_on_publish='^' in flags, notes=tail[0] if tail else '')
    kinds = {'S':'String','TXT':'String','J':'String','N':'Number','Q':'Number','M':'Number','P':'Number','D':'DateTime','T':'DateTime','B':'Bool','U':'User','F':'File','FS':'File'}
    if typ.startswith(('R:','RS:')): f.update(corteza_kind='Record', reference=typ.split(':',1)[1], multi=typ.startswith('RS:'))
    elif typ.startswith('SEL:'): f.update(corteza_kind='Select', enum=typ[4:], options=ENUMS[typ[4:]])
    else:
        f['corteza_kind'] = kinds[typ]
        if typ in ('N','M','P'): f['precision']=0
        if typ=='Q': f['precision']=4
        if typ=='D': f['date_only']=True
        if typ=='FS': f['multi']=True
        if typ in ('J','TXT'): f['multiline']=True
        if typ=='J': f['json_encoded']=True
    return f

def add(group, handle, label, mode, phase, tz, fields, unique='', checks='', versioned=False):
    ff=[parse_field(x) for x in fields.strip().splitlines() if x.strip()]
    if handle!='networks': ff.insert(0,parse_field('network_id|Сеть|R:networks!~|Из серверного контекста; неизменяемая принадлежность.'))
    if versioned:
        ff[1:1]=[parse_field(x) for x in [
          'policy_key|Семейство правил|S!', 'version|Версия|N!~', 'publication_state|Публикация|SEL:publication!',
          'effective_from|Начало действия|T^','effective_to|Окончание действия|T',
          f'supersedes_id|Предыдущая версия|R:{handle}', 'published_by|Опубликовал|U~','published_at|Опубликовано|T~','content_hash|Хеш версии|S~']]
    MODULES.append(dict(group=group,handle=handle,label=label,write_mode=mode,phase=phase,tz=tz,versioned=versioned,
      storage_proposal='dedicated_domain_table' if mode in ('command','derived','technical') else 'native_compose',
      fields=ff,unique_keys=[x.split('+') for x in unique.split(';') if x],checks=checks.split(' / ') if checks else []))

add('Организация','networks','Сеть','config',1,'3.1','''
code|Код|S!
name|Название|S!
base_currency|Валюта|S!|Начальное RUB; изменение после операций требует миграции.
timezone|Часовой пояс|S!|IANA; Europe/Volgograd проверить перед запуском.
active|Активна|B!
''','code')
add('Организация','cities','Города','config',1,'3.1','''
code|Код|S!
name|Название|S!
timezone|Часовой пояс|S!
active|Активен|B!
''','network_id+code')
add('Организация','branches','Филиалы','config',1,'3.1','''
code|Код|S!
name|Название|S!
city_id|Город|R:cities!
address|Адрес|S!
timezone|Часовой пояс|S!
phone|Телефон|S
opening_hours_json|Рабочие часы|J!|Дни недели и интервалы, редактор расписания.
active|Активен|B!
sort_order|Порядок|N
''','network_id+code','Город той же сети / Интервалы открытия не пересекаются')
add('Организация','positions','Должности','config',1,'3.2','''
code|Код|S!
name|Название|S!
active|Активна|B!
''','network_id+code')
add('Организация','employees','Сотрудники','crud',1,'2; 3.2','''
user_id|Аккаунт Corteza|U|Аккаунты и пароли не дублируются.
full_name|ФИО|S!
position_id|Должность|R:positions!
sales_specialization|Специализация продаж|SEL:specialization|Атрибут, не роль доступа.
phone|Телефон|S
email|Почта|S
status|Статус|SEL:active_employee!
hired_on|Принят|D
left_on|Уволен|D
''','network_id+user_id','Увольнение не раньше приёма / Доступ отзывается сервером')
add('Организация','employee_branches','Сотрудники в филиалах','config',1,'2; 3.2','''
employee_id|Сотрудник|R:employees!
branch_id|Филиал|R:branches!
valid_from|С даты|D!
valid_to|До даты|D
can_receive_visits|Принимает клиентов|B!
online_available|Онлайн-запись|B
active|Действует|B!
''','employee_id+branch_id+valid_from','Активные назначения не пересекаются / Филиальный охват отдельно от ролей System')
add('Организация','employee_services','Услуги сотрудника','config',1,'3.2; 4.6','''
employee_id|Сотрудник|R:employees!
service_id|Услуга|R:services!
active|Доступна|B!
''','employee_id+service_id')
add('Организация','resource_types','Типы аппаратов','config',1,'3.3','''
code|Код|S!
name|Название|S!
active|Активен|B!
''','network_id+code')
add('Организация','resources','Аппараты','config',1,'3.3','''
code|Код|S!
name|Название|S!
branch_id|Филиал|R:branches!
type_id|Тип|R:resource_types!
active|Активен|B!
''','network_id+code')
add('Организация','work_intervals','Графики и исключения','command',3,'3.2; 3.3; 4.1','''
branch_id|Филиал|R:branches!
employee_id|Сотрудник|R:employees
resource_id|Аппарат|R:resources
kind|Вид интервала|SEL:interval!
starts_at|Начало|T!
ends_at|Окончание|T!
recurrence_json|Правило повторения|J|Материализовать интервалы на горизонт записи.
note|Комментарий|TXT
''','','Ровно один владелец сотрудник или аппарат / Начало раньше окончания / Изменение учитывает существующие брони')
add('Каталог','services','Услуги','config',1,'3.4','''
code|Код|S!
name|Название|S!
category|Категория|S|Редактируемый перечень значений в настройках поля.
base_price_minor|Базовая цена|M!
duration_minutes|Длительность минут|N!
resource_type_ids|Подходящие типы аппаратов|RS:resource_types
requires_resource|Нужен аппарат|B!
is_promotion|Акционная|B!
for_new_clients|Для новичков|B!
active|Активна|B!
''','network_id+code','Цена неотрицательна / Длительность положительна')
add('Каталог','service_offers','Услуги по филиалам','config',1,'3.4; 4.6','''
service_id|Услуга|R:services!
branch_id|Филиал|R:branches!
price_minor|Цена филиала|M|Пусто — базовая цена.
duration_minutes|Длительность филиала|N|Пусто — базовая длительность.
online_available|Доступна онлайн|B!
active|Активна|B!
''','service_id+branch_id')
add('Каталог','retail_items','Розничные товары','config',3,'3.6','''
code|Код|S!
name|Название|S!
price_minor|Цена|M!
branch_ids|Филиалы|RS:branches
active|Активен|B!
source_category_tenant|YCLIENTS: аккаунт категории|S~|Точный аккаунт исходной категории; ключ только вместе с ID категории.
source_category_id|YCLIENTS: ID категории|S~|Точный ID исходной категории; название не является ключом.
source_category_name|YCLIENTS: название категории|S~|Исходная подпись категории; не управляет рабочим каталогом.
receipt_name|Наименование для чека из источника|S~|Справочный исходный текст; не задаёт фискальное правило.
sku|Артикул из источника|S~|Справочный исходный артикул; не уникален.
barcode|Штрихкод из источника|S~|Справочное значение; не уникальный или проверенный GTIN.
sale_unit|Единица продажи из источника|S~|Справочная исходная единица; не меняет продажу.
writeoff_unit|Единица списания из источника|S~|Справочная исходная единица; складской учёт не включён.
writeoff_per_sale_unit|Коэффициент списания из источника|Q~|Справочное значение; не выполняет списание.
net_mass_g|Масса нетто, г из источника|N~|Справочное значение; не управляет складом или доставкой.
''','network_id+code','Продажа позиции без полноценного склада')
add('Каталог','product_templates','Шаблоны продуктов','config',4,'3.7; 4.3','''
code|Код|S!
name|Название|S!
kind|Вид|SEL:product!
price_minor|Цена продажи|M!
face_value_minor|Номинал сертификата|M
validity_days|Срок дней|N
branch_ids|Филиалы использования|RS:branches
installments_allowed|Внутренняя рассрочка|B!
active|Активен|B!
''','network_id+code','Изменение шаблона не меняет проданный продукт')
add('Каталог','product_template_items','Состав шаблона продукта','config',4,'3.7; 4.3','''
template_id|Шаблон|R:product_templates!
service_id|Услуга|R:services!
quantity|Процедуры|Q!
allocation_weight|Вес распределения цены|P
sort_order|Порядок|N
''','template_id+service_id','Количество положительно / Фиксированные веса в сумме 10000')
add('Клиенты','clients','Клиенты','crud',1,'3.5','''
full_name|ФИО|S|Для неизвестного входящего номера допускается пустое имя; в UI показывается номер, имя не выдумывается.
birth_date|Дата рождения|D
personal_discount_bps|Персональная скидка|P
first_source_id|Первый источник|R:channels~|Корректировка только отдельным действием с причиной и аудитом.
first_touchpoint_id|Основание первого источника|R:touchpoints~
first_source_known_at|Когда установлен источник|T~
responsible_employee_id|Ответственный|R:employees
bonus_balance_minor|Бонусный баланс справочно|M
files|Файлы|FS
note|Комментарий|TXT
merged_into_id|Основная карточка после объединения|R:clients~
active|Активен|B!
''','','Один клиент на сеть; нет владельца-филиала / При создании есть ФИО или контакт, для виджета обязательность формы задаётся отдельно / Скидка 0..10000 / Агрегаты денег в отдельных проекциях')
add('Клиенты','client_contacts','Контакты клиента','command',1,'3.5; 4.5','''
client_id|Клиент|R:clients!
kind|Тип|SEL:contact!
raw_value|Исходное значение|S!
normalized_value|Нормализованное значение|S!~
provider_connection_id|Подключение мессенджера|R:integration_connections
is_primary|Основной|B!
verified_at|Подтверждён|T
active|Действует|B!
''','','Проверка телефона по сети / Общий семейный номер не доказывает тождество людей; объединение через проверку')
add('Клиенты','client_categories','Категории клиентов','config',1,'3.5; 4.4','''
code|Код|S!
name|Название|S!
color|Цвет|S
active|Активна|B!
''','network_id+code')
add('Клиенты','client_category_links','Категории клиента','command',2,'3.5; 4.4','''
client_id|Клиент|R:clients!
category_id|Категория|R:client_categories!
origin|Основание|SEL:assignment!
rule_id|Правило|R:automation_rules
assigned_at|Присвоена|T!
revoked_at|Снята|T
''','','Автопересчёт не удаляет независимое ручное присвоение')
add('Клиенты','client_metrics','Показатели клиента по сети','derived',4,'3.5; 4.2','''
client_id|Клиент|R:clients!~
visits_count|Оказанные визиты|N~
no_show_count|Неявки|N~
first_visit_at|Первый визит|T~
last_visit_at|Последний визит|T~
sold_minor|Продано нетто|M~
paid_minor|Оплачено нетто|M~
balance_minor|Баланс сети|M~
outstanding_minor|Непогашенные обязательства|M~
overdue_minor|Просрочено|M~
unallocated_credit_minor|Свободный аванс|M~
data_as_of|Данные на|T!~
''','network_id+client_id','Баланс = оплачено нетто − продано нетто / Долг не берётся из кеша при проведении продажи')
add('Клиенты','client_branch_metrics','Показатели клиента по филиалам','derived',4,'3.5; 4.2','''
client_id|Клиент|R:clients!~
branch_id|Филиал обязательства|R:branches!~
sold_minor|Продано|M~
allocated_payments_minor|Зачтено оплат|M~
outstanding_minor|Непогашено|M~
overdue_minor|Просрочено|M~
last_visit_at|Последний визит|T~
data_as_of|Данные на|T!~
''','client_id+branch_id','Сумма долгов филиалов = сетевому долгу; филиал кассы отдельно')
add('Привлечение','channels','Источники привлечения','config',1,'3.9','''
code|Код|S!
name|Название|S!
group_name|Группа|S
is_direct|Прямое обращение|B!
is_unknown|Неизвестный источник|B!
active|Активен|B!
''','network_id+code')
add('Привлечение','source_aliases','Соответствия источников','config',1,'3.9; 4.13','''
source_system|Исходная система|S!
raw_key|Исходное значение|S!
normalized_key|Нормализованный ключ|S!~
channel_id|Единый источник|R:channels!
active|Действует|B!
''','network_id+source_system+normalized_key')
add('Привлечение','booking_links','Именованные ссылки','config',2,'4.6','''
slug|Код ссылки|S!
name|Название|S!
channel_id|Источник|R:channels!
branch_id|Филиал|R:branches
service_id|Услуга|R:services
form_config_json|Поля формы|J!|Схема разрешённых полей и обязательность.
utm_defaults_json|Метки|J
booking_policy_id|Правила записи|R:booking_policies
expires_at|Действует до|T
active|Действует|B!
''','network_id+slug')
add('Привлечение','touchpoints','Касания с источниками','command',2,'3.9; 4.6; 4.8','''
client_id|Клиент|R:clients
lead_id|Заявка|R:leads
occurred_at|Время|T!
channel_id|Источник|R:channels!
booking_link_id|Именованная ссылка|R:booking_links
purpose|Назначение|SEL:touch_purpose!
source_system|Система|S!
external_event_id|Внешнее событие|S
utm_source|UTM источник|S
utm_medium|UTM тип|S
utm_campaign|UTM кампания|S
utm_content|UTM объявление|S
utm_term|UTM ключ|S
raw_source|Источник как получен|S
evidence_json|Основание|J
''','network_id+source_system+external_event_id','Обслуживающая переписка не становится рекламным касанием автоматически / Неизвестное не угадывается')
add('Привлечение','leads','Заявки и сделки','crud',2,'3.12; 4.7','''
client_id|Клиент|R:clients!
branch_id|Филиал|R:branches
stage_id|Этап|R:lifecycle_states!~
responsible_employee_id|Ответственный|R:employees
source_id|Источник заявки|R:channels!
touchpoint_id|Касание|R:touchpoints
communication_thread_ids|Связанные диалоги|RS:communication_threads~|Диалог хранится у клиента и явно связывается с заявками; сообщения не переносятся.
origin|Поступила через|SEL:origin!
refusal_reason_id|Причина отказа|R:decline_reasons
preferred_service_id|Услуга|R:services
preferred_at|Желаемое время|T
next_contact_at|Следующий контакт|T
note|Комментарий|TXT
closed_at|Закрыта|T~
source_sync_json|Последняя сверка amoCRM|J~
source_system|Система исходной заявки|S~|Только командный перенос; для обычных заявок пусто.
source_tenant|Аккаунт исходной заявки|S~|Неизменяемый контекст внешнего ID.
source_record_id|ID исходной заявки|S~|Точный ID amoCRM; совпадает с external_ids.
source_pipeline|Исходная воронка|S~|Точное значение из выгрузки, не заменяет рабочую настройку.
source_stage|Исходный этап|S~|Точное значение из выгрузки; целевой этап проверяется командой.
source_channel_raw|Источник заявки в выгрузке|S~|Пустое значение сохраняется явно; целевой канал выбирается утверждённым mapping.
source_company_yclients_id|Исходный ID филиала YCLIENTS|S~|Проверяется по карте филиалов.
source_created_at_local|Создана в источнике, локальное время|S~|Без подтверждённого часового пояса не выдаётся за UTC.
source_updated_at_local|Изменена в источнике, локальное время|S~|Без подтверждённого часового пояса не выдаётся за UTC.
source_file_sha256|SHA-256 исходной выгрузки|S~|Должен совпадать с приложенным файлом WF-27.
source_csv_record_ordinal|Порядковая запись CSV|S~|Счёт записей, не физическая строка многострочного CSV.
source_row_sha256|SHA-256 значений исходной строки|S~|Контроль изменения содержимого.
source_planned_budget_minor|Плановый бюджет сделки|M~|Сумма в копейках из «Бюджет ₽» amoCRM: только оценка заявки, не продажа, оплата, выручка или LTV; ноль источника отличается от отсутствия значения.
''','network_id+source_system+source_tenant+source_record_id','Этап через workflow, прямой PATCH запрещён / WF-27 переносит исходный этап и время без искусственного касания или побочных эффектов перехода / Несколько заявок клиента допустимы')
add('Привлечение','decline_reasons','Причины отказа','config',1,'3.12','''
code|Код|S!
name|Название|S!
active|Активна|B!
''','network_id+code')
add('Привлечение','sales_tasks','Задачи продаж и подсказки','crud',2,'4.4; 4.7','''
client_id|Клиент|R:clients!
lead_id|Заявка|R:leads
branch_id|Филиал|R:branches
assigned_to|Ответственный|U
title|Задача|S!
due_at|Срок|T
done_at|Выполнена|T
rule_id|Правило|R:automation_rules
dedupe_key|Ключ повторного создания|S~
''','network_id+dedupe_key')
add('Визиты','lifecycle_states','Статусы и этапы','config',1,'3.6; 3.12','''
entity_kind|Область|S!|visit или lead — системная область; подписи свободно редактируются.
pipeline_code|Код воронки|S~
pipeline_name|Воронка|S~
source_pipeline_id|ID воронки amoCRM|S~
source_status_id|ID этапа amoCRM|S~
code|Код|S!
name|Название|S!
color|Цвет|S
sort_order|Порядок|N!
is_initial|Начальный|B!
is_terminal|Конечный|B!
occupies_slot|Занимает интервал|B!
counts_as_attended|Явка|B!
active|Действует|B!
''','network_id+entity_kind+code','Оплата — отдельное расчётное состояние; оплаченный статус не заменяет платёж')
add('Визиты','lifecycle_transitions','Разрешённые переходы','config',2,'3.6; 4.7','''
name|Название перехода|S
entity_kind|Область|S!
from_state_id|Откуда|R:lifecycle_states!
to_state_id|Куда|R:lifecycle_states!
action_code|Команда|S!
allowed_role_ids_json|Роли Corteza|J!|ID System Role строками; не Record.
conditions_json|Условия|J!|Редактор разрешённых операций.
effect_codes_json|Действия|J!|Только зарегистрированные действия.
active|Действует|B!
''','network_id+entity_kind+from_state_id+to_state_id+action_code','Оба состояния одной области / Публикация семантического изменения через выпуск конфигурации')
add('Визиты','booking_policies','Правила записи','config',3,'4.1; 4.6','''
name|Название|S!
branch_ids|Филиалы|RS:branches
slot_step_minutes|Шаг минут|N^
booking_horizon_days|Горизонт дней|N^
minimum_notice_minutes|Минимум до визита|N^
hold_minutes|Временная бронь минут|N^
cancel_cutoff_minutes|Срок отмены|N^
reschedule_cutoff_minutes|Срок переноса|N^
confirmation_required|Подтверждение|B^
sum_service_duration_default|Суммировать длительность|B^
non_summed_duration_rule_json|Длительность без суммирования|J^|Явно заданная длительность или выбранное правило; определяется при публикации политики.
''','network_id+policy_key+version','Публикация только с заполненными правилами / Шаг сетки не заменяет проверку интервалов',True)
add('Визиты','booking_series','Серии записей','command',3,'3.6','''
client_id|Клиент|R:clients!
branch_id|Филиал|R:branches!
recurrence_json|Правило серии|J!
occurrences|Количество визитов|N!
policy_id|Правила записи|R:booking_policies!
operation_id|Операция|R:business_operations!~
''','','Конфликты до подтверждения / Целиком или с пропусками — явный выбор при создании')
add('Визиты','visits','Визиты','command',3,'3.6; 4.1','''
client_id|Клиент|R:clients
branch_id|Филиал оказания|R:branches!
employee_id|Сотрудник|R:employees
client_name_snapshot|Имя клиента|S~
employee_name_snapshot|Имя сотрудника|S~
resource_id|Основной аппарат|R:resources
lead_id|Заявка|R:leads
series_id|Серия|R:booking_series
starts_at|Начало|T!
ends_at|Окончание|T
duration_minutes|Длительность|N~
sum_durations|Суммировать длительность|B
state_id|Состояние|R:lifecycle_states!
payment_state|Оплата|SEL:payment~
source_id|Источник записи|R:channels
touchpoint_id|Касание|R:touchpoints
origin|Способ создания|SEL:origin!
booking_policy_id|Версия правил записи|R:booking_policies~
request_purpose|Цель|SEL:purpose
note|Комментарий|TXT
cancel_reason|Причина отмены|TXT
source_legacy_visit_id|Исходная строка|R:legacy_visits~
source_key|Ключ исходной строки|S~
source_file_sha256|Хеш исходного файла|S~
source_content_hash|Хеш исходных значений|S~
''','','Мастер работает в филиале и оказывает услуги / Конфликты и права повторно проверяются в транзакции')
add('Визиты','legacy_visits','Записи YCLIENTS','technical',7,'4.13','''
branch_id|Филиал источника|R:branches!~|Подтверждённый филиал Красноармейский; не филиал оказания нового CRM-визита.
source_key|Синтетический ключ строки|S!~|Хеш файла и начальная строка Excel с учётом источника и филиала; не ID YCLIENTS.
source_file_sha256|SHA-256 исходного файла|S!~
source_row_start|Первая строка Excel|N!~
source_row_end|Последняя строка Excel|N!~
content_hash|Хеш нормализованного содержания|S!~
logical_candidate_key|Ключ логического кандидата|S!~|Содержание плюс порядковый номер точного повтора в выгрузке; не доказательство CRM-тождества.
starts_at_local|Местное начало из источника|S!~|Локальная дата и время ISO без часового пояса; не UTC-момент.
visit_date_local|Дата визита из источника|D!~|Локальная календарная дата для фильтра журнала без выдуманного времени окончания.
employee_name|Имя сотрудника в источнике|S!~|Текст источника, не ссылка на сотрудника CRM.
client_name|Имя клиента в источнике|S~|Может отсутствовать; не ссылка на клиента CRM.
status|Статус в источнике|S~|Исходный текст, без интерпретации как активного состояния визита.
services_json|Строки услуг источника|J!~|Массив исходных услуг; суммы в нём не являются платёжными фактами CRM.
source_visit_json|Исходные данные визита|J!~|Сохраняет поля источника для проверки; исходная запись не создаёт активный визит.
client_source_key|Кандидат строки клиента источника|S~|Синтетический ключ клиента только для ручной сверки; не CRM client_id.
review_state|Состояние проверки|SEL:legacy_visit_review!~|Кандидат строки клиента не означает подтверждённую связь с CRM; переходы определяются командой импорта.
operator_correction_json|Операторская корректировка|J~|Только WF-34; отдельные отображаемые значения и подтверждённая ссылка на клиента. Исходные поля, филиал, сеть и бизнес-факты неизменны.
visit_id|Рабочая запись|R:visits~|WF-37; после материализации исходная строка не входит в пользовательский журнал повторно.
''','network_id+source_key;network_id+branch_id+logical_candidate_key',
    'Строки Excel относятся к указанному файлу / Точный повтор нового файла не создаёт вторую запись YCLIENTS / Без доказанных связей с активными визитами, клиентами, сотрудниками или оплатами')
add('Визиты','visit_items','Позиции визита','command',3,'3.6','''
visit_id|Визит|R:visits!
line_number|Строка|N!
service_id|Услуга|R:services
retail_item_id|Товар|R:retail_items
name_snapshot|Название|S~
quantity|Количество|Q
base_unit_price_minor|Базовая цена единицы|M
discount_bps|Скидка|P
final_amount_minor|Сумма строки|M~
duration_minutes|Длительность|N
resource_id|Аппарат строки|R:resources
client_product_unit_id|Остаток продукта|R:client_product_units
sale_item_id|Позиция продажи|R:sale_items
consumables_note|Расходники справочно|TXT
''','visit_id+line_number','Услуга или товар / Цены снимком / Списание абонемента не создаёт вторую продажу')
add('Визиты','reservations','Занятые интервалы','command',3,'3.3; 4.1','''
visit_id|Визит|R:visits!
visit_item_id|Позиция|R:visit_items
branch_id|Филиал|R:branches!
employee_id|Сотрудник|R:employees
resource_id|Аппарат|R:resources
starts_at|Начало|T!
ends_at|Окончание|T!
state|Состояние|SEL:reservation!
hold_expires_at|Истечение брони|T
operation_id|Операция|R:business_operations!~
''','','Один сотрудник или аппарат в строке / Запрет пересечений сотрудника по всей сети и аппарата / Ограничение БД и транзакция')
add('Визиты','service_deliveries','Факты оказания услуг','command',4,'3.6; 4.3','''
visit_id|Визит|R:visits!~
visit_item_id|Позиция|R:visit_items!~
sale_item_id|Позиция продажи|R:sale_items~
client_id|Клиент|R:clients!~
branch_id|Филиал оказания|R:branches!~
employee_id|Мастер|R:employees!~
service_id|Услуга|R:services!~
quantity|Количество|Q!~
occurred_at|Оказано|T!~
reverses_id|Исправляемый факт|R:service_deliveries~
operation_id|Операция|R:business_operations!~
''','','Неизменяемые факты, исправление отдельной записью / Повторный визит определяется по оказанию по сети')

add('Деньги','sales','Продажи','command',4,'3.7; 3.8; 4.2; 4.3','''
number|Номер|S!~
client_id|Клиент|R:clients!
branch_id|Филиал продажи|R:branches!
visit_id|Визит|R:visits
lead_id|Заявка|R:leads
seller_id|Продавец|R:employees!
source_id|Источник продажи|R:channels!
touchpoint_id|Касание продажи|R:touchpoints
state|Состояние документа|SEL:document!
sold_at|Дата продажи|T!
total_minor|Сумма|M!~
sales_policy_id|Правило допуска продажи|R:sales_policies!~
accounting_policy_id|Правило учёта|R:accounting_policies!~
operation_id|Операция проведения|R:business_operations~
note|Комментарий|TXT
''','network_id+number','До проведения повторная проверка старого долга по сети / Продажа и собственный новый график рассрочки создаются в одной транзакции')
add('Деньги','sale_items','Позиции продажи','command',4,'3.6; 3.7; 3.8','''
sale_id|Продажа|R:sales!
line_number|Строка|N!
kind|Вид позиции|SEL:item!
service_id|Услуга|R:services
product_template_id|Шаблон продукта|R:product_templates
retail_item_id|Товар|R:retail_items
title_snapshot|Название при продаже|S!
quantity|Количество|Q!
base_unit_price_minor|Базовая цена|M!
discount_bps|Скидка|P!
discount_minor|Сумма скидки|M!~
final_amount_minor|Сумма строки|M!~
configuration_snapshot_json|Состав и цены при продаже|J!~
''','sale_id+line_number','Ровно один каталог согласно виду / Абонемент или сертификат: одна единица на строку продажи / Сумма строк равна документу / В проведённой продаже снимки неизменяемы')
add('Деньги','cash_accounts','Кассы и счета','config',4,'3.8','''
code|Код|S!
name|Название|S!
branch_id|Филиал|R:branches!
kind|Тип|SEL:account!
currency|Валюта|S!
opening_balance_minor|Начальный остаток|M|Фиксируется при старте или миграции, после операций только корректирующая операция.
opening_balance_at|Дата начального остатка|T
active|Активна|B!
''','network_id+code','Валюта сети / Баланс вычисляется из начального остатка и проведённых движений')
add('Деньги','finance_categories','Статьи доходов и расходов','config',1,'3.8','''
code|Код|S!
name|Название|S!
kind|Тип|SEL:finance_category!
parent_id|Родительская статья|R:finance_categories
requires_channel|Требуется источник рекламы|B!
is_payroll|Зарплатная статья|B!
active|Активна|B!
''','network_id+code','Нет циклов дерева / По рекламной статье источник обязателен')
add('Деньги','expenses','Расходы и начисления затрат','command',4,'3.8; 4.8','''
branch_id|Филиал|R:branches|Пусто — общий сетевой расход.
category_id|Статья|R:finance_categories!
channel_id|Канал рекламы|R:channels|Обязателен для рекламных статей.
payroll_period_id|Зарплатный период|R:payroll_periods|Заполняется для выплаты зарплаты.
payroll_run_id|Расчёт зарплаты|R:payroll_runs|Активный расчёт закрытого периода.
employee_id|Сотрудник|R:employees|Получатель выплаты зарплаты.
amount_minor|Сумма|M!
incurred_at|Дата возникновения|T!
period_from|Период с|D
period_to|Период до|D
state|Состояние|SEL:document!
allocation_json|Разнесение по филиалам и каналам|J|Если нужно для прибыли; суммы точно равны исходному расходу.
supporting_files|Основание|FS
note|Комментарий|TXT
operation_id|Операция|R:business_operations~
''','','Факт затрат отдельно от факта оплаты / Не разносить один расход дважды')
add('Деньги','money_movements','Движения денег','command',4,'3.8; 4.1','''
kind|Вид|SEL:money!
cash_account_id|Касса|R:cash_accounts!
destination_account_id|Касса назначения|R:cash_accounts|Только перемещение.
cash_branch_id|Филиал приёма или выдачи|R:branches!~
client_id|Клиент|R:clients
counterparty_name|Контрагент|S~
affects_client_balance|Учитывать в балансе клиента|B~|Пусто или true — обычная операция; false — подтверждённый кассовый факт без сведений о клиентском авансе и распределении.
sale_id|Продажа|R:sales
visit_id|Визит|R:visits
expense_id|Расход|R:expenses
category_id|Статья|R:finance_categories!
amount_minor|Сумма положительная|M!
occurred_at|Дата денег|T!
posted_at|Проведено|T~
state|Состояние|SEL:document!
provider_connection_id|Провайдер|R:integration_connections
provider_payment_id|Внешний платёж|S
payment_intent_id|Запрос оплаты|R:payment_intents
reverses_id|Исправляемое движение|R:money_movements
operation_id|Операция|R:business_operations!~
source_key|Ключ исходной строки|S~
source_file_sha256|Хеш исходного файла|S~
source_row_number|Исходная строка|N~
source_snapshot_json|Исходные значения|J~
note|Комментарий|TXT
''','provider_connection_id+provider_payment_id','Проведённый факт неизменяем / Перемещение даёт равные противоположные изменения касс и ноль по сети / Сторно связано с оригиналом')
add('Деньги','receivables','Обязательства и сроки платежей','command',4,'3.7; 4.2','''
client_id|Клиент|R:clients!
sale_item_id|Позиция продажи|R:sale_items!
origin_branch_id|Филиал возникновения долга|R:branches!
installment_plan_id|Рассрочка|R:installment_plans
sequence|Номер платежа графика|N!
due_at|Срок|T!
amount_minor|Начальная сумма обязательства|M!
cancelled_minor|Отменено обязательств|M~
allocated_minor|Погашено|M~
bonus_covered_minor|Зачтено бонусами|M~
outstanding_minor|Остаток|M~
state|Состояние|SEL:receivable~
operation_id|Создавшая операция|R:business_operations!~
''','sale_item_id+sequence','Одна строка = позиция продажи × срок / Сумма обязательств равна сумме продажи / Отмены и зачёты прослеживаются до фактов')
add('Деньги','installment_plans','Внутренняя рассрочка','command',4,'3.7; 4.3','''
sale_id|Продажа|R:sales!
client_id|Клиент|R:clients!
start_on|Начало|D!
total_minor|Сумма графика|M!~
terms_snapshot_json|Условия при продаже|J!
schedule_version|Версия графика|N!~
state|Состояние|SEL:document!
replaces_id|Заменяемый график|R:installment_plans
operation_id|Операция|R:business_operations!~
''','','Сроки и суммы в receivables / Изменение графика версионируется, проведённые оплаты сохраняются')
add('Деньги','payment_allocations','Зачёт оплат в обязательства','command',4,'3.8; 4.2','''
money_movement_id|Поступление денег|R:money_movements!~
receivable_id|Обязательство|R:receivables!~
amount_minor|Зачтено|M!~
allocated_at|Дата зачёта|T!~
reverses_id|Сторнируемый зачёт|R:payment_allocations~
operation_id|Операция|R:business_operations!~
''','','Сумма не выше доступной оплаты и остатка обязательства / Возврат корректирует зачёт связанной записью / Филиал кассы не переписывает филиал долга')
add('Деньги','refunds','Возвраты и отмена обязательств','command',4,'3.7; 3.8','''
client_id|Клиент|R:clients!
sale_id|Исходная продажа|R:sales!
branch_id|Филиал оформления|R:branches!
state|Состояние|SEL:document!
reason|Причина|TXT!
requested_at|Запрошено|T!
approved_by|Согласовал|U
approved_at|Согласовано|T
refund_minor|Деньги к возврату|M!~
cancel_obligation_minor|Снять обязательств|M!~
bonus_restored_minor|Возвращено бонусами|M~
money_movement_id|Фактическая выдача денег|R:money_movements
accounting_policy_id|Правило возврата|R:accounting_policies!~
operation_id|Операция|R:business_operations~
''','','Отмена долга и выплата денег — разные эффекты / Возврат провайдера подтверждается отдельно')
add('Деньги','refund_items','Позиции возврата','command',4,'3.7; 3.8','''
refund_id|Возврат|R:refunds!
sale_item_id|Исходная строка|R:sale_items!
quantity|Количество|Q!
refund_minor|Возврат денег|M!
cancel_obligation_minor|Отмена обязательства|M!
bonus_restored_minor|Возвращено бонусами|M~
product_units_to_cancel_json|Снимаемые права на процедуры|J
service_delivery_id|Исправляемое оказание|R:service_deliveries
''','','Нельзя вернуть больше доступного оплаченного остатка / Нельзя отменить уже использованные права без отдельного допустимого сценария')
add('Деньги','accounting_entries','Управленческие начисления','derived',6,'4.8; 4.12','''
kind|Вид|SEL:accounting_entry!~
source_entity|Тип исходного факта|S!~
source_record_id|ID исходного факта|S!~
sale_item_id|Позиция продажи|R:sale_items~
client_id|Клиент|R:clients~
branch_id|Филиал признания|R:branches~
amount_minor|Сумма со знаком|M!~
recognized_at|Дата признания|T!~
accounting_policy_id|Версия правил|R:accounting_policies!~
calculation_run_id|Расчёт|R:calculation_runs!~
reverses_id|Сторнируемое начисление|R:accounting_entries~
dedupe_key|Ключ факта и правила|S!~
''','network_id+dedupe_key','Управленческий учёт, не обещание регламентированного бухучёта / Активный набор расчёта задаётся явно; версии не суммируются')

add('Продукты клиента','client_products','Проданные абонементы и сертификаты','command',4,'3.7; 4.3','''
client_id|Клиент|R:clients!
sale_item_id|Строка продажи|R:sale_items!
template_id|Шаблон|R:product_templates!
kind|Вид|SEL:product!
name_snapshot|Название при продаже|S!
code|Номер продукта или сертификата|S!
issued_at|Выдан|T!
expires_at|Действует до|T
allowed_branch_ids|Филиалы использования|RS:branches
configuration_snapshot_json|Состав и условия продажи|J!~
state|Состояние|SEL:product_state~
operation_id|Операция выдачи|R:business_operations!~
''','network_id+code;sale_item_id','Снимок проданного продукта независим от текущего шаблона')
add('Продукты клиента','client_product_units','Остатки по услугам и номиналу','command',4,'3.7; 4.3','''
client_product_id|Продукт|R:client_products!
unit_kind|Единица|SEL:unit!
service_id|Услуга|R:services
issued_quantity|Процедур выдано|Q~
remaining_quantity|Процедур осталось|Q~
issued_minor|Номинал выдан|M~
remaining_minor|Номинал остался|M~
allocated_revenue_minor|Цена продажи, отнесённая на услугу|M~
''','','Остатки из product_movements / Деньги и процедуры не смешиваются / Цена продажи распределяется без потери копеек')
add('Продукты клиента','product_movements','История изменения остатков','command',4,'3.7; 4.3','''
unit_id|Остаток продукта|R:client_product_units!~
kind|Действие|SEL:product_movement!~
quantity|Процедуры|Q~
amount_minor|Номинал|M~
visit_item_id|Позиция визита|R:visit_items~
service_delivery_id|Оказание|R:service_deliveries~
refund_item_id|Возврат|R:refund_items~
occurred_at|Время|T!~
reverses_id|Обратное движение|R:product_movements~
operation_id|Операция|R:business_operations!~
''','','Списание и факт оказания в одной транзакции / Нельзя уйти в отрицательный остаток / Повтор команды не списывает снова')

add('Правила бизнеса','sales_policies','Правила продажи и долга','config',4,'Уточнения пользователя; 4.2; 4.3','''
name|Название|S!
block_new_sale_on_network_debt|Блокировать новые продажи при долге|B^|Требование пользователя: включено; выключение только новой согласованной политикой.
debt_basis|Основание блокировки|SEL:debt_basis^
debt_threshold_minor|Допустимый порог|M^|Предлагается ноль; боевое значение пока не выбрано.
repayment_branch_mode|Где погашать долг|SEL:repayment_branch^
allocation_order_json|Порядок зачёта оплат и аванса|J^|Сначала существующие обязательства; сроки и детерминированный порядок.
allow_new_advance_with_debt|Новый аванс при долге|B^|Предлагается запретить пополнение вместо погашения существующего долга.
existing_product_with_debt_json|Купленные процедуры при долге|J^|Отдельная политика, не выводится из запрета новой продажи.
installment_rules_json|Правила внутренних рассрочек|J^
override_roles_json|Роли для исключений|J^|Пустой список означает отсутствие исключений; каждое исключение с причиной.
''','network_id+policy_key+version','Глобальная политика сети / Погашение долга не блокируется как новая продажа / Существующий долг проверяется до нового обязательства',True)
add('Правила бизнеса','accounting_policies','Правила продаж, выручки и возврата','config',4,'Уточнения пользователя; 4.8; 4.12','''
name|Название|S!
recognition_basis|Момент признания выручки|SEL:recognition^
sold_metric_rule_json|Что входит в показатель Продано|J^|Обязательство продажи неизменно; отображаемая метрика имеет явную формулу и название.
package_allocation|Распределение цены пакета|SEL:allocation^
refund_rules_json|Правила возврата и сторно|J^
expiry_treatment|Неиспользованный остаток при истечении|SEL:expiry^
expense_recognition_json|Признание и распределение расходов|J^
branch_recognition_json|Филиал выручки и взаиморасчёты|J^|Продажа, оказание и получение денег сохраняются отдельными измерениями.
rounding_json|Округление|J^|Целые копейки; детерминированное распределение остатка.
closed_period_rules_json|Закрытые периоды|J^
''','network_id+policy_key+version','Дата фактического ДДС не подменяется настройкой признания / Изменения истории через предварительный расчёт и отдельное утверждение',True)
add('Правила бизнеса','attribution_policies','Правила атрибуции','config',6,'Уточнения пользователя; 4.8','''
name|Название|S!
method|Модель|SEL:attribution^
lookback_days|Окно касаний дней|N
eligible_touchpoints_json|Допустимые касания|J^
direct_treatment|Прямые обращения|SEL:direct^
unknown_treatment_json|Неизвестный источник|J^
weights_json|Распределение долей|J|Для weighted_touches; первая поставка — два отдельных представления.
refund_treatment_json|Связь возврата с исходной атрибуцией|J^
''','network_id+policy_key+version','Одна сумма на модель и исходный факт / Сумма долей 10000 / Представления первого источника и продажи не складываются',True)

add('Аналитика','attribution_entries','Распределение фактов по источникам','derived',6,'4.8','''
policy_id|Модель и версия|R:attribution_policies!~
source_entity|Вид факта|S!~
source_record_id|Исходный ID|S!~
client_id|Клиент|R:clients~
channel_id|Источник|R:channels!~
weight_bps|Доля|P!~
amount_minor|Сумма|M~
branch_id|Филиал факта|R:branches~
occurred_at|Дата факта|T!~
visit_ordinal|Номер оказанного визита по сети|N~
is_repeat_sale|Повторная продажа|B~
calculation_run_id|Расчёт|R:calculation_runs!~
''','policy_id+source_entity+source_record_id+channel_id+calculation_run_id','Сумма распределения равна исходному факту / Долг наследует атрибуцию соответствующего обязательства')
add('Аналитика','analytics_metrics','Определения показателей','config',6,'4.8','''
code|Код показателя|S!
name|Название|S!
basis|База|SEL:metric_basis!
period_basis|Период|SEL:period!
formula_json|Формула|J!|Разрешённые показатели и операции, без произвольного SQL/JS.
dimensions_json|Доступные разрезы|J!
zero_denominator_json|Нулевой знаменатель|J!|Не определено при отсутствии базы; не выдавать бесконечность за ROI.
required_data_json|Необходимые данные|J!
format_json|Формат значения|J
active|Включён|B!
''','network_id+code','Название отражает базу: выручка минус реклама не называется полной прибылью')
add('Аналитика','calculation_runs','Версии расчётов','technical',6,'4.8; 4.12','''
kind|Тип|SEL:calculation!
state|Состояние|SEL:run!
period_from|С|D!
period_to|По|D!
scope_json|Сеть, филиалы, источники|J!
policy_versions_json|Зафиксированные версии правил|J!
source_watermark|Срез исходных данных|S!
started_at|Начало|T
finished_at|Окончание|T
result_summary_json|Итоги и расхождения|J
supersedes_id|Заменяемый расчёт|R:calculation_runs
activated_at|Принят как текущий|T
approved_by|Утвердил|U
error_code|Код ошибки|S
''','','Новые расчёты до активации не меняют действующие отчёты / Воспроизводимость по входному срезу и версиям')

add('Мотивация','motivation_schemes','Схемы мотивации','config',6,'4.12','''
name|Название|S!
specialization|Специализация|SEL:specialization
currency|Валюта|S^
rounding_json|Округление|J^
refund_adjustment_json|Корректировки при возврате|J^
test_cases_json|Примеры расчёта|J^|Входные факты и согласованные ожидаемые суммы.
''','network_id+policy_key+version','После публикации содержание неизменно / Формулы и все компоненты публикуются вместе',True)
add('Мотивация','motivation_components','Компоненты начислений','config',6,'4.12','''
scheme_id|Версия схемы|R:motivation_schemes!
code|Код компонента|S!
name|Название|S!
basis|База|SEL:motivation_basis!
calculation|Способ расчёта|SEL:formula!
rate_minor|Ставка|M
rate_bps|Процент|P
thresholds_json|Пороги и суммы|J
expression_json|Формула|J|Безопасное дерево операций и разрешённых переменных.
eligibility_json|Условия включения|J!
credit_employee_rule_json|Кому относится результат|J!|Продавец, мастер или ответственный; правила разделения результата.
floor_minor|Минимум|M
cap_minor|Максимум|M
sort_order|Порядок|N!
''','scheme_id+code','Поля зависят от способа расчёта / Нельзя менять компонент опубликованной схемы')
add('Мотивация','employee_motivation','Назначение схем сотрудникам','config',6,'3.2; 4.12','''
employee_id|Сотрудник|R:employees!
scheme_id|Схема и версия|R:motivation_schemes!
branch_id|Филиал|R:branches
valid_from|С даты|D!
valid_to|До даты|D
individual_parameters_json|Индивидуальные ставки|J!|Только параметры, предусмотренные схемой.
''','','Однозначная применимая схема на сотрудника, филиал и дату / Назначение только опубликованной версии')
add('Мотивация','employee_targets','Планы сотрудников','config',6,'4.12','''
employee_id|Сотрудник|R:employees!
branch_id|Филиал|R:branches
metric_code|Показатель плана|S!
period_from|С|D!
period_to|По|D!
target_quantity|План количественный|Q
target_minor|План денежный|M
approved_by|Утвердил|U
''','employee_id+branch_id+metric_code+period_from+period_to','Ровно один вид значения согласно показателю')
add('Мотивация','attendance_records','Фактически отработанные часы и смены','command',6,'4.12','''
employee_id|Сотрудник|R:employees!
branch_id|Филиал|R:branches!
work_date|Дата|D!
hours|Отработано часов|Q!
shifts|Отработано смен|Q!
source_json|Основание табеля|J!
approved_by|Подтвердил|U
operation_id|Операция|R:business_operations!~
''','','Плановый график не принимается автоматически за фактически отработанное время')
add('Мотивация','payroll_periods','Периоды зарплаты','command',6,'4.12','''
period_from|Начало|D!
period_to|Окончание|D!
state|Состояние|SEL:payroll!
active_run_id|Утверждённый расчёт|R:payroll_runs
approved_by|Утвердил|U
closed_at|Закрыт|T
''','network_id+period_from+period_to','Закрытый период не пересчитывается незаметно; исправление отдельным расчётом')
add('Мотивация','payroll_runs','Расчёты зарплаты','technical',6,'4.12','''
period_id|Период|R:payroll_periods!
state|Состояние|SEL:run!
policy_versions_json|Версии схем|J!
source_watermark|Срез фактов|S!
started_at|Начат|T
finished_at|Завершён|T
total_minor|Итого|M~
supersedes_id|Предыдущий расчёт|R:payroll_runs
error_code|Ошибка|S
''','','Нельзя смешать строки разных расчётов периода')
add('Мотивация','payroll_lines','Расшифровка начислений','derived',6,'4.12','''
payroll_run_id|Расчёт|R:payroll_runs!~
employee_id|Сотрудник|R:employees!~
branch_id|Филиал|R:branches~
component_id|Компонент|R:motivation_components!~
source_entity|Тип факта|S~
source_record_id|Исходная запись|S~
base_quantity|Количество|Q~
base_minor|Денежная база|M~
parameters_snapshot_json|Ставки и формула|J!~
amount_minor|Начислено|M!~
adjusts_line_id|Корректируемая строка|R:payroll_lines~
''','','Каждая сумма объяснима до факта или фиксированного компонента / Выплата ЗП отдельным движением денег')

add('Интеграции','providers','Провайдеры интеграций','config',5,'5','''
code|Код|S!
name|Название|S!
kind|Назначение|SEL:provider!
adapter_key|Адаптер|S!|Из зарегистрированного серверного реестра.
capabilities_json|Возможности и каналы|J!
active|Доступен|B!
''','network_id+code','Новый поставщик с иным API требует адаптера; смена реквизитов — настройка')
add('Интеграции','integration_connections','Подключения провайдеров','config',5,'5','''
name|Название|S!
provider_id|Провайдер|R:providers!
branch_ids|Филиалы|RS:branches
external_account_id|Внешний аккаунт|S!
channel_codes_json|Каналы|J|Telegram сейчас; Max после проверки поддержки провайдером.
settings_json|Несекретные настройки|J!
secret_ref|Ссылка на секрет|S!|Секрет в серверном хранилище; не токен в записи Compose.
enabled|Включено|B!
last_checked_at|Последняя проверка|T~
last_status_json|Проверенное состояние|J~
''','provider_id+external_account_id','Проверка подключения не считается проверкой доставки сообщения или оплаты')
add('Интеграции','communication_threads','Диалоги','command',5,'3.11; 4.10','''
client_id|Клиент|R:clients!
connection_id|Подключение|R:integration_connections!
channel_code|Канал переписки|S!
external_thread_id|Внешний диалог|S!
assigned_employee_id|Ответственный|R:employees
last_message_at|Последнее сообщение|T~
''','connection_id+external_thread_id','История принадлежит компании и клиенту, смена ответственного её не переносит')
add('Интеграции','messages','Сообщения','command',5,'3.11; 4.10','''
thread_id|Диалог|R:communication_threads!
client_id|Клиент|R:clients!
employee_id|Сотрудник|R:employees
direction|Направление|SEL:direction!
text|Текст|TXT
attachments|Вложения|FS
external_attachments_json|Внешние вложения|J|Срок действия ссылок и права учитываются адаптером.
occurred_at|Дата|T!
provider_message_id|Внешний ID|S
state|Статус доставки|SEL:message!
sent_at|Отправлено|T
delivered_at|Доставлено|T
read_at|Прочитано|T
failure_code|Ошибка|S
integration_event_id|Событие интеграции|R:integration_events
operation_id|Операция отправки|R:business_operations
''','thread_id+provider_message_id','Текст или вложение / Успех API не равен delivered или read')
add('Интеграции','calls','Звонки','command',5,'3.10; 4.9','''
branch_id|Филиал|R:branches~|Область звонка определяется связанной сделкой или явно подтверждённой маршрутизацией. Может отсутствовать у звонка всей сети.
connection_id|Телефония|R:integration_connections!
external_call_id|Внешний ID|S!
client_id|Клиент|R:clients
lead_id|Заявка|R:leads
employee_id|Сотрудник|R:employees
direction|Направление|SEL:direction!
phone_raw|Номер исходный|S|Может отсутствовать у скрытого номера; тогда автоматический поиск клиента невозможен.
phone_normalized|Номер нормализованный|S~
started_at|Начало|T!
duration_seconds|Длительность|N
recording_file|Запись файл|F
recording_url|Запись ссылка|S
provider_result|Результат провайдера|S
business_result|Результат работы|S
operation_id|Операция|R:business_operations
''','connection_id+external_call_id','Дубликат webhook не создаёт второй звонок или заявку')
add('Интеграции','call_analyses','Разборы звонков','command',8,'4.11','''
call_id|Звонок|R:calls!
connection_id|2Б Звонки|R:integration_connections!
external_analysis_id|Внешний ID|S!
state|Состояние|SEL:run!
transcript_json|Транскрипт по ролям|J
script_version|Версия скрипта оценки|S
scores_json|Оценки этапов|J
booking_outcome|Вывод о записи|S|Вывод сервиса; отдельно от проверенного факта визита.
summary|Разбор|TXT
analyzed_at|Дата|T
error_code|Ошибка|S
''','connection_id+external_analysis_id','Последний функциональный модуль; зависит от доступности 2Б Звонки ↔ SipOut')
add('Интеграции','message_templates','Шаблоны сообщений','config',5,'4.4; 4.6; 4.10','''
code|Код|S!
name|Название|S!
channel_codes_json|Каналы|J!
text|Текст шаблона|TXT!
allowed_variables_json|Переменные|J!
active|Включён|B!
''','network_id+code','Только разрешённые переменные; предпросмотр до публикации')
add('Интеграции','payment_intents','Ссылки и запросы онлайн-оплаты','command',5,'4.6; 5','''
client_id|Клиент|R:clients!
sale_id|Продажа|R:sales
visit_id|Визит|R:visits
connection_id|ЮKassa|R:integration_connections!
purpose|Назначение|SEL:purpose!
amount_minor|Сумма|M!
currency|Валюта|S!
state|Состояние|SEL:payment_intent!
provider_payment_id|Платёж провайдера|S
confirmation_url|Ссылка оплаты|S
expires_at|Истекает|T
reservation_id|Бронь до оплаты|R:reservations
money_movement_id|Подтверждённое поступление|R:money_movements
operation_id|Создание запроса|R:business_operations!~
''','connection_id+provider_payment_id','Возврат браузера не подтверждает оплату / Поздняя оплата после истечения брони не создаёт запись поверх занятого времени')

add('Автоматизация и контроль','automation_rules','Правила подсказок и категорий','config',2,'4.4','''
name|Название|S!
kind|Тип правила|SEL:automation!
branch_ids|Филиалы|RS:branches
conditions_json|Условия и пороги|J^
schedule_json|Расписание проверки|J^
action_codes_json|Действия|J^
category_id|Категория|R:client_categories
template_id|Шаблон сообщения|R:message_templates
cooldown_minutes|Пауза повторов|N^
assignment_json|Назначение ответственного|J^
''','network_id+policy_key+version','Редактор условий и действий из разрешённого набора / Повтор проверки не размножает задачи',True)
add('Автоматизация и контроль','scheduled_actions','Отложенные действия','technical',2,'4.4; 4.6','''
action_code|Действие|S!
entity_kind|Область|S!
record_id|Запись|S!
due_at|Запуск не раньше|T!
payload_json|Параметры|J!
state|Состояние|SEL:job!
dedupe_key|Ключ|S!
attempts|Попытки|N!
lease_owner|Исполнитель|S
lease_until|Аренда до|T
last_error_code|Ошибка|S
result_json|Результат|J
rule_version_id|Правило|R:automation_rules
''','network_id+dedupe_key','Переживает перезапуск / Диспетчер запускает новый короткий workflow / Неизвестный внешний эффект сверяется перед повтором')
add('Автоматизация и контроль','business_operations','Реестр бизнес-операций','technical',1,'3.13; 6','''
command_code|Команда|S!
idempotency_key|Ключ повтора|S!
request_hash|Хеш входа|S!
actor_id|Подтверждённый пользователь|U!
branch_scope_json|Проверенный охват|J!
state|Состояние|SEL:operation!
expected_revision|Ожидаемая версия записи|N
policy_versions_json|Использованные правила|J!
accepted_at|Принята|T!
finished_at|Завершена|T
result_json|Результат|J
error_code|Ошибка|S
correlation_id|Трассировка|S!
''','network_id+command_code+idempotency_key','Тот же ключ и другой вход — конфликт / Actor из доверенной аутентификации / Результат коммита в одной транзакции с фактами')
add('Автоматизация и контроль','integration_events','Входящие и исходящие события','technical',5,'5','''
connection_id|Подключение|R:integration_connections!
direction|Направление|SEL:direction!
event_kind|Тип|S!
external_event_id|ID поставщика|S
dedupe_key|Ключ|S!
payload_json|Полезные данные|J!|Токены, заголовки авторизации и лишние персональные данные не сохраняются.
received_at|Получено или создано|T!
state|Состояние|SEL:job!
attempts|Попытки|N!
next_attempt_at|Следующая попытка|T
lease_until|Аренда до|T
operation_id|Бизнес-операция|R:business_operations
result_json|Результат обработки|J
error_code|Ошибка|S
''','connection_id+direction+dedupe_key','Вход проверяется по механизму поставщика / Outbox создаётся в транзакции с фактом / Без обещания exactly-once у внешних API')
add('Автоматизация и контроль','external_ids','Сопоставление внешних ID','technical',7,'4.13; 5','''
source_system|Система|S!
source_tenant|Аккаунт или филиал источника|S!
entity_kind|Сущность|S!
external_id|Исходный ID|S!
target_module|Целевой модуль|S!
target_record_id|Целевой ID|S!
import_run_id|Импорт|R:import_runs
''','network_id+source_system+source_tenant+entity_kind+external_id','ID клиента разных филиалов исходной системы не считаются одним пространством')
add('Автоматизация и контроль','import_runs','Пакеты миграции','technical',7,'4.13','''
source_system|Система|S!
source_files|Исходные выгрузки|FS!
source_checksums_json|Хеши файлов|J!
mapping_version|Версия сопоставления|S!
mode|Режим|S!|preview или apply.
state|Состояние|SEL:run!
counts_json|Числа и суммы|J
issues_json|Конфликты и пропуски|J
backup_reference|Резервная копия|S
approved_by|Разрешил применение|U
started_at|Начало|T
finished_at|Окончание|T
''','','Предпросмотр до записи / Повторяемые порции и сверка итогов / Область отката только этого импорта')
add('Автоматизация и контроль','duplicate_cases','Кандидаты на объединение','command',2,'4.5','''
client_ids|Кандидаты|RS:clients!
match_reasons_json|Основания сходства|J!
state|Решение|SEL:duplicate!
canonical_client_id|Основной клиент|R:clients
field_resolution_json|Выбор конфликтующих значений|J
reviewed_by|Проверил|U
reviewed_at|Проверено|T
operation_id|Операция объединения|R:business_operations
''','','Совпадение ФИО не разрешает автосклейку / Ссылки и итоговые суммы сохраняются / Старые ID продолжают разрешаться')
add('Автоматизация и контроль','audit_events','Бизнес-аудит','technical',1,'3.13','''
actor_id|Кто|U!
entity_kind|Сущность|S!
record_id|ID|S!
action_code|Действие|S!
occurred_at|Время|T!
before_json|Было|J
after_json|Стало|J
reason|Причина|TXT
operation_id|Операция|R:business_operations
correlation_id|Трассировка|S!
source_system|Источник изменения|S!
''','','Записи только на добавление / Фильтрация чувствительных полей при просмотре / Не полагаться на автоматический аудит Corteza при прямых SQL-командах')

add('React и публикация','ui_views','Представления React','config',2,'4.1; 6','''
code|Код|S!
name|Название|S!
module_handle|Модуль|S!
kind|Вид|SEL:view!
component_key|Компонент React|S!
columns_json|Колонки|J
filters_json|Фильтры|J
sort_json|Сортировка|J
layout_json|Группы полей|J
allowed_role_ids_json|Роли показа|J!
active|Включено|B!
''','network_id+code','Собственная конфигурация React; штатные Corteza page layouts автоматически в React не превращаются')
add('React и публикация','ui_fields','Отображение полей React','config',2,'6','''
view_id|Представление|R:ui_views!
field_name|Поле|S!
component_key|Компонент|S!
label|Подпись|S!
sort_order|Порядок|N!
visible_when_json|Условие видимости|J
readonly_when_json|Условие запрета редактирования|J
format_json|Формат|J
''','view_id+field_name','UI-условия не заменяют серверные права и проверки / Без поясняющих подзаголовков по умолчанию')
add('React и публикация','ui_actions','Действия React','config',2,'4.1; 6','''
code|Код|S!
name|Кнопка|S!
view_id|Представление|R:ui_views!
kind|Тип|SEL:action!
target_key|Workflow или команда|S!
input_schema_json|Контракт ввода|J!
allowed_role_ids_json|Роли|J!
visible_when_json|Условие показа|J
requires_reason|Требуется причина|B!
''','network_id+code','Сервер заново проверяет доступ / Критические команды всегда с ключом повтора и версией записи')
add('React и публикация','config_releases','Выпуски конфигурации','technical',1,'6','''
version|Версия|S!
state|Состояние|SEL:release!
artifact_manifest_json|Состав выпуска|J!
dependencies_json|Зависимости модулей и workflows|J!
checksums_json|Хеши|J!
validation_report_json|Проверки и примеры|J
approved_by|Утвердил|U
applied_at|Применено|T
previous_release_id|Предыдущая версия|R:config_releases
rollback_notes|План возврата конфигурации|TXT
''','network_id+version','Откат настройки не отменяет уже совершённые бизнес-операции')

WORKFLOWS = []
def wf(code, title, phase, trigger, roles, steps, modules, result, failure):
    WORKFLOWS.append(dict(code=code,handle='epilaniya_'+code.lower().replace('-','_'),title=title,phase=phase,trigger=trigger,roles=roles.split(';'),steps=steps.split(' / '),modules=modules.split(','),result=result,failure=failure))

wf('WF-01','Создать или обновить клиента',1,'Форма клиента; подтверждённый входящий контакт','Администратор;Колл-центр;Управляющая',
   'Проверить права и нормализовать контакты / Найти совпадения по сети / Предложить существующую карточку или создать новую с ключом операции / Сохранить подтверждённый первый источник и аудит',
   'clients,client_contacts,duplicate_cases,touchpoints,audit_events','Единая карточка, контакты и основания источника','Совпадение или неопределённость не означает автоматическое объединение; конкурентное создание сериализуется по нормализованному контакту.')
wf('WF-02','Принять заявку',2,'Форма администратора; именованная ссылка; входящая интеграция','Администратор;Колл-центр;Интеграция',
   'Проверить и нормализовать источник / Разрешить клиента через WF-01 / Сохранить касание и заявку / Назначить начальный этап и ответственного / Создать действие следующего контакта',
   'clients,leads,touchpoints,booking_links,sales_tasks','Заявка в настраиваемой воронке','Ключ внешнего события не создаёт вторую заявку при повторе; отсутствие источника сохраняется явно.')
wf('WF-03','Изменить этап заявки',2,'Действие или перетаскивание в React','Колл-центр;Администратор;Управляющая',
   'Загрузить текущий этап и версию записи / Проверить разрешённый переход и условия / Запросить причину отказа при необходимости / Применить переход / Записать историю и идемпотентно создать следующие задачи',
   'leads,lifecycle_states,lifecycle_transitions,decline_reasons,sales_tasks,audit_events','Новый этап, причина и история','Устаревшая версия возвращает конфликт; произвольное изменение stage_id через Compose API запрещено.')
wf('WF-04','Создать запись',3,'Карточка визита; подтверждённый онлайн-запрос','Администратор;Онлайн-запись',
   'Разрешить услуги, цены и версию правил / Проверить цель записи и необходимые правила допуска / Вызвать атомарную команду создания визита, позиций и брони / Запланировать подтверждение и напоминание',
   'visits,visit_items,reservations,booking_policies,scheduled_actions,business_operations','Визит с занятыми интервалами сотрудника и аппарата','Конкуренция проверяется в БД; при конфликте не остаются частичный визит или бронь. Публичный запрос не раскрывает баланс клиента.')
wf('WF-05','Перенести или отменить запись',3,'Действие в карточке; разрешённая ссылка клиента','Администратор;Онлайн-запись',
   'Проверить пользователя, версию и сроки переноса / Рассчитать новые интервалы либо освобождение / Выполнить одну транзакцию смены записи и броней / Отменить старые задания и создать актуальные / Отдельно определить действие с оплатой или продуктом',
   'visits,visit_items,reservations,scheduled_actions,audit_events','Согласованные запись, ресурсы и напоминания','Отмена записи сама по себе не означает возврат денег. Списание уже оказанной услуги исправляется отдельной командой.')
wf('WF-06','Изменить состояние и завершить визит',3,'Действие в карточке визита','Администратор;Мастер',
   'Проверить переход и право сотрудника / Проверить допустимость оказания по купленному продукту / Для завершения атомарно сохранить оказанные услуги и расход процедур / Обновить состояние и связанные задачи / Идемпотентно запустить пересчёт показателей',
   'visits,lifecycle_transitions,service_deliveries,product_movements,client_metrics','Состояние визита и подтверждённое оказание','Финансовые эффекты подключаются на этапе 4. Повтор завершения не создаёт второй факт; состояние Оплачен отображается только по фактам платежей.')
wf('WF-07','Создать серию визитов',3,'Форма повторения записи','Администратор',
   'Раскрыть правило повторения на ограниченный горизонт / Проверить все интервалы / Показать конфликты и выбранный способ обработки / Подтвердить командой серию и согласованные записи / Создать напоминания',
   'booking_series,visits,visit_items,reservations,scheduled_actions','Серия с понятным результатом по каждой дате','Способ целиком или с пропусками выбирается явно. При целиком ошибка любого интервала откатывает весь пакет.')
wf('WF-08','Провести продажу, абонемент или рассрочку',4,'Подтверждение продажи в React','Администратор;Управляющая',
   'Выбрать опубликованные правила на дату операции / Проверить позиции, скидки, состав и график / Внутри транзакции заблокировать конкурентное изменение расчётов клиента и проверить старый долг по всей сети / Сохранить продажу, обязательства и права продукта со снимками / Зачесть допустимый существующий аванс / Записать результат операции и события',
   'sales,sale_items,receivables,installment_plans,client_products,client_product_units,product_movements,payment_allocations,business_operations','Продажа, график и выданный продукт полностью согласованы','Запрет по любому остатку или по просрочке берётся из политики. Будущий долг этой новой рассрочки не проверяется как старый долг до её создания.')
wf('WF-09','Принять оплату или погасить долг',4,'Приём денег; подтверждённое событие платёжного провайдера','Администратор;Финансист;Интеграция',
   'Проверить назначение, кассу, валюту и политику филиала погашения / Заблокировать расчёты клиента / Провести движение и разнести оплату по обязательствам в одной транзакции / Сохранить остаток свободного аванса после допустимых зачётов / Запустить обновление показателей',
   'money_movements,payment_allocations,receivables,cash_accounts,client_metrics','Один приход денег и прослеживаемое погашение','Повтор webhook или кнопки не удваивает приход. Погашение не запрещается правилом запрета новой продажи. Сумма зачётов не превышает приход и доступные обязательства.')
wf('WF-10','Исправить или завершить срок продукта',4,'Действие с причиной; задание истечения срока','Управляющая;Финансист;Система',
   'Проверить полномочия, состояние и применимую версию правил / Рассчитать возврат, аннулирование или истечение прав / Атомарно добавить обратные или завершающие движения / Создать основания для учёта и аудита',
   'client_products,client_product_units,product_movements,accounting_entries,audit_events','История остатков сохранена','Истечение срока не превращается в выручку без выбранной опубликованной политики; проведённое движение не редактируется.')
wf('WF-11','Оформить возврат',4,'Форма возврата с предпросмотром','Управляющая;Финансист',
   'Загрузить продажу, оплаты, оказание и остатки / Рассчитать допустимое снятие обязательств, прав и возврат денег / Получить предусмотренное ролью утверждение / Атомарно зарегистрировать внутренние эффекты и запрос внешнего возврата при необходимости / Подтвердить фактическую выдачу по кассе или ответу провайдера / Создать сторно учёта и корректировку мотивации по правилам',
   'refunds,refund_items,money_movements,payment_allocations,product_movements,receivables,integration_events','Отдельно видны отменённый долг и реально возвращённые деньги','Транзакция БД не охватывает ЮKassa. Неизвестный ответ сверяется; повтор запрещён до выяснения. Возврат не выше доступной суммы.')
wf('WF-12','Обновить показатели клиента',4,'Завершение продажи, оплаты, возврата, визита или объединения','Система',
   'Зафиксировать согласованный срез фактов / Пересчитать продано, оплачено, обязательства, сроки и аванс / Построить сетевой и филиальные разрезы / Проверить равенство итогов / Опубликовать проекцию с data_as_of',
   'client_metrics,client_branch_metrics,sales,receivables,payment_allocations','Актуальная карточка сети и филиалов','Проекция восстанавливается из фактов; ошибка пересчёта не меняет первичные операции. Решение о продаже не принимается по устаревшему кешу.')
wf('WF-13','Пересчитать категории и подсказки',2,'Расписание; изменение клиентских показателей','Система',
   'Загрузить опубликованные пороги / Выбрать клиентов в разрешённом охвате / Обновить автоматические категории / Создать или закрыть подсказки и задачи / Учесть паузу повторов',
   'automation_rules,client_category_links,sales_tasks,client_metrics','Потеряшки, остатки продуктов, должники, неподтверждённые записи','На этапе 2 базовая инфраструктура, финансовые условия после этапа 4. Ручные категории сохраняются, одинаковые подсказки не размножаются.')
wf('WF-14','Запланировать уведомление',3,'Запись; перенос; правило подсказки','Система',
   'Определить локальное время филиала и действующее правило / Проверить цель, шаблон и доступный канал / Создать устойчивое задание с ключом / Отменить утратившие смысл задания',
   'scheduled_actions,message_templates,automation_rules,visits','Отложенная работа хранится в БД','Не держать workflow в многодневном ожидании; изменение визита отменяет старое задание.')
wf('WF-15','Выполнить отложенное действие',5,'Диспетчер наступивших scheduled_actions','Система',
   'Взять задание с ограниченной арендой / Заново проверить актуальность и права исполнения / Запустить новый короткий workflow / Сохранить результат или следующую попытку / При неизвестном внешнем результате отправить на сверку',
   'scheduled_actions,business_operations,integration_events,messages','Выполненное, отменённое или объяснимо ошибочное задание','Проверить новым процессом после остановки сервера; аренда, дедупликация и сверка внешних эффектов обязательны.')
wf('WF-16','Нормализовать или исправить источник',2,'Входящий источник; отдельное исправление оператором','Администратор;Колл-центр;Управляющая;Интеграция',
   'Сохранить исходное значение и применить mapping / Зафиксировать касание / Заполнить первый источник только при отсутствии подтверждённого значения / Для исправления потребовать причину и показать влияние на аналитику / Запустить выбранный пересчёт',
   'channels,source_aliases,touchpoints,clients,audit_events','Чистый справочник при сохранении исходных сведений','Поздний источник не перезаписывает первый; объединение клиентов не выбирает его случайным порядком строк.')
wf('WF-17','Принять событие интеграции',5,'Webhook SipOut, Wazzup, ЮKassa или 2Б Звонки','Интеграция',
   'Проверить подлинность по контракту поставщика / Сохранить inbox с ключом / Нормализовать событие адаптером / Выполнить соответствующую команду или workflow / Записать подтверждённый результат и необходимые исходящие события',
   'integration_events,business_operations,integration_connections','Повторяемая обработка внешних событий','Дубликаты и события не по порядку учитываются; событие оплаты проверяет сумму, валюту, назначение и актуальность заказа.')
wf('WF-18','Отправить сообщение или начать звонок',5,'Действие сотрудника; подтверждённое автоматическое задание','Администратор;Колл-центр;Система',
   'Проверить доступ к клиенту, получателя и канал / Для сообщения подготовить разрешённый шаблон или введённый текст / Зарегистрировать исходящее действие / Вызвать адаптер поставщика / Обновлять статусы по последующим событиям',
   'messages,calls,communication_threads,integration_events,business_operations','Коммуникация в единой истории клиента','API accepted, отправка, доставка и прочтение имеют разные состояния. Повтор с неизвестным эффектом требует сверки.')
wf('WF-19','Создать ссылку оплаты',5,'Действие оплаты или предоплаты','Администратор;Онлайн-запись',
   'Проверить правила продажи или погашения и сумму / Зафиксировать назначение и временную бронь при необходимости / Создать запрос оплаты с ключом через адаптер / Сохранить URL и срок / Ожидать отдельное подтверждение платежа через WF-17 и WF-09',
   'payment_intents,visits,reservations,integration_events','Рабочая ссылка, её срок и состояние','Возвращение в браузер не проводит оплату. Поздняя оплата после утраты слота требует согласованного сценария переноса или возврата.')
wf('WF-20','Обработать звонок',5,'Нормализованное событие SipOut','Интеграция',
   'Найти звонок по внешнему ID и обновить поступившую фазу / Найти клиента по нормализованному номеру / При включённой внутренней возможности для подтверждённого входящего пропущенного SipOut от нового номера создать клиента и сделку на начальном этапе «Новая заявка» воронки primary; неоднозначный номер направить на проверку / Для исходящего звонка связать клиента и сделку только по подтверждённой исходной операции, аккаунту и ID звонка; без доказательства сохранить звонок для проверки / Не запускать автоматизации сделки, обработку аудио и исходящие действия в этом сценарии',
   'calls,clients,leads,client_contacts,scheduled_actions','Звонок, запись и заявка у клиента','Одному звонку соответствует одна запись и не более одной новой сделки. Неизвестный скрытый или неоднозначный номер направляется на проверку. Возможность по умолчанию выключена; признак пропущенного вызова у SipOut требует отдельного подтверждения до её включения.')
wf('WF-21','Получить разбор звонка',8,'Доступна запись звонка; событие готовности 2Б Звонки','Система;Интеграция',
   'Проверить наличие записи и настроенного подключения / Создать запрос анализа / Принять результат по внешнему ID / Сохранить транскрипт, оценки и версию скрипта / Показать разбор в карточке и отчёте руководителя',
   'calls,call_analyses,integration_events','Разбор связан с исходным звонком','Последний функциональный модуль. Вывод ИИ о записи не изменяет факт бронирования или явки.')
wf('WF-22','Рассчитать начисления и кабинет сотрудника',6,'Расписание; предпросмотр периода','Система;Управляющая;Финансист',
   'Зафиксировать версии схем, назначения, планы и фактический табель / Собрать данные продаж, услуг, оплат и возвратов / Вычислить компоненты разрешённым вычислителем / Сохранить расшифровку до исходных фактов / Опубликовать предварительную выработку',
   'motivation_schemes,motivation_components,employee_motivation,employee_targets,attendance_records,payroll_runs,payroll_lines','Расчёт с воспроизводимой формулой для каждого начисления','Нет опубликованной схемы или данных — явная ошибка, не нулевая зарплата. Сотруднику доступны только свои данные.')
wf('WF-23','Утвердить и закрыть зарплатный период',6,'Действие уполномоченного лица','Собственник;Финансист',
   'Показать изменения относительно предыдущего расчёта / Проверить полноту табеля и расчётов / Утвердить конкретный run / Закрыть период / При необходимости создать отдельное основание выплаты',
   'payroll_periods,payroll_runs,payroll_lines,expenses,audit_events','Неизменяемый утверждённый итог периода','Изменение старых продаж не переписывает закрытую зарплату; корректировка новым документом по политике.')
wf('WF-24','Опубликовать правила или конфигурацию',1,'Действие публикации из настроек','Собственник;Настройщик',
   'Проверить структуру, зависимости, роли и заполнение обязательных значений / Проверить отсутствие пересекающихся действующих политик / Прогнать согласованные примеры / Показать разницу и влияние / Зафиксировать неизменяемую версию и дату действия / Сохранить выпуск и аудит',
   'config_releases,sales_policies,accounting_policies,attribution_policies,motivation_schemes,booking_policies,automation_rules','Опубликованные правила с датой, автором и хешем','Общая инфраструктура на этапе 1; семейства правил подключаются по этапам. Пустые важные параметры не получают скрытых значений.')
wf('WF-25','Проверить изменение правил и пересчитать историю',6,'Предпросмотр новой политики; явное утверждение перерасчёта','Собственник;Финансист;Настройщик',
   'Зафиксировать диапазон и исходный срез / Рассчитать старую и новую версии / Показать различия по клиентам, каналам и сотрудникам / По отдельному действию активировать новый расчёт / Сохранить старые результаты для сравнения',
   'calculation_runs,accounting_entries,attribution_entries,payroll_runs,config_releases','Понятное влияние настройки до применения','Публикация правила на будущее не запускает молчаливый пересчёт закрытых периодов.')
wf('WF-26','Найти и объединить дубли',2,'Фоновая проверка; действие проверки кандидата','Управляющая;Уполномоченный администратор',
   'Собрать основания совпадения и конфликтующие поля / Показать основную карточку и последствия / Согласовать значения и первый источник / Применить перенос связей и алиасы старых ID / Сверить количества и финансовые суммы / Сохранить аудит',
   'duplicate_cases,clients,client_contacts,external_ids,audit_events','Одна основная карточка с сохранённой историей','Автоматический поиск допускается, автоматическая склейка по нечёткому сходству — нет. С финансовыми данными транзакционная реализация и сверка подключаются на этапе 4.')
wf('WF-27','Выполнить миграцию данных',7,'Загруженный пакет YClients, amoCRM, Platrum','Настройщик;Уполномоченный оператор миграции',
   'Зафиксировать файлы, хеши и mapping / Провести пробный разбор и дедупликацию / Показать пропуски, конфликты, исходные и целевые суммы / После согласования и резервной копии применить повторяемые порции / Сверить внешние ID, связи, деньги и остатки / Проверить карточки в React',
   'import_runs,external_ids,duplicate_cases,source_aliases','Отчёт о переносе с прослеживаемостью каждой исходной записи','Объём фиксируется после выгрузок. Повтор не дублирует данные, исправление ограничено конкретным пакетом.')
wf('WF-28','Сверить бизнес-инварианты',4,'Регулярная проверка; после импорта или расчёта','Система;Финансист',
   'Проверить кассы, обязательства, зачёты и остатки продукта / Сравнить сеть, филиалы, клиентов и источники в одной модели / Проверить незавершённые и неизвестные внешние операции / Сохранить отчёт и задачу по расхождению',
   'money_movements,receivables,payment_allocations,product_movements,calculation_runs,sales_tasks','Объяснимый отчёт сверки','Обнаружение расхождения не даёт права автоматически подменять исходные суммы.')
wf('WF-29','Управлять сотрудниками, ролями и доступом',1,'Назначение роли, филиала, исключения или увольнение','Собственник;Управляющая в разрешённой части;Настройщик',
   'Проверить право менять конкретный доступ / Вычислить эффективные роли и филиальный охват / Применить System membership и контекстные правила / Отозвать доступ при увольнении / Сохранить аудит',
   'employees,employee_branches,audit_events','Доступы React, API и workflows соответствуют одному решению','Лидоруб, фермер и хантер остаются специализациями. Повышение прав через параметры workflow запрещено.')
wf('WF-30','Провести расход, перемещение или выплату зарплаты',4,'Форма кассы, расхода или зарплатного периода','Администратор в разрешённой кассе;Финансист',
   'Проверить статью, кассу, сумму и обязательный рекламный источник / Для выплаты проверить право, закрытый период, активный расчёт, сотрудника и остаток начисления / Для расхода сохранить связь с начислением затрат / Для перемещения проверить обе кассы / Атомарно провести движение / Запустить обновление остатков и учёта',
   'expenses,money_movements,cash_accounts,finance_categories,payroll_periods,payroll_runs,payroll_lines','Прослеживаемый расход, выплата зарплаты либо равное перемещение касс','Повтор не дублирует выплату. Совокупные выплаты не превышают начисление. Перемещение не создаёт доход или расход сети.')
wf('WF-31','Начислить управленческую выручку и расходы',6,'Новые факты; запуск расчёта периода','Система;Финансист',
   'Зафиксировать версию учёта и исходные факты / Выбрать событие признания / Распределить цену пакета и затраты по правилам / Сформировать начисления и сторно / Проверить итог и активировать согласованный набор',
   'accounting_policies,accounting_entries,service_deliveries,sale_items,expenses,calculation_runs','Выручка и затраты без двойного учёта продажи и оказания','Распределение сохраняет сумму до копейки; ДДС всегда остаётся по фактическим деньгам.')
wf('WF-32','Рассчитать атрибуцию источников',6,'Новая продажа, оплата, оказание, долг, возврат; перерасчёт','Система',
   'Выбрать опубликованную модель и подтверждённые касания / Рассчитать отдельные представления первого источника и источника продажи / Присвоить номер визита и признак повторной покупки / Привязать возврат к исходному факту / Проверить веса и суммы по модели',
   'attribution_policies,attribution_entries,touchpoints,clients,sales,calculation_runs','Первый источник получает LTV, поздние источники видны отдельно','Два представления не складываются; одна неизвестная часть не исчезает из итогов.')
wf('WF-33','Обновить аналитику каналов',6,'Расписание; готовые учёт и атрибуция; ручной расчёт в разрешённом охвате','Система;Финансист;Управляющая;Собственник;Настройщик',
   'Выбрать определение метрики, модель и период / Свести расходы, лиды, явки, продажи, деньги и долг / Посчитать конверсии, средний чек, стоимость лида и выбранную формулу ROI / Проверить итоги разрезов / Опубликовать данные с датой актуальности и детализацией',
   'analytics_metrics,attribution_entries,accounting_entries,expenses,leads,calculation_runs','Таблица каналов и переход к исходным фактам','Нулевой знаменатель и отсутствующие затраты не маскируются нулём; периодный отчёт и когортный LTV не смешиваются.')
wf('WF-34','Скорректировать запись',7,'Ручное уточнение записи','Управляющая;Администратор;Настройщик',
   'Проверить native execute и права чтения записи YCLIENTS и связанного клиента / Проверить сеть, филиал, ревизию и причину / Изменить только разрешённые отображаемые уточнения / Сохранить аудит и идемпотентный итог',
   'legacy_visits,audit_events,business_operations','Исходная запись YCLIENTS сохранена; отображение и подтверждённая ссылка обновлены','Не создаёт активный визит, резервирование, продажу или деньги; поля источника и принадлежность записи YCLIENTS не изменяются.')
wf('WF-35','Дополнить плановый бюджет заявки amoCRM',7,'Адресное дополнение проверенных импортированных сделок','Уполномоченный оператор миграции;Настройщик',
   'Проверить native execute, сеть и филиалы / Сверить исходный CSV-вложение по SHA-256, ID, порядку и хешу каждой строки / Сравнить существующие заявки, версии и исходную принадлежность / Показать контрольный хеш предпросмотра / Атомарно сохранить только плановые суммы, аудит и идемпотентный итог',
   'leads,audit_events,business_operations','В заявках видна сумма-оценка из источника, включая явный ноль','Никакой продажи, оплаты, выручки, LTV или перехода воронки; конфликт версии или расхождение CSV отклоняют всю пачку.')
wf('WF-36','Дополнить реквизиты товаров',7,'Адресное дополнение уже импортированных товаров','Уполномоченный оператор миграции;Настройщик',
   'Проверить native execute, сеть, филиал и права на товар / Сверить точные XLS и JSON-вложения по SHA-256, ID и строке источника / Сравнить внешнее сопоставление, код, имя, цену, активность и версию карточки / Показать контрольный хеш предпросмотра и проверить резервную копию / Атомарно сохранить только десять справочных реквизитов, аудит и идемпотентный итог',
   'retail_items,import_runs,audit_events,business_operations','В товарах видны подтверждённые категории, единицы и другие справочные реквизиты источника','Не меняет цену, доступность товара, себестоимость, складские остатки или движения; любое расхождение источника и карточки отклоняет пачку.')

wf('WF-37','Перенести записи в журнал',7,'Проверенные исходные строки','Уполномоченный оператор миграции;Настройщик',
   'Проверить исходный импорт и сеть / Сверить версии и однозначные связи / Сохранить неизвестные поля пустыми / Проверить предпросмотр и резервную копию / Атомарно создать записи и позиции с аудитом и внешними сопоставлениями',
   'visits,visit_items,legacy_visits,external_ids,import_runs,audit_events,business_operations','Единый журнал записей с сохранёнными исходными фактами','Повтор не создаёт дубликатов; цены и длительности не берутся из текущего каталога, финансовые факты не выводятся из статуса.')

wf('WF-38','Перенести денежные операции',7,'Проверенный финансовый файл','Уполномоченный оператор миграции;Настройщик',
   'Повторно прочитать файл и сверить остатки / Проверить кассы, категории и однозначные имена / Проверить предпросмотр и резервную копию / Сохранить денежные операции, исходные строки и аудит',
   'money_movements,cash_accounts,finance_categories,external_ids,import_runs,audit_events,business_operations','Деньги учтены в общих кассах и отчётах','Не создаёт свободный клиентский баланс, продажи или абонементы из одного платежа; повтор не создаёт дубликатов.')

CHECKS = [
 ('AC-01','Охват и роли','Четыре филиала видны собственнику в одном журнале; администратор работает в своём, мастер видит свои записи. Те же ограничения проверены прямым API, отчётом, экспортом и вызовом workflow.'),
 ('AC-02','Индивидуальные права','Точечное разрешение или запрет пользователю применено без случайного расширения остальных прав; увольнение прекращает доступ, история автора сохраняется.'),
 ('AC-03','Конкурентная запись','Два одновременных запроса на один аппарат или мастера: ровно один успешен; нет частичных визитов. Мастер в разных филиалах также не может быть занят одновременно.'),
 ('AC-04','Мультиуслуга','Скидки сохраняют базовые и итоговые цены; суммирование длительностей меняет интервалы по выбранному правилу. Товар не добавляет длительность услуги сам по себе.'),
 ('AC-05','Перенос и повторение','Перенос освобождает старую бронь и занимает новую атомарно; серия показывает конфликты, прошлое напоминание после переноса не отправляется.'),
 ('AC-06','Рассрочка и повтор команды','Продажа 10000, приход 3000: долг 7000, независимо от количества повторов кнопки или webhook. Сумма графика 10000; проведённые деньги не дублируются.'),
 ('AC-07','Два режима запрета','При непросроченных 7000 режим any_outstanding запрещает новую продажу, overdue_only разрешает. После срока оба запрещают. Погашение старого долга разрешено; новая рассрочка не блокирует сама себя.'),
 ('AC-08','Межфилиальное погашение','Долг 7000 создан в А. Если разрешено погашение в Б, приход 7000 меняет кассу Б и гасит обязательство А. По сети долг ноль; в кассе А не возникает фиктивных денег. Если разрешён только филиал долга, операция в Б отклоняется до приёма.'),
 ('AC-09','Аванс и долг','Приоритет зачётов не оставляет одновременно доступный к зачёту свободный аванс и непогашенный старый долг. Переплата после погашения остаётся видимым авансом. Сетевой баланс и дебиторка сверяются.'),
 ('AC-10','Пакет и выручка','Пакет на 10000: продажа, оплата и две процедуры остаются разными фактами. При выбранном признании по оказанию учитывается только распределённая цена оказанных процедур; будущие посещения не создают повторную продажу.'),
 ('AC-11','Остаток и отмена','Два одновременных списания последней процедуры не делают остаток отрицательным. Повтор завершения не списывает снова. Допустимое исправление восстанавливает права отдельным движением.'),
 ('AC-12','Возврат','Частичный возврат снимает только допустимые обязательства и права, связывает фактическую выдачу денег и сторно. Итоги клиента, кассы, канала и мотивации объяснимы. Неизвестный внешний ответ не вызывает повторную выплату.'),
 ('AC-13','Дебиторка в разрезах','Для одной даты и модели сумма долга по клиентам, филиалам возникновения и источникам равна сети; неизвестный источник включён. Период продажи и остаток долга на дату имеют разную явную семантику.'),
 ('AC-14','Атрибуция повторных продаж','Первая покупка из Яндекса 5000, следующая из VK 3000: первый источник показывает Яндекс 8000, представление продажи — Яндекс 5000/VK 3000; итог сети 8000. Повторная продажа и повторный визит различаются.'),
 ('AC-15','Нормализация и дубли','Разные написания Яндекс карт объединяются mapping, исходные значения сохранены. Две похожие персоны не склеены автоматически; подтверждённое объединение сохраняет все ссылки, деньги, продукты и историю.'),
 ('AC-16','Источники и онлайн-запись','Именованная ссылка проставляет свой источник, доступные услуги и слоты настоящие. Подмена branch/client ID не раскрывает чужие данные. Конфликт слота показывает новый выбор.'),
 ('AC-17','Оплата провайдером','На тестовом контуре ЮKassa проверены сумма и валюта, повтор и перестановка webhook, успешная и отменённая оплата, возврат, истёкшая бронь. Рабочая приёмка подтверждает операцию в кабинете провайдера и CRM.'),
 ('AC-18','Устойчивость заданий','После реального завершения процесса и запуска нового напоминание не теряется. Сбой до/после записи результата и перед внешним ответом даёт понятное состояние; нет слепого повторения неизвестного действия.'),
 ('AC-19','Связь с клиентом','Реальный тестовый входящий звонок и Telegram-сообщение появились у верного клиента. Исходящее сообщение проверено у получателя; успех HTTP не объявлен доставкой. История сохраняется при смене ответственного.'),
 ('AC-20','Мотивация','Две схемы и два сотрудника: оклад, фактические часы/смены, план, процент, частичная оплата и возврат. Все согласованные примеры совпали до копейки; закрытая ЗП не изменилась после нового расчёта.'),
 ('AC-21','Публикация правил','Незаполненная политика не публикуется. Новая версия действует с выбранной даты, старые операции хранят старую версию. Пересчёт истории сначала показывает разницу.'),
 ('AC-22','Прибыль и ROI','Выбрана и видна база затрат; реклама без источника не проводится. Нельзя назвать выручку минус рекламу полной прибылью при отсутствующих остальных затратах. Периодный ROI не подменён LTV другой когорты.'),
 ('AC-23','Миграция','Пробная и повторная загрузка не дублируют клиентов и платежи. Числа, суммы, обязательства, авансы, процедуры и внешние ID сверены по всем четырём филиалам и просмотрены в React.'),
 ('AC-24','Размещение и масштаб','На согласованном сервере проверены журнал и отчёты на 20000+ клиентов и реалистичной истории визитов/платежей; зафиксированы задержки. Резервная копия восстановлена в отдельный экземпляр. Стоимость сервера проверяется до обещания бюджета.'),
 ('AC-25','Последний модуль','2Б Звонки получил реальную запись SipOut и вернул разбор, видимый в карточке и отчёте. Вывод анализа не выдан за состоявшийся визит.'),
]

SOURCES = [
 {'title':'Техническое задание Epilaniya','url':'/Users/alexlol/Downloads/Техническое задание Эпилания (1).docx','purpose':'Полный функциональный объём и исключения'},
 {'title':'Corteza: API','url':'https://docs.cortezaproject.org/corteza-docs/2024.9/integrator-guide/accessing-corteza/index.html','purpose':'Собственный frontend через API; проверка тела ошибки'},
 {'title':'Corteza: workflows','url':'https://docs.cortezaproject.org/corteza-docs/2024.9/integrator-guide/automation/workflows/index.html','purpose':'Настраиваемые процессы, права и перенос определений'},
 {'title':'Corteza: resumeAll в 2024.9.10','url':'https://github.com/cortezaproject/corteza/blob/2024.9.10/server/automation/service/session.go#L130-L149','purpose':'В проверенном исходнике восстановление активных сессий после перезапуска оставлено TODO'},
 {'title':'Corteza: операции записей из workflow','url':'https://github.com/cortezaproject/corteza/blob/2024.9.10/server/compose/automation/records_handler.go#L278-L289','purpose':'Создание и обновление отдельных записей не доказывают общую транзакцию бизнеса'},
 {'title':'Corteza: конфигурация DAL модуля','url':'https://github.com/cortezaproject/corteza/blob/2024.9.10/server/compose/types/module.go','purpose':'Сопоставление физических таблиц требуется проверить техническим прототипом'},
 {'title':'Corteza: ручное исполнение workflow API','url':'https://github.com/cortezaproject/corteza/blob/2024.9.10/server/automation/rest.yaml','purpose':'Контракт запуска workflow с шагом и входом'},
 {'title':'Google Analytics: области источников','url':'https://support.google.com/analytics/answer/11080067?hl=ru','purpose':'Разделение первого источника пользователя и источников последующих взаимодействий; наш CRM-отчёт проектируется отдельно'},
]

PHASES = [
 (0,'Технический прототип границ Corteza','Зафиксировать версию и окружение; пройти React → пользователь → workflow → транзакционная команда → DAL → чтение React. Проверить прямой API, ограничения БД, аудит и восстановление заданий после перезапуска.','Сквозной сценарий: клиент → запись → частично оплаченный абонемент → процедура → отмена. Конкуренция, повторы и чужой филиал не нарушают данные. Утверждены физическая схема, контракт авторизации и способ экспорта.'),
 (1,'Основа конфигурации','Namespace, System users/roles, сеть/город/4 филиала, сотрудники, услуги, аппараты, источники, статьи, статусы, журнал выпуска конфигурации и аудит.','Справочники редактируются; один вход React, проверенные персональные и филиальные права. Все handles и ссылки зарегистрированы, критические таблицы защищены от прямой записи.'),
 (2,'Клиенты, воронка, дубли и настройки React','Единая карточка, контакты, канбан, причины отказов, задачи, источники/ссылки, базовый редактор правил, конфигурация форм и действий.','Проход заявки с историей; первый источник сохранён; кандидат на дубль рассматривается без потери данных. Все рабочие подписи по-русски.'),
 (3,'Журнал и визиты','Сетка сети/филиала, рабочие интервалы, мастер+аппарат, мультиуслуга, скидки, изменение статуса, перенос/отмена, серии и основа виджета.','Конкурентное бронирование исключено, цены и длительности корректны; брони и напоминания следуют переносу. Полный цикл с оплатой завершается на этапе 4.'),
 (4,'Деньги, продукты, рассрочка и долги','Продажи/позиции, кассы/расходы, обязательства/зачёты, абонементы/сертификаты, оказание/остатки, возвраты, политики долга и учёта; дебиторка и финансовые подсказки.','Сходятся сеть, филиалы, клиенты и источники; оба режима запрета проверены; купленный пакет не учитывается второй продажей; повторы и возвраты безопасны.'),
 (5,'Онлайн-оплата и коммуникации','Публичный виджет с именованными ссылками, ЮKassa, SipOut, Wazzup, шаблоны, очередь уведомлений, устойчивый inbox/outbox.','Реальные тестовые звонок, сообщение и платёж прошли цепочку до CRM и получателя/кабинета поставщика. Проверены повтор, сбой, поздний callback и перезапуск.'),
 (6,'Сквозная аналитика и мотивация','Определения показателей, признание выручки/затрат, две модели представления источников, когортный LTV, формулы мотивации, табель, планы, кабинет сотрудника, закрытие периодов.','Все суммы раскрываются до факта; пример первого и повторного источника сходится; согласованные примеры ЗП совпали; изменение правила имеет предпросмотр.'),
 (7,'Миграция и сверка','Обследовать выгрузки заранее; здесь выполнить пробный и согласованный перенос YClients/amoCRM/Platrum, дедупликацию, mapping и сверку.','Числа и суммы совпадают либо каждое отличие объяснено; повтор импорта не дублирует данные, карточки и финансовые итоги проверены в React.'),
 (8,'Разбор звонков 2Б Звонки','После основных модулей подключить запрос и получение анализа, транскрипт, оценки и отчёт руководителю.','Разбор реального тестового звонка SipOut отображается у клиента; готовность внешней связки подтверждена. Это последний функциональный модуль ТЗ.'),
 (9,'Общая приёмка и размещение','Пройти все сценарии, нагрузку, восстановление резервной копии, русификацию и рабочую публикацию на сервере заказчика, передать настройки и инструкции.','Принят весь объём ТЗ; зафиксированы версия конфигурации и кода, подтверждённый серверный бюджет, мониторинг ошибок и фактическая проверка после выпуска.'),
]

MAIN = r'''# План конфигурации Epilaniya: Corteza + собственная админка React

Статус: **проект для оценки, 10 сентября 2026 года**. Настройка экземпляра Corteza, изменение существующего приложения и развёртывание в рамках этой подготовки не выполнялись.

Основание — [ТЗ Epilaniya](</Users/alexlol/Downloads/Техническое задание Эпилания (1).docx>) и уточнения: собственная админка React; существенное использование workflows; запрет новой продажи при долге сети с выбираемым основанием; настраиваемые учёт, возвраты и мотивация; первый источник с повторными продажами и видимостью последующих источников.

## 1. Для чего используем Corteza

**Corteza предлагается как платформа данных, доступа, конфигурации и исполнения процессов. Workflows используем в основной работе CRM.** React получает данные и метаданные через API и запускает разрешённые действия. Возможность своего frontend подтверждается устройством API платформы. [Документация API Corteza](https://docs.cortezaproject.org/corteza-docs/2024.9/integrator-guide/accessing-corteza/index.html).

| Часть системы | Что делаем |
|---|---|
| System Corteza | Пользователи, роли, индивидуальные исключения через управляемые роли, аутентификация, доступ к API и workflows. |
| Compose Corteza | Namespace, модули, поля, ссылки, обычное редактирование справочников и карточек, конфигурация правил. |
| Automation Corteza | Приём заявок, переходы, действия с визитом, продажи/оплаты через команды, задачи, напоминания, интеграции, запуск расчётов и публикация настроек. |
| Собственная админка React | Журнал сети, карточки клиента/визита, канбан, касса, дебиторка, коммуникации, аналитика, кабинет сотрудника, формы настроек. |
| Собственные серверные команды | Транзакции записи/оплаты/возврата/списания, защита от повторов, проверка конкурентного изменения и вычисление утверждённых формул. |
| Адаптеры поставщиков | SipOut, Wazzup, ЮKassa, 2Б Звонки. Меняют внешнее API на единый внутренний контракт. |

Платформа позволяет добавлять обычные поля, справочники, роли, этапы, пороги и варианты процессов через конфигурацию. Например, управляющая меняет порог «не был N дней», дату действия схемы мотивации или допустимый переход заявки — React использует новую опубликованную настройку. Новая формула в пределах предусмотренных операций также не требует правки кода.

Сложные специализированные экраны и новые алгоритмы потребуют разработки. Календарь с конкурентной бронью, распределение платежей, механизм формул и финансовые отчёты не возникают автоматически из нескольких Compose-модулей. Выгоду Corteza проверяем первым сквозным прототипом, до построения всей конфигурации.

## 2. Граница workflows и серверного кода

Workflow определяет последовательность: загрузить параметры → проверить условия → вызвать действие → создать задачу → отправить уведомление. Эти процессы настраиваются в Automation; штатный редактор и импорт/экспорт workflows доступны в платформе. [Workflows Corteza](https://docs.cortezaproject.org/corteza-docs/2024.9/integrator-guide/automation/workflows/index.html).

Действие «принять оплату» внутри workflow вызывает одну серверную команду. Команда проверяет пользователя, филиал и версию политики, записывает платёж, его зачёты, аудит и результат операции в одной транзакции. Иначе цепочка из отдельных Create/Update может оборваться посередине. В проверенном коде обработчики записей вызывают отдельные операции сервиса; общая транзакция бизнес-процесса из этого не следует. [Исходник обработчика записей](https://github.com/cortezaproject/corteza/blob/2024.9.10/server/compose/automation/records_handler.go#L278-L289).

```mermaid
flowchart LR
  React[Админка React] --> API[API и права Corteza]
  API --> CRUD[Справочники и карточки Compose]
  API --> WF[Workflows Corteza]
  WF --> Rules[Опубликованные правила]
  WF --> Cmd[Транзакционные команды]
  Cmd --> Facts[Единые факты в БД]
  Cmd --> Queue[События и задания]
  Queue --> WF
  Facts --> Reports[Расчёты и отчёты]
  Reports --> React
```

**Предлагаемая физическая схема:** обычные модули хранятся средствами Compose; критические факты и очереди — в выделенных таблицах той же авторитетной БД, сопоставленных с модулями через DAL. Единственный путь записи в них — зарегистрированная команда. Нативные API используются для разрешённого чтения и метаданных. Вторая независимая финансовая база не создаётся.

Эту схему необходимо доказать на этапе 0: ID, связи, ограничения таблиц, фильтрация прав, работа DAL и аудит. Само наличие настройки DAL не доказывает совместимость всех бизнес-операций. Прямой SQL не запускает автоматически native hooks, workflow-триггеры и revisions Corteza: командный модуль явно сохраняет бизнес-аудит, совместимые версии и события. Если проверка потребует другой физической схемы или изменений ядра, это отдельное архитектурное решение перед реализацией. [Конфигурация DAL в исходнике](https://github.com/cortezaproject/corteza/blob/2024.9.10/server/compose/types/module.go).

Для отложенных действий используем `scheduled_actions`, для интеграций — inbox/outbox. В проверенной версии **2024.9.10** методы восстановления активных сессий workflow после перезапуска оставлены TODO. Поэтому длительное ожидание внутри workflow не принимается за гарантию сохранности напоминаний. Диспетчер берёт сохранённое задание и запускает новый короткий workflow; неизвестный результат внешней отправки сначала сверяется. [Проверенный исходник resumeAll](https://github.com/cortezaproject/corteza/blob/2024.9.10/server/automation/service/session.go#L130-L149).

## 3. Реестр сущностей

Реестр содержит **{module_count} сущностей**; число определений полей — **{field_count}**. Включены технические и связующие записи, повторяющийся `network_id` и поля версий политик; стандартные системные поля Corteza в это число не входят. Количество относится к логической модели полного объёма ТЗ и не определяет число разделов админки или трудозатраты.

{entity_table}

Для каждой сущности в [полном справочнике](/Users/alexlol/Documents/Codex/2026-09-10/new-chat-3/outputs/02-entities-and-fields.md) указаны имя, стабильный handle, все поля, типы, обязательность, ссылки, уникальные ключи, проверки, этап и способ записи. В [blueprint JSON](/Users/alexlol/Documents/Codex/2026-09-10/new-chat-3/outputs/04-configuration-blueprint.json) тот же реестр представлен структурированно. JSON — **проектный формат, не готовый пакет нативного импорта Corteza**.

System User, Role, membership и OAuth-клиенты используются штатные. Должность и специализация продаж — поля сотрудника, а не копии ролей доступа. Модуль «Сотрудники в филиалах» хранит охват и периоды работы. Персональная схема мотивации вынесена в отдельную связь с датами действия.

## 4. Поля и связи, которые определяют корректность

| Объект | Обязательные смысловые поля и связи |
|---|---|
| Клиент | ФИО, нормализованные контакты, первый источник и его основание, скидка, категории, ответственный. Един на сеть; история посещений всех доступных филиалов связана с одной карточкой. |
| Визит | Клиент, филиал оказания, мастер, аппарат/аппараты по позициям, начало/окончание, услуги, скидки, состояние, цель записи, версия правил. |
| Позиция визита | Услуга/товар, количество, базовая цена, скидка, итоговая сумма, длительность, ссылка на строку продажи или остаток продукта. |
| Продажа | Клиент, филиал продажи, продавец, источник конкретной продажи, позиции со снимками цен и состава, дата, версии правил. |
| Обязательство | Позиция продажи, филиал возникновения, сумма, срок, график рассрочки, проведённые зачёты и отмены. |
| Движение денег | Касса, филиал получения/выдачи, сумма, фактическая дата, статья, клиент, продажа/визит/расход, внешний ID, операция. |
| Зачёт оплаты | Какое поступление, в какое обязательство, сколько, когда, какое исправление. Даёт путь до конкретной услуги и визита. |
| Продукт клиента | Купленный состав и условия, срок, филиалы использования, остатки процедур/номинала, неизменяемая история движений. |
| Оказание | Визит и позиция, клиент, мастер, филиал, услуга, количество, время. Хранится отдельно от факта продажи. |
| Возврат | Исходная продажа/позиции, причина, согласование, отменяемые обязательства и права, отдельно фактически выданные деньги. |
| Касание | Время, клиент/заявка, нормализованный и исходный источник, UTM, ссылка, тип касания, внешнее событие и основание. |
| Начисление ЗП | Сотрудник, версия схемы, компонент, исходный факт, база, ставка/формула, сумма, расчёт и период. |

Все суммы хранятся целыми копейками, проценты — базисными пунктами (`10000 = 100%`). ID передаются в React строками. Моменты времени хранятся в UTC, показываются в часовом поясе филиала; дни графиков и периодов — отдельные даты. Ссылки проверяются на принадлежность одной сети. Для количества используется фиксированная десятичная точность, для денег — целочисленная арифметика с явным округлением.

Проведённые деньги, оказание, списание и возврат не редактируются задним числом обычным PATCH. Исправление — связанная обратная операция с причиной. Вычисленные показатели доступны только на чтение; первичные факты остаются основанием пересчёта.

## 5. Что именно должно быть настраиваемым

| Группа | Что сможет менять уполномоченный пользователь | Как применяется |
|---|---|---|
| Продажа и долг | Блокировка по любому неоплаченному остатку либо только просрочке; порог; место погашения; порядок зачёта; допустимость использования ранее купленного продукта; правила рассрочки; разрешённые исключения. | Версия политики сети с датой действия; проверяется внутри команды. |
| Продано и выручка | Определение отчётного показателя «Продано»; признание выручки по продаже, оплате или оказанию; распределение цены пакета; филиал признания. | Факты сохраняются, выбранный показатель строится по версии правил. |
| Возвраты и закрытие | Расчёт стоимости использованной части; возврат денег и отмена долга; аннулирование прав; истечение продукта; корректировки закрытых периодов. | Предпросмотр результата и аудируемое действие. |
| Атрибуция | Первый источник клиента и источник конкретной продажи; допустимые касания; прямой/неизвестный источник; окно анализа. | Два отдельных представления; возможное долевое распределение — расширение модели после согласования. |
| Мотивация | Оклад, часы, смены, визиты, абонементы, оплаченные продажи, выручка, планы, пороги, проценты, ограничения, возвратные корректировки, кому относится результат. | Версии схем и назначения сотрудникам; примеры до публикации. |
| Журнал | Часы работы, шаг сетки (по ТЗ начально 30 минут), горизонт, бронь, подтверждение, отмена/перенос, длительности. | Настройки сети/филиала и ограничения ресурса. |
| Воронка | Этапы, подписи, цвета, порядок, причины отказа, переходы, роли и действия после перехода. | Проверяемый выпуск конфигурации. |
| Подсказки | N дней без визита, N процедур остатка, условия долга, неподтверждённые визиты, пауза повторов, ответственные. | Версии правил и короткие workflows. |
| Справочники и доступ | Услуги, аппараты, сотрудники, города/филиалы, категории, источники/алиасы, статьи, роли и личные исключения. | Формы настройки и System RBAC. |
| Интерфейс | Разрешённые поля, колонки, фильтры, порядок, форма онлайн-записи, кнопки действий. | Метаданные и `ui_views/ui_fields/ui_actions`; серверные права обязательны. |

Параметры, которые ты решил пока не выбирать, сохраняются **черновиками**. Их можно обсуждать и менять в плане; публикация для рабочего учёта требует выбранных значений и прошедших примеров. Конфигурируемость не означает произвольный SQL или JavaScript в поле: делаем редакторы условий, формул, ставок и порогов с разрешёнными операциями. Оператор не обязан редактировать JSON.

Версии имеют код семейства, номер, начало/окончание действия, состояние публикации, ссылку на предыдущую версию, автора, дату и хеш. На дату операции должна выбираться одна применимая версия. Данные, которые зависят от политики, сохраняют её версию; изменение правил на будущее не переписывает прошлые операции.

## 6. Как будут сходиться деньги и долги

В учёте отдельно хранятся **сумма обязательства продажи**, **оплата**, **оказание**, **выручка по выбранному правилу** и **возврат**. Изменение способа признания выручки не может списать клиенту долг. Если отчётный показатель «Продано» настроен иначе, его определение показывается отдельно от суммы обязательств, на которой строится баланс клиента.

Основные равенства:

- Сумма строк продажи = сумма продажи = сумма исходных обязательств.
- Остаток обязательства = его сумма − отменённая часть − действующие зачёты оплат.
- Оплачено нетто = поступления клиента − фактические возвраты; продано по обязательствам нетто = проведённые продажи − отменённая часть обязательств.
- Баланс клиента по ТЗ = оплачено нетто − продано по обязательствам нетто.
- Дебиторка сети = сумма оставшихся долгов клиентов = сумма долгов по филиалам возникновения = сумма долгов по источникам **в одной выбранной модели**.
- Касса = начальный остаток + реальные поступления − выдачи +/− перемещения. Перемещение не меняет сумму денег сети.

Доступный аванс сначала разносится в допускаемые политикой обязательства; не оставляем его одновременно «свободным» и доступным для погашения того же долга. Если политика запрещает приём погашения в чужом филиале, операция отклоняется до проведения. Неидентифицированные поступления до разбора не объявляются оплатой конкретного клиента.

**Пример.** Продажа в филиале А — 10000 ₽; оплачено — 3000 ₽; долг — 7000 ₽. При запрете по любому остатку новая продажа заблокирована. При запрете только по просрочке результат зависит от срока графика. Погашение долга разрешается. Если выбран приём погашения в филиале Б, деньги поступают в кассу Б, зачёт уменьшает обязательство А, долг сети становится нулём. Касса А не получает фиктивный приход.

Правило запрета проверяет **существовавшие до команды обязательства**, включая результаты одновременно проводимых операций. Первая рассрочка не должна блокироваться из-за долга, который сама создаёт. Новая предоплата и погашение старого долга имеют разные назначения. Возможность посещать уже купленные процедуры при наличии другого долга задаётся отдельно.

Для абонемента фиксируем состав и распределение цены при продаже. Оказание процедуры списывает право и при выбранной модели признаёт соответствующую часть выручки; вторую продажу пакета не создаёт. Возврат отдельно отражает отмену обязательства, остаток прав и фактическую выдачу денег. ДДС всегда строится по фактической дате движения денег.

## 7. Источники, повторные продажи и прибыль канала

Предлагаю одновременно два представления: **«Первый источник клиента»** и **«Источник продажи»**. Первое отвечает, какой канал привёл клиента и сколько этот клиент принёс за всё время или за выбранный период. Второе показывает, какое последующее обращение привело к конкретной покупке. Такой подход опирается на разделение области пользователя и последующего взаимодействия; Google Analytics также разделяет эти области. Конкретные правила CRM ниже — наше проектное решение. [Области источников в Google Analytics](https://support.google.com/analytics/answer/11080067?hl=ru).

| События клиента | Представление первого источника | Представление источника продажи |
|---|---|---|
| Первая покупка: Яндекс, 5000 ₽ | Яндекс: 5000 ₽, первая покупка | Яндекс: 5000 ₽ |
| Повторная покупка после VK: 3000 ₽ | Яндекс: ещё 3000 ₽, повторная покупка | VK: 3000 ₽ |
| Итог | Яндекс: 8000 ₽ | Яндекс: 5000 ₽; VK: 3000 ₽ |

Итог сети в примере **8000 ₽**. Два представления отвечают на разные вопросы, их суммы между собой не складываются. В карточке клиента остаётся вся цепочка касаний. Номер оказанного визита и признак повторной покупки считаются отдельно: второй платёж по рассрочке не является вторым визитом.

На первую поставку достаточно этих двух представлений. Данные для будущего распределения долями сохраняются; отдельный алгоритм долевой атрибуции не считается обязательным результатом первой версии. При его включении сумма долей одного факта в одной модели должна быть 100%, возврат повторяет распределение исходной операции. Отсутствующий источник остаётся в строке «Неизвестно», а не исключается из итогов.

Набор аналитики: расход на рекламу, лиды, дошедшие, конверсии по этапам, первая/повторная покупка, средний чек, продано, получено денег, признанная выручка, непогашенный и просроченный долг, стоимость лида, результат после рекламы и выбранная формула ROI. Есть фильтры сети/филиала/периода, переключение модели и переход до клиента и операции.

Для каждого показателя фиксируем числитель, знаменатель, дату включения, виды учитываемых фактов и поведение при отсутствии базы. Периодный отчёт по событиям периода отделяем от когортного отчёта: клиенты, впервые привлечённые в период, и их накопленная ценность. Рекламные расходы соответствующей когорты не сравниваем молча с выручкой произвольно выбранной другой когорты.

**«Прибыль канала» требует выбранного состава затрат.** Выручка минус реклама даёт результат после рекламы; для прибыли с учётом зарплаты, аренды, комиссий и других затрат нужна политика их отнесения на филиалы/каналы. Формулу и состав затрат делаем настройкой. Недостающие затраты обозначаются как неполные данные, нулевой расход или нулевое число лидов не дают выдуманный ROI или CPL.

## 8. Права и аудит

| Стартовая роль | Охват и действия |
|---|---|
| Собственник | Вся сеть, финансы, дебиторка, аналитика, настройки, сотрудники, мотивация и публикация правил. |
| Управляющая | Операционка и аналитика сети; права на настройки, возвраты и зарплату задаются отдельно. |
| Администратор | Свой филиал, записи/клиенты/касса/подсказки; минимальная нужная информация о сетевом долге клиента. |
| Мастер | Свой график и записи, часть карточки для оказания; собственная выработка при включении кабинета. |
| Колл-центр | Заявки, контакты, история коммуникаций, задачи и разрешённая часть записи. |
| Финансист / настройщик | Дополнительные настраиваемые наборы прав; отдельные должности вводить не требуется. |
| Технические исполнители | Только конкретные действия интеграций, очередей и расчётов; не общая роль администратора. |

Индивидуальное переопределение реализуем через управляемое членство и персональные/контекстные роли System, а не полем `is_admin`. Эффективный результат разрешений и запретов проверяем на реальном API. Филиальный фильтр в React не является защитой. Проверяются чтение записей и полей, действия, агрегаты, экспорт, файлы и запуск workflow.

Открытая онлайн-запись получает отдельные ограниченные серверные методы. Общий список клиентов, сетевой баланс и служебные поля туда не передаются. Командный сервис принимает подтверждённую идентичность из доверенного контекста; `actor_id` из тела запроса не даёт полномочий. Повышенное `Run as` не должно обходить право инициатора на действие.

Для обычных записей используем штатные механизмы истории там, где они подтверждены; для командных операций — `audit_events` вместе с транзакцией. Сохраняем кто, что, когда, было/стало, причину, версию правил и ID операции. История финансов доступна только соответствующим ролям.

## 9. Список настройки Corteza и связанного слоя

1. **Среда:** зафиксировать версию Corteza и PostgreSQL, отдельные test/staging/production, namespace `epilaniya`, адреса API/frontend, HTTPS, timezone, файловое хранилище, резервное копирование и проверку восстановления.
2. **Аутентификация:** пользовательский вход React через поддержанный OAuth-поток, redirect URI, origins, сессия и выход. Если требуется BFF, он хранит секреты на сервере. `client_credentials` используется только для разрешённых серверных подключений, не в браузере сотрудника.
3. **Права:** стартовые роли, пользователи, membership, охват филиалов, персональные исключения, правила записей/полей, запуск workflows, защита отчётов/файлов и запрет прямой записи критических фактов.
4. **Метаданные:** сначала зарегистрировать все module handles, затем поля и Record-ссылки; так разрешаются циклические ссылки. Создать метки, ограничения и UI-представления. Все Record-ссылки находятся в одном namespace.
5. **Физическое хранение:** утвердить DAL mapping для командных таблиц; выполнить миграции индексов, уникальностей, внешних ключей и исключения пересекающихся интервалов. UI-проверка уникальности не заменяет ограничение БД.
6. **Поля:** задать требуемость, формат, точность, диапазоны, ссылки, варианты выбора и видимость. У JSON-структур — схемы и редакторы. Денежные и технические поля защищены по способу записи.
7. **Начальные данные:** сеть Epilaniya; город Волгоград; филиалы Ворошиловский, Красноармейский, Дзержинский, Кировский. Адреса, штат, услуги, цены, аппараты и кассы берутся из подтверждённых данных/выгрузок.
8. **Начальные справочники:** категории Новые/Повторные/Потерянные/Заканчивается абонемент; этапы заявки из ТЗ; статусы визита и их цвета; статьи доходов/расходов; источники и сырые алиасы. Начальные роли и справочники редактируемые.
9. **Состояния:** отделить состояние визита от состояния оплаты; настроить переходы и обязательные причины. Семантические изменения статусов публиковать проверенным выпуском, не менять тайком прошлую статистику.
10. **Политики:** создать черновики записи, продажи/долга, учёта, атрибуции и мотивации; заполнить тестовые примеры, разрешённые параметры и публикацию с датой.
11. **Automation:** зарегистрировать workflows, ручные/событийные/плановые триггеры, входы/выходы, права исполнителя, ссылки на команды, обработчики ошибок, ключи повтора и трассировку.
12. **Команды:** реализовать проверку пользователя/сети/филиала, версий, идемпотентности, транзакций и бизнес-инвариантов; выпуск результатов и событий одной операцией.
13. **Очереди:** постоянные задания и inbox/outbox, dispatcher, аренда, лимиты повторов, отмена устаревшего, ошибки с неизвестным результатом и процесс сверки. Периодический запуск диспетчера дополнить обработкой накопившихся заданий при старте.
14. **Интеграции:** провайдеры, подключения, секреты вне Compose-записей, webhook-маршруты, проверка подлинности, карта событий, денежные назначения, тестовые контуры и подтверждение реальных результатов.
15. **Расчёты:** определения показателей, источники фактов, атрибуция, распределение пакетов/затрат, формулы мотивации, расписание обновления, активная версия расчёта и закрытие периодов.
16. **React:** реестр компонентов для базовых типов, формы справочников, списки, собственные журнал/касса/аналитика; `ui_views`, `ui_fields`, `ui_actions`; русские ошибки и отображение конфликтов. Не создавать второй визуальный редактор workflow в первой поставке: настройщик использует штатный, бизнес-параметры доступны в React.
17. **API-контракт:** нормализовать ответ и ошибки Corteza, включая ошибку внутри HTTP 200; сохранять строковые ID, проверять версии записей, отменять устаревшие запросы, обновлять нужные данные после операции. Штатные Vue layouts не импортируются в React автоматически.
18. **Миграция:** импортные mapping, исходные ID с пространством филиала/системы, предпросмотр конфликтов, контроль сумм, повторяемое применение и ограниченный план отмены пакета.
19. **Выпуск:** экспорт метаданных и workflows в нативном формате выбранной версии, отдельно SQL-миграции и UI-конфигурация; порядок зависимостей, diff, проверки на пустом экземпляре, версия релиза и план возврата. Возврат конфигурации не равен отмене бизнес-данных.

Изменяемые справочники — Record-модули. `Select` в реестре обозначает преимущественно устойчивые технические варианты с русскими подписями: вид движения денег или статус задания. Добавление нового технического поведения требует реализации обработчика; новую подпись бизнес-этапа можно настроить без этого.

## 10. Этапы работы и результаты

{phase_table}

Миграционные выгрузки и готовность внешних API изучаем заранее, чтобы не обнаружить отсутствующие данные в конце. Подключение разбора звонков сохраняет последнее место среди функциональных модулей по ТЗ. Данные для будущих модулей и технические журналы закладываются до их пользовательских экранов.

Календарные сроки и стоимость следует оценивать после этапа 0 и просмотра выгрузок: таблицы сущностей не отражают сложность транзакций, качество исходных данных и готовность поставщиков. Технический этап должен закончиться ограниченным работающим сценарием и подтверждённой оценкой остального объёма.

## 11. Workflows и приёмка

Подготовлены **{workflow_count} процесса** с триггером, ролями, шагами, результатом, затрагиваемыми сущностями и поведением при ошибке. Полное описание — [workflows и критерии](/Users/alexlol/Documents/Codex/2026-09-10/new-chat-3/outputs/03-workflows-and-checks.md).

Для общей приёмки определены **{check_count} сценариев**: конкурентная бронь; повтор платежа; оба режима долга; оплата долга в другом филиале; пакет и оказание; возвраты; согласованная дебиторка; два представления источников; дубли; реальные интеграции; перезапуск; примеры мотивации; публикация правил; миграция; нагрузка и восстановление.

Сейчас проверена согласованность **проектного реестра**: уникальность handles/полей, существование всех ссылок, полей ключей и модулей workflows. Эти проверки не означают, что конфигурация уже импортирована в Corteza или бизнес-сценарии реализованы. Следующий результат после согласования плана — технический прототип этапа 0.

## 12. Границы текущего плана

Включён весь функциональный объём ТЗ 4.1–4.13: операционная CRM, деньги/долги, продукты, подсказки, дубли, виджет, воронка, аналитика, SipOut/Wazzup/ЮKassa, зарплата, миграция и завершающий модуль 2Б Звонки.

Сохраняются исключения ТЗ: утренний экран собственника, полноценная лояльность, склад, отзывы/рейтинг мастеров и DaData. Бонусный баланс и расходники — справочные поля. Долевой алгоритм атрибуции оставлен возможностью модели; для согласования предложены два отдельных представления. Исторические и внешние данные не выдумываются при отсутствии выгрузки.

До рабочей публикации должны появиться конкретные значения политик, реальные реквизиты филиалов/касс, примеры расчёта мотивации, проверенные подключения провайдеров, выгрузки и согласованная среда. Сейчас требуется оценка самого плана и границ; выбирать все формулы на этом шаге не нужно.
'''

def validate():
    names=[m['handle'] for m in MODULES]
    assert len(names)==len(set(names))
    all_names=set(names)
    for m in MODULES:
        fs=[f['name'] for f in m['fields']]
        assert len(fs)==len(set(fs)),m['handle']
        for f in m['fields']:
            assert not f.get('reference') or f['reference'] in all_names,(m['handle'],f['name'])
            assert not f.get('enum') or f['enum'] in ENUMS
            assert f['corteza_kind'] in ('String','Number','DateTime','Bool','User','File','Record','Select')
        for key in m['unique_keys']: assert set(key)<=set(fs),(m['handle'],key)
        if m['versioned']: assert {'policy_key','version','publication_state','effective_from','content_hash'}<=set(fs)
    assert len({w['code'] for w in WORKFLOWS})==len(WORKFLOWS)
    for w in WORKFLOWS: assert set(w['modules'])<=all_names,(w['code'],set(w['modules'])-all_names)
    assert len({x[0] for x in CHECKS})==len(CHECKS)

def md_safe(s):
    return str(s).replace('|','&#124;').replace('\n',' ')

def produce():
    validate()
    stats=dict(modules=len(MODULES),fields=sum(len(m['fields']) for m in MODULES),workflows=len(WORKFLOWS),acceptance_scenarios=len(CHECKS))
    group_rows=[]
    for group in dict.fromkeys(m['group'] for m in MODULES):
        mm=[m for m in MODULES if m['group']==group]
        group_rows.append(f"| {group} | {len(mm)} | "+'; '.join(m['label'] for m in mm)+' |')
    entity_table='| Группа | Количество | Сущности |\n|---|---:|---|\n'+'\n'.join(group_rows)
    phase_table='| Этап | Работа | Проверяемый результат |\n|---|---|---|\n'+'\n'.join(f'| **{n}. {name}** | {work} | {accept} |' for n,name,work,accept in PHASES)
    main=MAIN
    for key,value in dict(module_count=stats['modules'],field_count=stats['fields'],workflow_count=stats['workflows'],check_count=stats['acceptance_scenarios'],entity_table=entity_table,phase_table=phase_table).items():
        main=main.replace('{'+key+'}',str(value))
    (OUT/'01-plan-corteza-react.md').write_text(main,encoding='utf-8')
    dictionary=['# Epilaniya: сущности и поля', '', 'Статус: проект для оценки от 10.09.2026. Это словарь будущей конфигурации, а не выгрузка работающего экземпляра.', '',
      f"Сущностей: **{stats['modules']}**. Определений полей: **{stats['fields']}**. В счёт входят повторяющиеся поля сети и версий политик. System User, Role, membership, OAuth и стандартные служебные поля записей Corteza используются штатно и не входят в это количество.", '',
      '## Как читать реестр', '',
      '- `!` — обязательно при создании/проведении соответствующей записи; `^` — обязательно для публикации политики, в черновике можно оставить пустым; `~` — серверное или вычисляемое поле, нельзя свободно менять через CRUD.',
      '- `config` — форма настройки; `crud` — обычная карточка с защищёнными полями; `command` — запись только через бизнес-команду; `derived` — восстановимый результат расчёта; `technical` — служебная запись только для системного исполнителя.',
      '- `S` — String; `TXT` — многострочный String; `J` — JSON в String со схемой и своим редактором, отдельного штатного JSON-типа здесь не предполагается; `B` — Bool; `N` — целый Number; `Q` — количество с точностью 4 знака.',
      '- `M` — Number с precision 0, сумма в копейках; `P` — Number с precision 0, базисные пункты (10000 = 100%); `D` — DateTime dateOnly; `T` — DateTime UTC; `U` — System User; `F/FS` — один/несколько File.',
      '- `R:module` — Record-ссылка; `RS:module` — множественная Record-ссылка; `SEL:enum` — Select с вариантами из последнего раздела. Record-ссылки в одном namespace. Все ID передаются строками.',
      '- Во всех модулях, кроме сети, `network_id` устанавливается из доверенного контекста. Проверка принадлежности сети касается каждой ссылки. Необязательная ссылка в уникальном ключе требует условного индекса только для непустых значений.',
      '- Базовые поля Corteza (recordID, moduleID, namespaceID, ownedBy, createdAt/By, updatedAt/By, deletedAt/By) не дублируются бизнес-полями. Механизм revision/expected version для native и командных записей проверяется на этапе 0.',
      '- Для критических записей запрет обхода команды действует на весь модуль и прямой API, независимо от флага отдельного поля. После проведения входные поля документа тоже нельзя свободно редактировать.',
      '- `storage_proposal` — предложение физического размещения; совместимость выделенных таблиц с DAL, правами и аудитом должна быть подтверждена прототипом. Создание таблицы и индекса не заменяется метаданными JSON.',
      '- Ссылка `source_entity + source_record_id` или аналогичная пара — типизированная ссылка на разрешённые исходные факты. Командный слой проверяет тип, существование и сеть; произвольный ID не принимается.',
      '- Этап — включение функциональности. Технические заготовки и метаданные связанных будущих модулей регистрируются раньше, если нужны уже работающему модулю.', '',
      '## Навигация', '', entity_table, '']
    for m in MODULES:
        dictionary += [f"<a id=\"{m['handle']}\"></a>", f"## {m['label']} · `{m['handle']}`", '',
          f"Группа: {m['group']}. Режим: `{m['write_mode']}`. Этап: {m['phase']}. Основание: {m['tz']}. Предложение хранения: `{m['storage_proposal']}`.", '',
          '| Поле | Подпись | Тип | Требование | Примечание |', '|---|---|---|---|---|']
        for f in m['fields']:
            flags=('!' if f['required'] else '')+('^' if f['required_on_publish'] else '')+('~' if f['read_only'] else '')
            dictionary.append('| '+ ' | '.join([f"`{f['name']}`",md_safe(f['label']),f"`{f['logical_type']}`",f"`{flags}`" if flags else '—',md_safe(f['notes']) or '—'])+' |')
        dictionary += ['', '**Уникальные ключи:** '+('; '.join(' + '.join('`'+x+'`' for x in key) for key in m['unique_keys']) or 'Отдельный системный ID; дополнительные ограничения — в проверках.')]
        if m['checks']: dictionary += ['', '**Проверки:**', '']+['- '+x+'.' for x in m['checks']]
        dictionary += ['']
    dictionary += ['## Варианты Select', '', 'Технические коды стабильны; подписи по-русски. Изменяемые бизнес-этапы, роли, категории, источники и статьи хранятся отдельными справочниками, а не в этих перечислениях.', '']
    for name,options in ENUMS.items():
        dictionary += [f"**`{name}`**", '', '| Код | Подпись |','|---|---|']+[f'| `{k}` | {v} |' for k,v in options.items()]+['']
    (OUT/'02-entities-and-fields.md').write_text('\n'.join(dictionary),encoding='utf-8')
    wdoc=['# Epilaniya: workflows и критерии приёмки','',f"Проект для оценки: {stats['workflows']} workflows и {stats['acceptance_scenarios']} сценариев приёмки. Ни один из них этим документом не объявляется настроенным или проверенным на работающей Corteza.",'',
      '## Общий контракт исполнения','',
      'Ручной запуск проверяет право пользователя на workflow и на конкретное действие. Команда получает подтверждённого инициатора, network/branch scope, operation key, ожидаемую версию записи и версии правил. Повтор того же ключа возвращает результат только после повторной проверки текущего доступа; тот же ключ с другим входом — конфликт. Чужой ключ операции не даёт доступа к её результату. ID и значения политики из клиента не принимаются без проверки.', '',
      'Один workflow может вызывать несколько команд, но каждый критический инвариант целиком обеспечивается одной транзакцией команды. Внешний API не входит в транзакцию БД: намерение сохраняется в outbox, входящий результат в inbox, неопределённый эффект требует сверки. Задания с будущей датой хранятся в БД; workflow не используется как единственное хранилище ожидания.', '',
      'Обычные справочники и карточки используют разрешённые Compose-операции. Защищённые поля этапов и источника изменяются отдельным действием с проверкой версии и историей; конфликт обновления не затирается последней записью. В реализации нативный API и командный слой должны дать один согласованный контракт ошибок.', '',
      'Фазы указывают начало процесса. Если шаг зависит от будущего модуля, он включается вместе с этим модулем; например, полное завершение визита с оплатой и списанием доступно после этапа 4.', '',
      '| Код | Процесс | Этап |','|---|---|---:|']+[f"| [{w['code']}](#{w['code'].lower()}) | {w['title']} | {w['phase']} |" for w in WORKFLOWS]+['']
    for w in WORKFLOWS:
        wdoc += [f"<a id=\"{w['code'].lower()}\"></a>",f"## {w['code']}. {w['title']}",'',f"**Триггер:** {w['trigger']}.",f"**Кто запускает:** {'; '.join(w['roles'])}.",f"**Этап:** {w['phase']}.",'']
        wdoc += [f'{i}. {s}.' for i,s in enumerate(w['steps'],1)]
        wdoc += ['', '**Сущности:** '+', '.join('`'+n+'`' for n in w['modules'])+'.','',f"**Результат:** {w['result']}.",'',f"**Повторы и ошибки:** {w['failure']}",'']
    wdoc += ['## Проверяемые сценарии приёмки','', 'Каждый сценарий подтверждается исходными фактами, результатом API и соответствующим экраном. Там, где участвует поставщик, нужен результат у него или у получателя. Структурная проверка blueprint не заменяет эти сценарии.', '']
    for code,title,body in CHECKS: wdoc += [f'### {code}. {title}','',body,'']
    (OUT/'03-workflows-and-checks.md').write_text('\n'.join(wdoc),encoding='utf-8')
    bp=dict(format='epilaniya.configuration.design.v1',status='draft_for_review',generated_on='2026-09-10',native_corteza_import=False,
      implemented=False,tested_against_live_corteza=False,namespace_handle='epilaniya',reference_corteza_tag='2024.9.10',
      reference_corteza_sha='3835dfc4ac8bd89381753f09042ad147a4502576',
      stats=stats,scope='ТЗ Epilaniya 4.1–4.13 плюс уточнения пользователя; без настройки и публикации',
      assumptions={'frontend':'custom React admin','record_ids':'strings','money':'integer minor units, RUB initially','datetime':'UTC with branch IANA timezone','critical_write_path':'single authoritative domain commands, storage mapping to validate in phase 0','policy_values':'draft until selected and validated','attribution_first_delivery':['first_client_source','sale_source'],'weighted_attribution':'extension hook; implementation requires separate scope confirmation'},
      common_system_fields=['recordID','moduleID','namespaceID','ownedBy','createdAt','createdBy','updatedAt','updatedBy','deletedAt','deletedBy'],
      native_system_configuration=['users','roles','role_memberships','contextual_roles','auth_clients','record_and_field_permissions','workflow_permissions'],
      module_definitions=MODULES,select_definitions=ENUMS,workflows=WORKFLOWS,
      phases=[dict(number=n,title=title,work=work,acceptance=accept) for n,title,work,accept in PHASES],
      acceptance_scenarios=[dict(code=c,title=t,expected=b) for c,t,b in CHECKS],sources=SOURCES,
      validation={'performed':['unique module handles','unique field names in each module','reference targets exist','unique key fields exist','known Corteza logical field kinds','workflow module targets exist','unique workflow and acceptance IDs'],'not_performed':['native import/export','running workflows','database constraints','live RBAC','provider integration','migration','load and restart acceptance']})
    (OUT/'04-configuration-blueprint.json').write_text(json.dumps(bp,ensure_ascii=False,indent=2)+'\n',encoding='utf-8')
    print(json.dumps({'output':str(OUT),**stats},ensure_ascii=False))

if __name__=='__main__': produce()
