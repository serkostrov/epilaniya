import { nativeLogoutPath } from "@/server/native-logout";
import { redirect } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  Card,
  CardContent,
  CardFooter,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Flower2 } from "lucide-react";

export default async function Login({
  searchParams,
}: {
  searchParams: Promise<{ error?: string }>;
}) {
  const { error } = await searchParams;
  if (!error) redirect("/auth/login");
  return (
    <main className="flex min-h-dvh items-center justify-center p-6">
      <div className="flex w-full max-w-md flex-col gap-8">
        <div className="flex items-center justify-center gap-3">
          <span className="flex size-12 items-center justify-center rounded-2xl bg-primary">
            <Flower2 aria-hidden className="text-primary-foreground" />
          </span>
          <span className="text-2xl font-semibold tracking-tight">
            эпилания
          </span>
        </div>
        <Card>
          <CardHeader>
            <CardTitle className="text-2xl">Вход в аккаунт</CardTitle>
          </CardHeader>
          <CardContent>
            <Alert variant="destructive">
              <AlertTitle>
                {error === "logout"
                  ? "Выход не завершён"
                  : error === "expired"
                    ? "Начните вход заново"
                    : "Не удалось войти"}
              </AlertTitle>
              <AlertDescription>
                {error === "logout"
                  ? "Повторите попытку выхода."
                  : error === "configuration"
                    ? "Вход ещё не настроен. Обратитесь к администратору."
                    : error === "expired"
                      ? "Эта попытка входа устарела или уже завершена. Нажмите «Повторить вход»."
                      : "Попробуйте ещё раз. Если ошибка повторится, обратитесь к администратору."}
              </AlertDescription>
            </Alert>
          </CardContent>
          <CardFooter>
            {error === "logout" ? (
              <form
                method="post"
                action={nativeLogoutPath() ?? "/account/crm-logout"}
                className="w-full"
              >
                <Button className="w-full" size="lg" type="submit">
                  Повторить выход
                </Button>
              </form>
            ) : (
              <Button className="w-full" size="lg" asChild>
                <a href="/auth/login">Повторить вход</a>
              </Button>
            )}
          </CardFooter>
        </Card>
      </div>
    </main>
  );
}
