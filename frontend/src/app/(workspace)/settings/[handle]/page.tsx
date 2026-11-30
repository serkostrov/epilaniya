import { SettingsModule } from "@/features/pages/settings-page";
export default async function Page({
  params,
}: {
  params: Promise<{ handle: string }>;
}) {
  const { handle } = await params;
  return <SettingsModule handle={handle} />;
}
