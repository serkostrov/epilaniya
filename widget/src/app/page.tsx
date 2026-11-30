import { BookingApp } from "@/features/booking/booking-app";

type PageProps = {
  searchParams: Promise<{ branch?: string | string[] }>;
};

export default async function Page({ searchParams }: PageProps) {
  const query = await searchParams;
  const candidate = query.branch;
  const branchId = typeof candidate === "string" && /^\d{1,30}$/.test(candidate)
    ? candidate
    : undefined;

  return (
    <BookingApp
      direct={{
        widgetId: process.env.WIDGET_ID ?? "",
        api: process.env.WIDGET_API_ORIGIN ?? "",
        branchId,
      }}
    />
  );
}
