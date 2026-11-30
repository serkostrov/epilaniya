import {
  activeSessionToken,
  frontendConfig,
  sameOrigin,
} from "@/server/session";
import {
  createErrorEventPostHandler,
  errorContextResolver,
} from "@/server/error-event-context";
import { errorEventsEnabled, writeErrorEvent } from "@/server/error-events";

export const runtime = "nodejs";
export const POST = createErrorEventPostHandler({
  sameOrigin,
  authenticate: activeSessionToken,
  enabled: errorEventsEnabled,
  domain: () => frontendConfig().domain,
  resolve: (options) => errorContextResolver.resolve(options),
  write: (event, context) =>
    writeErrorEvent({
      source: "browser",
      event,
      context,
      scopeResolution: "verified",
    }),
});
