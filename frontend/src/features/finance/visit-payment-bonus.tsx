import { useId } from "react";
import { Button } from "@/components/ui/button";
import { Field, FieldGroup, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { minorToDecimal, money } from "@/lib/format";
import type { VisitBonusCard } from "./visit-payment-context";

export function VisitBonusFields({
  cards,
  cardId,
  amount,
  disabled,
  onCard,
  onAmount,
  showMaximum = true,
}: {
  cards: VisitBonusCard[];
  cardId: string;
  amount: string;
  disabled: boolean;
  onCard: (cardId: string) => void;
  onAmount: (value: string) => void;
  showMaximum?: boolean;
}) {
  const id = useId();
  const card = cards.find((item) => item.cardId === cardId);
  return (
    <FieldGroup className="gap-3">
      <Field>
        <FieldLabel htmlFor={`${id}-card`}>Бонусная карта</FieldLabel>
        <NativeSelect
          id={`${id}-card`}
          className="w-full"
          value={cardId}
          disabled={disabled}
          onChange={(event) => onCard(event.target.value)}
        >
          <NativeSelectOption value="">
            Выберите бонусную карту
          </NativeSelectOption>
          {cards.map((item) => (
            <NativeSelectOption key={item.cardId} value={item.cardId}>
              {[item.name, item.number, `${showMaximum ? "доступно" : "баланс"} ${money(item.maximumMinor)}`]
                .filter(Boolean)
                .join(" · ")}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
      {card ? (
        <Field>
          <FieldLabel htmlFor={`${id}-amount`}>
            Сумма оплаты бонусами, ₽
          </FieldLabel>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id={`${id}-amount`}
              className="min-w-32 flex-1"
              inputMode="decimal"
              value={amount}
              disabled={disabled}
              onChange={(event) => onAmount(event.target.value)}
            />
            {showMaximum ? <Button
              type="button"
              variant="outline"
              disabled={disabled}
              onClick={() => onAmount(minorToDecimal(card.maximumMinor))}
            >
              Максимум {money(card.maximumMinor)}
            </Button> : null}
          </div>
        </Field>
      ) : null}
    </FieldGroup>
  );
}
