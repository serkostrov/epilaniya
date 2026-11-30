import type { Instrumentation } from "next";
export const onRequestError: Instrumentation.onRequestError = async (
  error,
  request,
  context,
) => {
  if (process.env.NEXT_RUNTIME !== "nodejs") return;
  const { recordNextRequestError } = await import("./server/next-error-events");
  await recordNextRequestError(error, request, context);
};
