import type { ReactNode } from "react";

export function PageHeader({
  title,
  children,
  hideTitle = false,
}: {
  title: string;
  /** Kept for call-site compatibility; page headers stay focused on the title. */
  description?: string;
  children?: ReactNode;
  hideTitle?: boolean;
}) {
  return (
    <div className={hideTitle ? "page-header justify-end" : "page-header"}>
      {!hideTitle && (
        <div className="min-w-0">
          <h1>{title}</h1>
        </div>
      )}
      {children && (
        <div className={hideTitle ? "page-header-actions justify-end" : "page-header-actions"}>
          {children}
        </div>
      )}
    </div>
  );
}
