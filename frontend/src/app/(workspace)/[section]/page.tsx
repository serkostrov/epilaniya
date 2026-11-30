import { notFound, redirect } from "next/navigation";
import { SectionPage } from "@/features/pages/section-page";
import { lists } from "@/features/records/catalog";
import { legacyFinancePayrollTarget } from "@/features/finance/finance-route";
export default async function Page({
  params,
  searchParams,
}: {
  params: Promise<{ section: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { section } = await params;
  if (!lists[section]) notFound();
  if (section === "finance") {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(await searchParams)) {
      for (const item of Array.isArray(value)
        ? value
        : value === undefined
          ? []
          : [value])
        query.append(key, item);
    }
    const destination = legacyFinancePayrollTarget(query);
    if (destination) redirect(destination);
  }
  return <SectionPage section={section} />;
}
