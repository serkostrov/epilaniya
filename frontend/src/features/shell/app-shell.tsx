"use client";

import { useId, useLayoutEffect, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  LogOut,
  Menu,
  Flower2,
  PanelLeftClose,
  PanelLeftOpen,
} from "lucide-react";
import { Avatar, AvatarFallback } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  SheetTrigger,
} from "@/components/ui/sheet";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { navigation, type NavigationItem } from "./navigation";
import { VisitNotificationButton } from "@/features/workspace/visit-notifications";
import {
  fullWidthWorkspace,
  readSidebarCollapsed,
  saveSidebarCollapsed,
} from "./sidebar-preference";

export type AppShellProps = {
  children: ReactNode;
  pathname: string;
  identity: { name?: string; userId: string };
  allowedModules?: string[];
  navigation?: NavigationItem[];
  logoutPath?: string;
};

function Brand() {
  return (
    <div className="brand" translate="no">
      <div className="brand-mark">
        <Flower2 aria-hidden="true" />
      </div>
      <div>
        <strong>эпилания</strong>
        <p>Пространство заботы</p>
      </div>
    </div>
  );
}

function Navigation({
  items,
  pathname,
  onNavigate,
  presentation = "full",
}: {
  items: NavigationItem[];
  pathname: string;
  onNavigate?: () => void;
  presentation?: "full" | "icons";
}) {
  return (
    <nav className="shell-navigation" aria-label="Основная навигация">
      {Array.from(new Set(items.map((item) => item.group))).map((group) => (
        <div key={group} className="navigation-group">
          <p className={presentation === "icons" ? "sr-only" : undefined}>
            {group}
          </p>
          {items
            .filter((item) => item.group === group)
            .map((item) => {
              const active =
                pathname === item.href || pathname.startsWith(`${item.href}/`);
              const link = (
                <Link
                  key={item.href}
                  href={item.href}
                  className={cn(
                    "navigation-link",
                    active && "navigation-link-active",
                  )}
                  aria-current={active ? "page" : undefined}
                  aria-label={item.label}
                  onClick={onNavigate}
                >
                  <item.icon aria-hidden="true" />
                  <span
                    className={presentation === "icons" ? "sr-only" : undefined}
                  >
                    {item.label}
                  </span>
                </Link>
              );
              return presentation === "icons" ? (
                <Tooltip key={item.href}>
                  <TooltipTrigger asChild>{link}</TooltipTrigger>
                  <TooltipContent side="right" sideOffset={12}>
                    {item.label}
                  </TooltipContent>
                </Tooltip>
              ) : (
                link
              );
            })}
        </div>
      ))}
    </nav>
  );
}

function SidebarAccount({
  name,
  initials,
  logoutPath = "/account/crm-logout",
  presentation = "full",
}: {
  name: string;
  logoutPath?: string;
  initials: string;
  presentation?: "full" | "icons";
}) {
  return (
    <div className="sidebar-account">
      <div className="sidebar-account-main">
        {presentation === "icons" ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <span tabIndex={0} role="img" aria-label={name}>
                <Avatar>
                  <AvatarFallback>{initials}</AvatarFallback>
                </Avatar>
              </span>
            </TooltipTrigger>
            <TooltipContent
              side="right"
              sideOffset={12}
              className="break-words"
            >
              {name}
            </TooltipContent>
          </Tooltip>
        ) : (
          <Avatar>
            <AvatarFallback>{initials}</AvatarFallback>
          </Avatar>
        )}
        <div
          className={cn(
            "sidebar-account-name",
            presentation === "icons" && "sr-only",
          )}
        >
          <strong>{name}</strong>
          <span>Профиль</span>
        </div>
        <form action={logoutPath} method="post">
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="submit"
                variant="ghost"
                size="icon-sm"
                aria-label="Выйти из аккаунта"
              >
                <LogOut aria-hidden="true" />
              </Button>
            </TooltipTrigger>
            <TooltipContent>Выйти из аккаунта</TooltipContent>
          </Tooltip>
        </form>
      </div>
    </div>
  );
}

