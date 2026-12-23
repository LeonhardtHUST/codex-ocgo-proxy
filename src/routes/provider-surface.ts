/**
 * Capability-driven surface rejection for first-class provider routes.
 *
 * Route handlers ask the provider descriptor whether a client-facing surface
 * (review/compact/chat/images/embeddings/websocket/...) is implemented. When the
 * provider explicitly declares its surfaces and omits one, this returns an explicit
 * unsupported error instead of letting the request fall into Codex/Custom handling.
 */

import type { Context } from "hono";
import type { ProviderSurface } from "../opencode/providers.js";

export const PROVIDER_UNSUPPORTED_SURFACE_CODE = "provider_unsupported_surface";

export function providerUnsupportedSurfaceResponse(
  c: Context,
  providerId: string | undefined,
  surface: ProviderSurface,
  model?: string,
): Response {
  const provider = providerId ?? "unknown";
  return c.json(
    {
      type: "error",
      error: {
        type: "invalid_request_error",
        code: PROVIDER_UNSUPPORTED_SURFACE_CODE,
        message: model
          ? `Provider "${provider}" model "${model}" does not support the "${surface}" surface`
          : `Provider "${provider}" does not support the "${surface}" surface`,
        param: "model",
        provider,
        surface,
        ...(model ? { model } : {}),
      },
    },
    400,
  );
}
