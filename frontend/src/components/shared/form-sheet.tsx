import { cn } from "cn";
import { SheetContent } from "@/components/ui/sheet";

const formSheetWidth =
  "data-[side=right]:w-full data-[side=right]:sm:w-[min(92vw,1440px)] data-[side=right]:sm:max-w-[min(92vw,1440px)]";

export const formFieldGrid =
  "lg:grid lg:grid-cols-2 lg:gap-x-8 lg:[&>*]:min-w-0 lg:[&>details]:col-span-2 lg:[&>fieldset]:col-span-2";

export function FormSheetContent({
  className,
  ...props
}: React.ComponentProps<typeof SheetContent>) {
  return <SheetContent className={cn(formSheetWidth, className)} {...props} />;
}
