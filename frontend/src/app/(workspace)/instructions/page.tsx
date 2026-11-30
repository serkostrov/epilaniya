import type { Metadata } from "next";
import { InstructionsPage } from "@/features/instructions/instructions-page";

export const metadata: Metadata = { title: "Инструкции — Эпилания" };

// Authentication and workspace authorization belong to the parent layout.
export default async function Page({
  searchParams,
}: {
  searchParams: Promise<{ guide?: string | string[] }>;
}) {
  const { guide } = await searchParams;
  return <InstructionsPage guide={guide} />;
}
