import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TooltipProvider } from "../../components/ui/tooltip";
import {
  VisitNotificationButton,
  VisitNotificationProvider,
} from "../workspace/visit-notifications";
import { AppShell } from "./app-shell";
import {
  fullWidthWorkspace,
  readSidebarCollapsed,
  saveSidebarCollapsed,
  sidebarPreferenceKey,
} from "./sidebar-preference";

function storage() {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
  };
}

test("sidebar preference survives reopening and is isolated by user", () => {
  const saved = storage();
  saveSidebarCollapsed("operator-a", true, saved);
  assert.equal(readSidebarCollapsed("operator-a", saved), true);
  assert.equal(readSidebarCollapsed("operator-b", saved), false);
  saveSidebarCollapsed("operator-b", false, saved);
  assert.equal(readSidebarCollapsed("operator-a", saved), true);
  saveSidebarCollapsed("operator-a", false, saved);
  assert.equal(readSidebarCollapsed("operator-a", saved), false);
  assert.deepEqual([...saved.values.values()], ["0", "0"]);
  assert.notEqual(sidebarPreferenceKey("a:b"), sidebarPreferenceKey("a%3Ab"));
});

test("invalid or unavailable storage falls back without preventing a toggle", () => {
  const saved = storage();
  for (const invalid of ["true", "false", "null", "{}", "", "2"]) {
    saved.setItem(sidebarPreferenceKey("a"), invalid);
    assert.equal(readSidebarCollapsed("a", saved), false);
  }
  const unavailable = {
    getItem: () => {
      throw new Error("storage disabled");
    },
    setItem: () => {
      throw new Error("quota exceeded");
    },
  };
  assert.equal(readSidebarCollapsed("a", unavailable), false);
  assert.doesNotThrow(() => saveSidebarCollapsed("a", true, unavailable));
  assert.equal(readSidebarCollapsed("a"), false);
});

function shell(pathname: string) {
  return renderToStaticMarkup(
    createElement(TooltipProvider, {
      children: createElement(AppShell, {
        pathname,
        identity: { userId: "operator-a", name: "Анна Примерова" },
        allowedModules: ["visits", "leads"],
        children: createElement("h1", {}, "Рабочая страница"),
      }),
    }),
  );
}

test("only the journal and leads consume the full workspace width", () => {
  for (const path of ["/calendar", "/leads"]) {
    assert.equal(fullWidthWorkspace(path), true);
    assert.match(shell(path), /class="shell-content shell-content-full-width"/);
  }
  for (const path of [
    "/clients",
    "/finance",
    "/settings",
    "/overview",
    "/leads-archive",
    "/calendar/preferences",
  ]) {
    assert.equal(fullWidthWorkspace(path), false);
    assert.doesNotMatch(shell(path), /shell-content-full-width/);
  }
});

test("SSR shell keeps navigation names, a controlled toggle and logout reachable", () => {
  const markup = shell("/calendar");
  assert.match(markup, /data-sidebar="expanded"/);
  assert.match(
    markup,
    /aria-label="Свернуть меню" aria-expanded="true" aria-controls="[^"]+"/,
  );
  assert.match(markup, /aria-current="page" aria-label="Журнал"/);
  assert.match(markup, /aria-label="Сделки"/);
  assert.doesNotMatch(markup, /href="\/finance"/);
  assert.match(markup, /action="\/account\/crm-logout"/);
  assert.match(markup, /aria-label="Выйти из аккаунта"/);
  assert.match(markup, /aria-label="Открыть меню"/);
  assert.doesNotMatch(markup, /<script/);
});

test("compact unavailable notifications keep a keyboard-readable state and branch", () => {
  const markup = renderToStaticMarkup(
    createElement(TooltipProvider, {
      children: createElement(VisitNotificationProvider, {
        scope: {
          userId: "operator-a",
          networkId: "network-a",
          branchId: "branch-a",
        },
        branchName: "Демонстрационный филиал",
        children: createElement(VisitNotificationButton, {
          presentation: "icon",
        }),
      }),
    }),
  );
  assert.match(
    markup,
    /aria-label="Уведомления недоступны · Демонстрационный филиал"/,
  );
  assert.match(markup, /aria-pressed="false" aria-disabled="true"/);
  assert.doesNotMatch(markup, /disabled=""/);
  assert.match(markup, /data-size="icon"/);
});
