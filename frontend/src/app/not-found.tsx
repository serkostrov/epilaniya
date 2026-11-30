import Link from "next/link";
import { Button } from "@/components/ui/button";
export default function NotFound() {
  return (
    <main className="mx-auto flex min-h-screen max-w-lg flex-col justify-center gap-6 p-8">
      <h1 className="text-2xl font-semibold">Страница не найдена</h1>
      <p className="text-muted-foreground">
        Проверьте адрес или вернитесь в журнал записи.
      </p>
      <Button asChild>
        <Link href="/calendar">Открыть журнал</Link>
      </Button>
    </main>
  );
}
