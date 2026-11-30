"use client";
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import { useWorkspace } from "@/features/workspace/workspace-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { useGiftCommand } from "./use-gift-command";
import { validGiftStatusRequest } from "./model";

type Gift = {
  code: string;
  label: string;
  state: "issued" | "confirmed" | "used" | "expired";
  expiresAt: string;
  revision: number;
  leadId: string;
  issuedAt: string;
  nextStep: "confirmed" | "used" | null;
};
const labels: Record<Gift["state"], string> = {
  issued: "Выдан",
  confirmed: "Подтверждён",
  used: "Использован",
  expired: "Истёк",
};
export function LeadGifts({
  leadId,
  branchId,
}: {
  leadId: string;
  branchId: string;
}) {
  const w = useWorkspace();
  return (
    <LeadGiftsSession
      key={`${w.identity.userId}:${w.networkId}:${branchId}:${leadId}`}
      leadId={leadId}
    />
  );
}
function LeadGiftsSession({ leadId }: { leadId: string }) {
  const w = useWorkspace();
  const [gifts, setGifts] = useState<Gift[]>([]);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [generation, setGeneration] = useState(0);
  const refresh = useCallback(async () => {
    setGeneration((v) => v + 1);
  }, []);
  const validate = useCallback(
    (r: Record<string, unknown>) =>
      validGiftStatusRequest(r, w.networkId, leadId),
    [w.networkId, leadId],
  );
  const command = useGiftCommand(
    "WF-03",
    `gift_wheel_status:${leadId}`,
    validate,
    refresh,
  );
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    setError("");
    const params = new URLSearchParams({
      networkId: w.networkId,
      ...(query ? { code: query } : { leadId }),
    });
    api<{ gifts: Gift[] }>(`/v1/gift-wheel/gifts?${params}`, {
      signal: controller.signal,
    })
      .then((result) => {
        if (active) {
          if (!Array.isArray(result.gifts))
            throw new Error("Некорректный ответ сервера");
          setGifts(result.gifts);
        }
      })
      .catch((e) => {
        if (active) setError((e as Error).message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [w.networkId, leadId, query, generation]);
  const unknown = command.intent?.state === "unknown";
  return (
    <div className="flex flex-col gap-2 border-b bg-card px-4 py-3">
      <div className="font-medium">Подарки</div>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          setQuery(search.trim().toUpperCase());
        }}
      >
        <Input
          aria-label="Поиск подарка по коду"
          placeholder="Код купона"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Button type="submit" variant="outline" size="sm">
          Найти
        </Button>
        {query && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setQuery("");
              setSearch("");
            }}
          >
            Подарки сделки
          </Button>
        )}
      </form>
      {command.error && (
        <Alert variant="destructive">
          <AlertDescription>{command.error}</AlertDescription>
        </Alert>
      )}
      {unknown && (
        <Alert variant="destructive">
          <AlertDescription>
            Результат изменения неизвестен.{" "}
            <Button
              variant="outline"
              size="sm"
              disabled={command.busy}
              onClick={() => void command.retry()}
            >
              Повторить запрос
            </Button>
          </AlertDescription>
        </Alert>
      )}
      {loading ? (
        <div className="text-sm text-muted-foreground">Загружаем подарки…</div>
      ) : error ? (
        <div className="text-sm text-destructive">
          {error}{" "}
          <Button variant="outline" size="sm" onClick={() => void refresh()}>
            Повторить
          </Button>
        </div>
      ) : gifts.length === 0 ? (
        <div className="text-sm text-muted-foreground">Подарки не найдены</div>
      ) : (
        gifts.map((g) => (
          <div
            key={g.code}
            className="flex flex-wrap items-center gap-2 rounded border p-2 text-sm"
          >
            <div className="min-w-0 flex-1">
              <div className="font-medium">
                {g.label} · {labels[g.state] || g.state}
              </div>
              <div className="break-all text-muted-foreground">
                Купон: {g.code} · Действует до:{" "}
                {g.expiresAt
                  ? new Date(g.expiresAt).toLocaleString("ru-RU")
                  : "—"}
              </div>
              <div className="text-muted-foreground">
                Следующий шаг:{" "}
                {g.nextStep === "confirmed"
                  ? "Подтвердить"
                  : g.nextStep === "used"
                    ? "Отметить использованным"
                    : "—"}
                {g.leadId !== leadId ? (
                  <>
                    {" "}
                    ·{" "}
                    <Link
                      className="underline"
                      href={`/leads?leadId=${encodeURIComponent(g.leadId)}`}
                    >
                      Открыть сделку {g.leadId}
                    </Link>
                  </>
                ) : null}
              </div>
            </div>
            {g.leadId === leadId &&
              w.schema.permissions.actions.includes("WF-03") &&
              (g.state === "issued" || g.state === "confirmed") && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={command.busy || !!unknown || !command.ready}
                  onClick={() =>
                    void command.send({
                      networkId: w.networkId,
                      mode: "gift_wheel_status",
                      leadId,
                      giftCode: g.code,
                      giftState: g.state === "issued" ? "confirmed" : "used",
                      expectedGiftRevision: g.revision,
                    })
                  }
                >
                  {g.state === "issued"
                    ? "Подтвердить"
                    : "Отметить использованным"}
                </Button>
              )}
          </div>
        ))
      )}
    </div>
  );
}
