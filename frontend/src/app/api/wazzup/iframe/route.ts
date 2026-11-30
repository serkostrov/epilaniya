import { NextResponse } from "next/server";
import {
  activeSessionToken,
  frontendConfig,
  sameOrigin,
} from "@/server/session";
import { boundedBody } from "@/server/transport";

const reply = (status: number, code: string, message: string) =>
  NextResponse.json(
    { error: { code, message } },
    { status, headers: { "Cache-Control": "no-store" } },
  );

export async function POST(request: Request) {
  if (!sameOrigin(request))
    return reply(403, "FORBIDDEN", "Запрос с другого сайта запрещён");
  const session = await activeSessionToken();
  if (session.kind === "missing")
    return reply(401, "UNAUTHENTICATED", "Войдите в рабочее пространство");
  if (session.kind === "unavailable")
    return reply(503, "AUTH_UNAVAILABLE", "Проверка сессии недоступна");

  let body;
  try {
    body = JSON.parse(await boundedBody(request, 4096));
  } catch {
    return reply(422, "INVALID_REQUEST", "Неверные параметры чата");
  }
  if (
    !body ||
    Array.isArray(body) ||
    typeof body !== "object" ||
    Object.keys(body).some(
      (key) => !["networkId", "leadId", "threadId"].includes(key),
    )
  )
    return reply(422, "INVALID_REQUEST", "Неверные параметры чата");
  const { leadId, threadId } = body;
  if (
    (leadId !== undefined &&
      (typeof leadId !== "string" || !/^\d+$/.test(leadId))) ||
    (threadId !== undefined &&
      (leadId === undefined ||
        typeof threadId !== "string" ||
        !/^\d+$/.test(threadId)))
  )
    return reply(422, "INVALID_REQUEST", "Неверные параметры чата");
  const networkId = body?.networkId;
  if (typeof networkId !== "string" || !/^\d+$/.test(networkId))
    return reply(422, "INVALID_NETWORK", "Укажите рабочую сеть");
  const apiKey = process.env.EPILANIYA_WAZZUP_IFRAME_TOKEN;
  if (!apiKey)
    return reply(503, "WAZZUP_NOT_CONFIGURED", "Чаты пока не подключены");

  const headers = { Authorization: `Bearer ${session.token}` };
  try {
    const domain = frontendConfig().domain;
    const meResponse = await fetch(new URL("/v1/me", domain), {
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(12000),
    });
    if (!meResponse.ok) return reply(403, "FORBIDDEN", "Нет доступа к чатам");
    const me = await meResponse.json();
    if (!me?.networks?.includes(networkId) || !/^\d+$/.test(me.userId))
      return reply(403, "FORBIDDEN", "Нет доступа к этой сети");

    const schemaResponse = await fetch(
      new URL(`/v1/schema?networkId=${encodeURIComponent(networkId)}`, domain),
      { headers, cache: "no-store", signal: AbortSignal.timeout(12000) },
    );
    if (!schemaResponse.ok)
      return reply(403, "FORBIDDEN", "Нет доступа к чатам");
    const schema = await schemaResponse.json();
    if (
      schema?.actor?.id !== me.userId ||
      !schema?.permissions?.readableModules?.includes(
        "communication_threads",
      ) ||
      !(
        schema?.actor?.superuser === true ||
        schema?.actor?.roles?.includes("epilaniya-administrator")
      )
    )
      return reply(403, "FORBIDDEN", "Нет доступа к чатам");

    let activeChat:
      { channelId: string; chatType: string; chatId: string } | undefined;
    if (leadId !== undefined) {
      const targetResponse = await fetch(
        new URL(
          `/v1/leads/${leadId}/wazzup-chats?networkId=${encodeURIComponent(networkId)}`,
          domain,
        ),
        {
          headers,
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(12000),
        },
      );
      if (!targetResponse.ok)
        return reply(
          targetResponse.status === 404 ? 404 : 403,
          "CHAT_ACCESS_DENIED",
          "Нет доступа к чату сделки",
        );
      const targets = await targetResponse.json();
      if (!Array.isArray(targets?.chats) || targets.chats.length > 100)
        return reply(
          502,
          "WAZZUP_RESPONSE_INVALID",
          "Не удалось определить чат сделки",
        );
      const chats = targets.chats as {
        threadId: string;
        label: string;
        channelId: string;
        chatType: string;
        chatId: string;
      }[];
      if (!chats.length)
        return reply(
          404,
          "LINKED_CHAT_NOT_FOUND",
          "У сделки нет связанного чата Wazzup",
        );
      if (threadId === undefined && chats.length > 1)
        return NextResponse.json(
          {
            error: { code: "CHOOSE_CHAT", message: "Выберите чат сделки" },
            chats: chats.map((chat) => ({
              threadId: chat.threadId,
              label: chat.label,
            })),
          },
          { status: 409, headers: { "Cache-Control": "no-store" } },
        );
      const chat =
        threadId === undefined
          ? chats[0]
          : chats.find((chat) => chat.threadId === threadId);
      if (!chat)
        return reply(
          403,
          "CHAT_ACCESS_DENIED",
          "Нет доступа к этому чату сделки",
        );
      if (
        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(
          chat.channelId,
        ) ||
        chat.chatType !== "telegram" ||
        typeof chat.chatId !== "string" ||
        !chat.chatId ||
        chat.chatId.length > 200 ||
        /[\s:\u0000-\u001f\u007f]/u.test(chat.chatId)
      )
        return reply(
          502,
          "WAZZUP_RESPONSE_INVALID",
          "Не удалось определить чат сделки",
        );
      // The iframe key must belong to the account that owns this exact channel.
      const channelsResponse = await fetch(
        "https://api.wazzup24.com/v3/channels",
        {
          headers: { Authorization: `Bearer ${apiKey}` },
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(12000),
        },
      );
      if (!channelsResponse.ok)
        return reply(
          502,
          "WAZZUP_UNAVAILABLE",
          "Не удалось проверить канал Wazzup",
        );
      const channels = await channelsResponse.json();
      if (
        !Array.isArray(channels) ||
        !channels.some(
          (channel) =>
            typeof channel?.channelId === "string" &&
            channel.channelId.toLowerCase() === chat.channelId.toLowerCase(),
        )
      )
        return reply(
          403,
          "CHAT_ACCOUNT_MISMATCH",
          "Канал сделки не подключён к этому окну Wazzup",
        );
      activeChat = {
        channelId: chat.channelId,
        chatType: chat.chatType,
        chatId: chat.chatId,
      };
    }
    const user = { id: me.userId, name: String(me.name || me.userId) };
    const syncResponse = await fetch("https://api.wazzup24.com/v3/users", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify([user]),
      cache: "no-store",
      signal: AbortSignal.timeout(12000),
    });
    if (!syncResponse.ok)
      return reply(
        502,
        "WAZZUP_USER_SYNC_FAILED",
        "Не удалось подключить сотрудника к Wazzup",
      );

    const response = await fetch("https://api.wazzup24.com/v3/iframe", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        user,
        scope: activeChat ? "card" : "global",
        ...(activeChat
          ? {
              filter: [
                { chatType: activeChat.chatType, chatId: activeChat.chatId },
              ],
              activeChat,
            }
          : {}),
        options: { useDealsEvents: true },
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok)
      return reply(502, "WAZZUP_UNAVAILABLE", "Не удалось открыть чаты Wazzup");
    const result = await response.json();
    const url = new URL(result?.url);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      (url.port && url.port !== "443") ||
      (url.hostname !== "app.wazzup24.com" &&
        !url.hostname.endsWith(".wazzup24.com"))
    )
      return reply(
        502,
        "WAZZUP_RESPONSE_INVALID",
        "Не удалось открыть чаты Wazzup",
      );
    return NextResponse.json(
      { url: url.toString() },
      {
        headers: {
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        },
      },
    );
  } catch {
    return reply(502, "WAZZUP_UNAVAILABLE", "Не удалось открыть чаты Wazzup");
  }
}
