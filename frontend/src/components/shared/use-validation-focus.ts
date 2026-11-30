"use client";

import { useEffect, useRef } from "react";

/** Move keyboard and visual attention to the first invalid control after submit. */
export function useValidationFocus<
  Container extends HTMLElement = HTMLFormElement,
>(errors: Record<string, string>) {
  const formRef = useRef<Container>(null);
  useEffect(() => {
    if (!Object.keys(errors).length) return;
    const invalid = formRef.current?.querySelector<HTMLElement>(
      '[aria-invalid="true"]',
    );
    if (!invalid) return;
    let parent = invalid.parentElement;
    while (parent && parent !== formRef.current) {
      if (parent instanceof HTMLDetailsElement) parent.open = true;
      parent = parent.parentElement;
    }
    const control = invalid.matches("input,textarea,select,button,[tabindex]")
      ? invalid
      : invalid.querySelector<HTMLElement>(
          "input,textarea,select,button,[tabindex]",
        );
    control?.focus({ preventScroll: true });
    invalid.scrollIntoView({ block: "center" });
  }, [errors]);
  return formRef;
}
