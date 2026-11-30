import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";

export function StaffFailedIntentNotice() {
  return (
    <Alert aria-live="polite">
      <AlertTitle>Изменения не сохранены</AlertTitle>
      <AlertDescription>Проверьте данные и сохраните ещё раз.</AlertDescription>
    </Alert>
  );
}
