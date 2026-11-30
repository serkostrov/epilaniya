"use client";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel, FieldSet, FieldLegend } from "@/components/ui/field";

type Method = "vk" | "telegram" | "sms";
type Challenge = { challengeId: string; challengeToken: string; expiresAt: string; authorizationUrl?: string; deliveryStatus?: "accepted" | "unconfirmed" | "sending" };
type Status = { status: "pending" | "verified" | "failed" | "expired"; expiresAt: string; phoneVerification?: string };
type Props = {
  phone: string;
  methods: Method[];
  disabled: boolean;
  request: (action: string, payload: unknown, signal: AbortSignal) => Promise<unknown>;
  onProof: (proof: string | null, expiresAt?: number) => void;
};
const labels: Record<Method, string> = { vk: "Через VK", telegram: "Через Telegram", sms: "По SMS" };

/** The parent remounts this component for every phone or session change. */
export function PhoneVerification({ phone, methods, disabled, request, onProof }: Props) {
  const [challenge, setChallenge] = useState<Challenge | null>(null);
  const [method, setMethod] = useState<Method | null>(null);
  const [code, setCode] = useState("");
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [verified, setVerified] = useState(false);
  const generation = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const startAttempt = useRef<{ method: Method; requestId: string } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const expiryTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const callbacks = useRef({ request, onProof });
  callbacks.current = { request, onProof };
  function invalidate() {
    generation.current++;
    controller.current?.abort();
    if (timer.current) clearTimeout(timer.current);
    if (expiryTimer.current) clearTimeout(expiryTimer.current);
    expiryTimer.current = null;
    controller.current = null;
    timer.current = null;
  }
  useEffect(() => () => { invalidate(); callbacks.current.onProof(null); }, []);
  function fail(text: string) {
    invalidate();
    startAttempt.current = null;
    setChallenge(null);
    setVerified(false);
    setBusy(false);
    callbacks.current.onProof(null);
    setMessage(text);
  }
  function expireAt(expiresAt: string, gen: number) {
    const expiry = Date.parse(expiresAt);
    if (!Number.isFinite(expiry) || expiry <= Date.now()) { fail("Время подтверждения истекло. Начните заново."); return false; }
    if (expiryTimer.current) clearTimeout(expiryTimer.current);
    expiryTimer.current = setTimeout(() => {
      if (generation.current === gen) fail("Время подтверждения истекло. Начните заново.");
    }, Math.min(expiry - Date.now(), 2147483647));
    return true;
  }
  async function check(current: Challenge, gen: number, action: "verify-status" | "verify-code", enteredCode?: string) {
    const abort = new AbortController();
    controller.current = abort;
    try {
      const result = await callbacks.current.request(action, {
        challengeId: current.challengeId, challengeToken: current.challengeToken,
        ...(enteredCode ? { code: enteredCode } : {}),
      }, abort.signal) as Status;
      if (gen !== generation.current) return;
      setBusy(false);
      if (!result || !["pending", "verified", "failed", "expired"].includes(result.status) || typeof result.expiresAt !== "string") {
        fail("Не удалось проверить подтверждение. Попробуйте снова."); return;
      }
      if (result.status === "failed" || result.status === "expired") {
        fail(result.status === "expired" ? "Время подтверждения истекло. Начните заново." : "Не удалось подтвердить телефон. Попробуйте снова."); return;
      }
      if (!expireAt(result.expiresAt, gen)) return;
      if (result.status === "verified") {
        if (typeof result.phoneVerification !== "string" || !result.phoneVerification) { fail("Не удалось проверить подтверждение. Попробуйте снова."); return; }
        setVerified(true);
        setMessage("Телефон подтверждён.");
        callbacks.current.onProof(result.phoneVerification, Date.parse(result.expiresAt));
      } else if (action === "verify-status") {
        // Keep the expiry timer active even if the next request never settles.
        const expiry = Date.parse(result.expiresAt);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => {
          if (gen !== generation.current) return;
          if (expiry <= Date.now()) fail("Время подтверждения истекло. Начните заново.");
          else void check(current, gen, "verify-status");
        }, Math.min(3000, Math.max(0, expiry - Date.now())));
      } else setMessage("Код ещё не подтверждён. Попробуйте снова.");
    } catch (error) {
      if (gen !== generation.current) return;
      setBusy(false);
      const failure = error as { status?: number; code?: string };
      if (failure.status === 409 && failure.code === "PHONE_CHALLENGE_EXPIRED") { fail("Время подтверждения истекло. Начните подтверждение заново."); return; }
      if (action === "verify-code" && failure.status === 422 && failure.code === "PHONE_CODE_INVALID") setMessage("Неверный код. Проверьте его и попробуйте снова.");
      else if (failure.status === 429) setMessage("Слишком много попыток. Подождите и попробуйте снова.");
      else setMessage("Не удалось связаться с сервисом подтверждения. Попробуйте снова.");
      if (action === "verify-status") {
        const expiry = Date.parse(current.expiresAt);
        if (timer.current) clearTimeout(timer.current);
        timer.current = setTimeout(() => {
          if (gen !== generation.current) return;
          if (expiry <= Date.now()) fail("Время подтверждения истекло. Начните заново.");
          else void check(current, gen, "verify-status");
        }, Math.min(3000, Math.max(0, expiry - Date.now())));
      }
    }
  }
  async function start(selected: Method) {
    invalidate();
    const gen = generation.current;
    if (!startAttempt.current || startAttempt.current.method !== selected || challenge)
      startAttempt.current = { method: selected, requestId: crypto.randomUUID() };
    const requestId = startAttempt.current.requestId;
    callbacks.current.onProof(null);
    setVerified(false); setChallenge(null); setCode(""); setMethod(selected); setMessage(""); setBusy(true);
    const abort = new AbortController(); controller.current = abort;
    try {
      const result = await callbacks.current.request("verify-start", { phone, method: selected, requestId }, abort.signal) as Challenge;
      if (generation.current !== gen) return;
      let url: URL | undefined;
      if (result?.authorizationUrl) { try { url = new URL(result.authorizationUrl); } catch { /* invalid URL */ } }
      if (!result || typeof result.challengeId !== "string" || !result.challengeId || typeof result.challengeToken !== "string" || !result.challengeToken || typeof result.expiresAt !== "string" || (selected !== "sms" && (!url || url.protocol !== "https:"))) {
        fail("Способ подтверждения временно недоступен. Попробуйте другой."); return;
      }
      if (!expireAt(result.expiresAt, gen)) return;
      setChallenge(result); setBusy(false);
      if (selected === "sms") setMessage(result.deliveryStatus === "unconfirmed" ? "Отправку не удалось подтвердить. Если код пришёл, введите его; повторная отправка станет доступна позже." : result.deliveryStatus === "sending" ? "Отправляем код." : "Запрос на отправку кода принят.");
      if (selected !== "sms") void check(result, gen, "verify-status");
    } catch (error) {
      if (generation.current !== gen) return;
      setBusy(false);
      setMessage((error as { status?: number }).status === 429 ? "Слишком много попыток. Подождите и попробуйте снова." : "Способ подтверждения временно недоступен. Попробуйте ещё раз или выберите другой.");
    }
  }
  const available = methods.filter((item): item is Method => item === "vk" || item === "telegram" || item === "sms");
  return <FieldSet>
    <FieldLegend>Подтвердите телефон</FieldLegend>
    {available.length === 0 ? <p role="status">Подтверждение телефона временно недоступно. Попробуйте записаться позже.</p> : <>
      <p className="meta">В VK и Telegram нужен аккаунт с тем же номером. Для SMS введите код из сообщения.</p>
      <div className="flex flex-wrap gap-2">
        {available.map(item => <Button type="button" key={item} variant={method === item ? "default" : "outline"} disabled={disabled || busy || !phone.trim()} onClick={() => void start(item)}>{labels[item]}</Button>)}
      </div>
      {challenge && !verified && method !== "sms" && challenge.authorizationUrl ? <p><a href={challenge.authorizationUrl} target="_blank" rel="noopener noreferrer">Открыть подтверждение в {method === "vk" ? "VK" : "Telegram"}</a></p> : null}
      {challenge && !verified && method === "sms" ? <Field>
        <FieldLabel htmlFor="phone-code">Код из SMS</FieldLabel>
        <Input id="phone-code" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} disabled={disabled || busy} onChange={event => setCode(event.target.value.replace(/\D/g, "").slice(0, 6))} />
        <Button type="button" disabled={disabled || busy || code.length !== 6} onClick={() => { setBusy(true); void check(challenge, generation.current, "verify-code", code); }}>Подтвердить</Button>
      </Field> : null}
      {message ? <p role="status" aria-live="polite">{message}</p> : null}
    </>}
  </FieldSet>;
}
