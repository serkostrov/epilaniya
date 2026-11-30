import { Suspense } from "react";
import { LoadingState } from "@/components/shared/async-state";
import { PayrollPage } from "@/features/payroll/payroll-page";

export default function Page() {
  return (
    <Suspense fallback={<LoadingState />}>
      <PayrollPage />
    </Suspense>
  );
}
