"use client";
import type { ReactNode } from "react";
import { BellRing, Package } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";

export function VisitCompositionTabs({
  services,
  retail,
  defaultValue = "services",
  value,
  onValueChange,
  locked,
}: {
  services: ReactNode;
  retail: ReactNode;
  defaultValue?: "services" | "retail";
  value?: "services" | "retail";
  onValueChange?: (value: "services" | "retail") => void;
  locked?: boolean;
}) {
  return (
    <Tabs
      defaultValue={defaultValue}
      value={value}
      onValueChange={(tab) => {
        if (!locked && (tab === "services" || tab === "retail"))
          onValueChange?.(tab);
      }}
      className="min-w-0 gap-4"
    >
      <TabsList className="grid w-full grid-cols-2">
        <TabsTrigger value="services" disabled={locked && value !== "services"}>
          <BellRing aria-hidden="true" />
          Услуги
        </TabsTrigger>
        <TabsTrigger value="retail" disabled={locked && value !== "retail"}>
          <Package aria-hidden="true" />
          Товары
        </TabsTrigger>
      </TabsList>
      <TabsContent value="services" className="min-w-0">
        {services}
      </TabsContent>
      <TabsContent value="retail" className="min-w-0">
        {retail}
      </TabsContent>
    </Tabs>
  );
}
