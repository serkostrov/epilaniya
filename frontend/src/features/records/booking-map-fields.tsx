"use client";

import { Input } from "@/components/ui/input";
import { Alert, AlertDescription } from "@/components/ui/alert";
import {
  Field,
  FieldDescription,
  FieldGroup,
  FieldLabel,
  FieldSet,
  FieldLegend,
} from "@/components/ui/field";
import type { RecordData } from "@/lib/types";

export function validYandexEmbed(value: string) {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      ((["yandex.ru", "yandex.com"].includes(url.hostname) &&
        url.pathname.startsWith("/map-widget/v1/")) ||
        (url.hostname === "api-maps.yandex.ru" &&
          url.pathname.startsWith("/frame/v1/")))
    );
  } catch {
    return false;
  }
}

type WidgetConfig = {
  widget?: {
    branchIds?: string[];
    maps?: Record<string, string>;
    mapPoints?: Record<string, string>;
  };
};

export function validMapPoint(value: string) {
  const parts = value.split(",").map((part) => part.trim());
  if (
    parts.length !== 2 ||
    parts.some((part) => !/^-?\d+(?:\.\d+)?$/.test(part))
  )
    return false;
  const [lon, lat] = parts.map(Number);
  return lon >= -180 && lon <= 180 && lat >= -90 && lat <= 90;
}

export function BookingMapFields({
  value,
  branchId,
  branches,
  disabled,
  onChange,
}: {
  value: string;
  branchId?: string;
  branches: RecordData[];
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  let config: WidgetConfig;
  try {
    config = value ? JSON.parse(value) : {};
    if (
      !config ||
      typeof config !== "object" ||
      Array.isArray(config) ||
      !config.widget ||
      typeof config.widget !== "object"
    )
      return null;
  } catch {
    return (
      <Alert>
        <AlertDescription>
          Исправьте JSON полей формы, чтобы настроить карту.
        </AlertDescription>
      </Alert>
    );
  }
  const ids = config.widget.branchIds?.length
    ? config.widget.branchIds
    : branchId
      ? [branchId]
      : [];
  if (!ids.length) return null;
  const labels = new Map(
    branches.map((branch) => [branch.recordID, String(branch.name)]),
  );
  function setMap(id: string, url: string) {
    const maps = { ...config.widget?.maps };
    if (url.trim()) maps[id] = url.trim();
    else delete maps[id];
    onChange(
      JSON.stringify(
        {
          ...config,
          widget: { ...config.widget, maps },
        },
        null,
        2,
      ),
    );
  }
  function setPoint(id: string, coordinates: string) {
    const mapPoints = { ...config.widget?.mapPoints };
    if (coordinates.trim()) mapPoints[id] = coordinates;
    else delete mapPoints[id];
    onChange(
      JSON.stringify(
        {
          ...config,
          widget: { ...config.widget, mapPoints },
        },
        null,
        2,
      ),
    );
  }
  return (
    <FieldSet disabled={disabled}>
      <FieldLegend>Карты филиалов</FieldLegend>
      <FieldDescription>
        В Яндекс.Картах откройте точку филиала → «Поделиться» → «Виджет с
        картой». Вставьте код iframe или адрес src. Для быстрых мини-карт и
        общей карты задайте координаты точки: долгота, широта.
      </FieldDescription>
      <FieldGroup>
        {[...new Set(ids)].map((id) => {
          const url =
            typeof config.widget?.maps?.[id] === "string"
              ? config.widget.maps[id]
              : "";
          const invalid = Boolean(url) && !validYandexEmbed(url);
          const point =
            typeof config.widget?.mapPoints?.[id] === "string"
              ? config.widget.mapPoints[id]
              : "";
          const invalidPoint = Boolean(point) && !validMapPoint(point);
          return (
            <FieldSet key={id} disabled={disabled}>
              <FieldLegend>{labels.get(id) ?? `Филиал ${id}`}</FieldLegend>
              <Field data-invalid={invalidPoint} data-disabled={disabled}>
                <FieldLabel htmlFor={`booking-point-${id}`}>
                  Точка на карте
                </FieldLabel>
                <Input
                  id={`booking-point-${id}`}
                  type="text"
                  inputMode="decimal"
                  placeholder="44.501906, 48.697306"
                  value={point}
                  onChange={(event) => setPoint(id, event.target.value)}
                  aria-invalid={invalidPoint}
                  disabled={disabled}
                />
                {invalidPoint ? (
                  <FieldDescription>
                    Укажите долготу и широту через запятую.
                  </FieldDescription>
                ) : null}
              </Field>
              <Field data-invalid={invalid} data-disabled={disabled}>
                <FieldLabel htmlFor={`booking-map-${id}`}>
                  Ссылка интерактивной карты
                </FieldLabel>
                <Input
                  id={`booking-map-${id}`}
                  type="url"
                  inputMode="url"
                  placeholder="https://yandex.ru/map-widget/v1/…"
                  value={url}
                  onChange={(event) => setMap(id, event.target.value)}
                  onPaste={(event) => {
                    const pasted = event.clipboardData.getData("text").trim();
                    if (!pasted.startsWith("<iframe")) return;
                    const src = new DOMParser()
                      .parseFromString(pasted, "text/html")
                      .querySelector("iframe")
                      ?.getAttribute("src");
                    if (src && validYandexEmbed(src)) {
                      event.preventDefault();
                      setMap(id, src);
                    }
                  }}
                  aria-invalid={invalid}
                  disabled={disabled}
                />
                {invalid ? (
                  <FieldDescription>
                    Нужен HTTPS-адрес виджета Яндекс.Карт.
                  </FieldDescription>
                ) : null}
              </Field>
            </FieldSet>
          );
        })}
      </FieldGroup>
    </FieldSet>
  );
}

export function invalidBookingMap(config: unknown) {
  const widget = (config as WidgetConfig | null)?.widget;
  const maps = widget?.maps;
  const points = widget?.mapPoints;
  const invalidUrls =
    maps !== undefined &&
    (!maps ||
      typeof maps !== "object" ||
      Array.isArray(maps) ||
      Object.values(maps).some(
        (url) => typeof url !== "string" || !validYandexEmbed(url),
      ));
  const invalidPoints =
    points !== undefined &&
    (!points ||
      typeof points !== "object" ||
      Array.isArray(points) ||
      Object.values(points).some(
        (point) => typeof point !== "string" || !validMapPoint(point),
      ));
  return invalidUrls || invalidPoints;
}
