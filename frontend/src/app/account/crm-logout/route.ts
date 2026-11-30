import { postLogout } from "@/server/native-logout";

export const POST = (request: Request) =>
  postLogout(request, "/account/crm-logout");
