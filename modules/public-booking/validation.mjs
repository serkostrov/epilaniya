import { requireThat } from "../domain/errors.mjs";
import { normalizeContact } from "../domain/crm/clients.mjs";
function validDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value))
    return false;
  const instant = Date.parse(`${value}T00:00:00.000Z`);
  return Number.isFinite(instant) &&
    new Date(instant).toISOString().slice(0, 10) === value;
}
function validInstant(value) {
  if (typeof value !== "string" ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:00\.000Z$/.test(value))
    return false;
  const instant = Date.parse(value);
  return Number.isFinite(instant) && new Date(instant).toISOString() === value;
}
export function exact(value, keys) {
  requireThat(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.keys(value).every((key) => keys.includes(key)),
    "INVALID_PUBLIC_FIELDS",
    "Запрос содержит недопустимые поля",
    422,
  );
}
export function selection(value) {
  exact(value, ["branchId", "employeeId", "serviceIds", "date", "startsAt"]);
  requireThat(
    /^\d+$/.test(value.branchId ?? "") &&
      (value.employeeId === null ||
        value.employeeId === undefined ||
        /^\d+$/.test(value.employeeId)),
    "INVALID_SELECTION",
    "Выберите филиал и специалиста",
  );
  requireThat(
    Array.isArray(value.serviceIds) &&
      value.serviceIds.length > 0 &&
      value.serviceIds.length <= 12 &&
      new Set(value.serviceIds).size === value.serviceIds.length &&
      value.serviceIds.every(
        (id) => typeof id === "string" && /^\d+$/.test(id),
      ),
    "INVALID_SERVICES",
    "Выберите от одной до двенадцати услуг",
  );
  if (value.date !== undefined)
    requireThat(
      validDate(value.date),
      "INVALID_DATE",
      "Выберите дату",
    );
  if (value.startsAt !== undefined)
    requireThat(
      validInstant(value.startsAt),
      "INVALID_DATE",
      "Выберите время",
    );
  return value;
}
export function submission(value) {
  exact(value, [
    "branchId",
    "employeeId",
    "serviceIds",
    "startsAt",
    "customer",
    "consents",
    "configVersion",
    "attribution",
    "phoneVerification",
  ]);
  if (value.phoneVerification !== undefined)
    requireThat(typeof value.phoneVerification === 'string' && /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$/.test(value.phoneVerification),
      'PHONE_VERIFICATION_REQUIRED', 'Подтвердите номер телефона', 403);
  selection({
    branchId: value.branchId,
    employeeId: value.employeeId,
    serviceIds: value.serviceIds,
    startsAt: value.startsAt,
  });
  requireThat(
    value.startsAt && typeof value.configVersion === "string",
    "INVALID_REQUEST",
    "Обновите форму записи",
  );
  exact(value.customer, [
    "firstName",
    "lastName",
    "middleName",
    "phone",
    "email",
    "comment",
  ]);
  for (const [key, max] of Object.entries({
    firstName: 80,
    lastName: 80,
    middleName: 80,
    phone: 30,
    email: 254,
    comment: 1000,
  }))
    if (value.customer[key] !== undefined)
      requireThat(
        typeof value.customer[key] === "string" &&
          value.customer[key].length <= max,
        "INVALID_CUSTOMER",
        "Проверьте контактные данные",
      );
  requireThat(
    value.customer.firstName?.trim(),
    "FIRST_NAME_REQUIRED",
    "Укажите имя",
  );
  normalizeContact("phone", value.customer.phone);
  if (value.customer.email) normalizeContact("email", value.customer.email);
  if (value.attribution !== undefined) {
    exact(value.attribution, [
      "utmSource",
      "utmMedium",
      "utmCampaign",
      "utmContent",
      "utmTerm",
    ]);
    requireThat(
      Object.values(value.attribution).every(
        (v) => typeof v === "string" && v.length <= 200,
      ),
      "INVALID_ATTRIBUTION",
      "Некорректные UTM-метки",
      422,
    );
  }
  exact(value.consents, Object.keys(value.consents ?? {}));
  return value;
}
