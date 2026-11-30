import { nativeLogoutPath } from "@/server/native-logout";
import { redirect } from "next/navigation";
import { sessionToken } from "@/server/session";
import { WorkspaceProvider } from "@/features/workspace/workspace-provider";
export default async function Layout({
  children,
}: {
  children: React.ReactNode;
}) {
  if (!(await sessionToken())) redirect("/login");
  return (
    <WorkspaceProvider logoutPath={nativeLogoutPath() ?? undefined}>
      {children}
    </WorkspaceProvider>
  );
}