export function AppShell(props: AppShellProps) {
  // A new user gets a fresh mobile menu and preference before the next paint.
  return <ShellSession key={props.identity.userId} {...props} />;
}

function ShellSession({
  children,
  pathname,
  identity,
  allowedModules,
  navigation: items = navigation,
  logoutPath,
}: AppShellProps) {
  const [mobileOpen, setMobileOpen] = useState(false);
  // The server and hydration both start expanded; storage is read before paint.
  const [collapsed, setCollapsed] = useState(false);
  const desktopNavigationId = useId();
  useLayoutEffect(() => {
    setCollapsed(readSidebarCollapsed(identity.userId));
  }, [identity.userId]);
  const toggleSidebar = () => {
    const next = !collapsed;
    setCollapsed(next);
    saveSidebarCollapsed(identity.userId, next);
  };
  const available = items.filter(
    (item) =>
      !allowedModules ||
      item.modules.some((handle) => allowedModules.includes(handle)),
  );
  const name = identity.name || "Сотрудник";
  const initials = name
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((word) => word[0])
    .join("");
  return (
    <div
      className="app-shell"
      data-sidebar={collapsed ? "collapsed" : "expanded"}
    >
      <nav aria-label="Быстрый переход">
        <a className="skip-link" href="#main-content">
          Перейти к содержимому
        </a>
      </nav>
      <aside className="desktop-sidebar">
        <div className="sidebar-header">
          <Brand />
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={collapsed ? "Развернуть меню" : "Свернуть меню"}
                aria-expanded={!collapsed}
                aria-controls={desktopNavigationId}
                onClick={toggleSidebar}
              >
                {collapsed ? (
                  <PanelLeftOpen aria-hidden="true" />
                ) : (
                  <PanelLeftClose aria-hidden="true" />
                )}
              </Button>
            </TooltipTrigger>
            <TooltipContent side="right" sideOffset={12}>
              {collapsed ? "Развернуть меню" : "Свернуть меню"}
            </TooltipContent>
          </Tooltip>
        </div>
        <div id={desktopNavigationId}>
          <Navigation
            items={available}
            pathname={pathname}
            presentation={collapsed ? "icons" : "full"}
          />
        </div>
        <div className="sidebar-footer">
          <VisitNotificationButton presentation={collapsed ? "icon" : "full"} />
          <SidebarAccount
            name={name}
            initials={initials}
            logoutPath={logoutPath}
            presentation={collapsed ? "icons" : "full"}
          />
        </div>
      </aside>
      <div className="shell-workspace">
        <main
          id="main-content"
          tabIndex={-1}
          className={cn(
            "shell-content",
            fullWidthWorkspace(pathname) && "shell-content-full-width",
          )}
        >
          <div className="mobile-navigation">
            <Sheet open={mobileOpen} onOpenChange={setMobileOpen}>
              <SheetTrigger asChild>
                <Button variant="outline" size="icon" aria-label="Открыть меню">
                  <Menu aria-hidden="true" />
                </Button>
              </SheetTrigger>
              <SheetContent side="left" className="mobile-sidebar">
                <SheetHeader>
                  <SheetTitle className="sr-only">
                    Навигация Эпилании
                  </SheetTitle>
                  <SheetDescription className="sr-only">
                    Разделы рабочего пространства
                  </SheetDescription>
                  <Brand />
                </SheetHeader>
                <Navigation
                  items={available}
                  pathname={pathname}
                  onNavigate={() => setMobileOpen(false)}
                />
                <div className="sidebar-footer">
                  <VisitNotificationButton />
                  <SidebarAccount name={name} initials={initials} logoutPath={logoutPath} />
                </div>
              </SheetContent>
            </Sheet>
          </div>
          {children}
        </main>
      </div>
    </div>
  );
}
