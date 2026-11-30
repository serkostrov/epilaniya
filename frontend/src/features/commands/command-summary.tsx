"use client";
import { Fragment } from "react";
import { Badge } from "@/components/ui/badge";
import { money, dateLabel } from "@/lib/format";
import type { JsonSchema } from "@/lib/types";
import { ReferenceLabel } from "@/features/records/reference-picker";
import {
  choiceLabel,
  fieldLabel,
  hiddenField,
  isMoney,
  isPercent,
  referenceModule,
} from "./catalog";
import { effectiveSchema, type Draft } from "./schema-model";

export function CommandSummary({
  request,
  schema,
  code,
  timeZone,
}: {
  request: Draft;
  schema: JsonSchema;
  code: string;
  timeZone: string;
}) {
  const resolved = effectiveSchema(schema, request);
  return (
    <dl className="flex flex-col gap-3">
      {Object.entries(request)
        .filter(([name]) => !hiddenField(name))
        .map(([name, value]) => {
          const field = resolved.properties?.[name],
            reference = referenceModule(name, code, request);
          return (
            <Fragment key={name}>
              <dt className="text-sm text-muted-foreground">
                {fieldLabel(name, field)}
              </dt>
              <dd className="-mt-2 break-words">
                {Array.isArray(value) ? (
                  <div className="flex flex-col gap-2">
                    <Badge variant="secondary">Позиций: {value.length}</Badge>
                    {value.slice(0, 5).map((item, index) => (
                      <div key={index} className="rounded-lg border p-3">
                        {item && typeof item === "object" ? (
                          <CommandSummary
                            request={item as Draft}
                            schema={field?.items ?? {}}
                            code={code}
                            timeZone={timeZone}
                          />
                        ) : reference ? (
                          <ReferenceLabel module={reference} value={item} />
                        ) : field?.items?.format === "date-time" ? (
                          dateLabel(item, timeZone, true)
                        ) : (
                          choiceLabel(item)
                        )}
                      </div>
                    ))}
                    {value.length > 5 ? (
                      <span className="text-sm text-muted-foreground">
                        И ещё {value.length - 5} позиций
                      </span>
                    ) : null}
                  </div>
                ) : value && typeof value === "object" ? (
                  <CommandSummary
                    request={value as Draft}
                    schema={field ?? {}}
                    code={code}
                    timeZone={timeZone}
                  />
                ) : reference ? (
                  <ReferenceLabel module={reference} value={value} />
                ) : isMoney(name) ? (
                  money(value)
                ) : isPercent(name) ? (
                  `${Number(BigInt(String(value))) / 100}%`
                ) : field?.format === "date-time" ? (
                  dateLabel(value, timeZone, true)
                ) : typeof value === "boolean" ? (
                  value ? (
                    "Да"
                  ) : (
                    "Нет"
                  )
                ) : (
                  choiceLabel(value)
                )}
              </dd>
            </Fragment>
          );
        })}
    </dl>
  );
}
