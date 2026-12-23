/**
 * OpenCode bridge for the chat-completions and Anthropic-messages inbound routes.
 *
 * Those routes already translate inbound → Codex and translate the upstream stream back
 * (`handleDirectRequest`). What they lacked was a credential: the OpenCode pool owns key
 * selection, so the bridge acquires a lease, builds the protocol-aware adapter, runs the
 * direct request, and releases the lease when the body settles.
 *
 * The lease is released exactly once, either when the stream completes, when the client
 * cancels, or when the body errors.
 */

import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { OpenCodeLease, OpenCodePool, OpenCodeSession } from "../auth/opencode-pool.js";
import type { OpenCodeOutcome, OpenCodeTokens } from "../auth/opencode-usage.js";
import type { AppConfig } from "../config-schema.js";
import type { CodexResponsesRequest } from "../proxy/codex-types.js";
import { OpenCodeUpstream } from "../proxy/opencode-sidecar-upstream.js";
import { X_OPENCODE_SESSION_HEADER } from "../proxy/opencode-headers.js";
import type { UpstreamAdapter } from "../proxy/upstream-adapter.js";
import type { OpenCodeConfig } from "../opencode/config.js";
import { createOpenCodeUpstream, isOpenCodeServing } from "../opencode/dispatch.js";
import { normalizeOpenCodeError } from "../opencode/error-normalization.js";
import type { OpenCodeTier } from "../opencode/namespace.js";
import { stripOpenCodeNamespace } from "../opencode/namespace.js";
import { isRecord } from "../translation/shared-utils.js";
import { opencodeErrorResponse } from "./opencode-responses.js";
import { handleDirectRequest } from "./shared/direct-request-handler.js";
import type { HandleDirectRequestOptions } from "./shared/proxy-handler-types.js";

export interface OpenCodeBridge {
  /** Legacy OpenCode section (enabled switch + loopback fallback). */
  legacy: AppConfig["ocgo"];
  /** New OpenCode section; undefined on installations that never migrated. */
  opencode?: OpenCodeConfig;
  pool: Pick<OpenCodePool, "acquire" | "beginClientRequest">;
}

/** Session identity for pool affinity: header first, then the translated cache key. */
export function resolveOpenCodeSession(c: Context, cacheKey: string | undefined): OpenCodeSession | undefined {
  const id = c.req.header(X_OPENCODE_SESSION_HEADER)?.trim() || cacheKey?.trim() || "";
  if (!id || id.length > 256) return undefined;
  if (c.get("authRole") === "master") return { id, caller: { kind: "master" } };
  const clientKey: unknown = c.get("clientKey");
  if (isRecord(clientKey) && typeof clientKey.id === "string") {
    return { id, caller: { kind: "client_key", id: clientKey.id } };
  }
  return undefined;
}

/** Wrap a response body so the lease is released when it settles. */
export function withLeaseRelease(
  response: Response,
  lease: OpenCodeLease,
  completeOnSuccess = true,
  onFinish?: (ok: boolean) => void,
): Response {
  const body = response.body;
  if (!body) {
    if (completeOnSuccess) lease.complete();
    lease.release();
    onFinish?.(completeOnSuccess);
    return response;
  }
  let settled = false;
  const finish = (ok: boolean) => {
    if (settled) return;
    settled = true;
    if (ok && completeOnSuccess) lease.complete();
    lease.release();
    onFinish?.(ok);
  };
  const reader = body.getReader();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          finish(true);
          controller.close();
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        finish(false);
        controller.error(error);
      }
    },
    cancel(reason) {
      finish(false);
      return reader.cancel(reason);
    },
  });
  return new Response(stream, { status: response.status, headers: response.headers });
}

export interface OpenCodeDirectOptions {
  c: Context;
  bridge: OpenCodeBridge;
  route: { resolvedModel: string; modelId?: string; tier?: string };
  proxyReq: HandleDirectRequestOptions["req"];
  codexRequest: CodexResponsesRequest;
  fmt: HandleDirectRequestOptions["fmt"];
}

/**
 * Serve one chat/messages request through the OpenCode provider family.
 * Returns a fully-formed response (including error responses) so callers can `return`.
 */
export async function handleOpenCodeDirect(options: OpenCodeDirectOptions): Promise<Response> {
  const { c, bridge, route } = options;
  if (!isOpenCodeServing({ legacyEnabled: bridge.legacy.enabled, opencode: bridge.opencode })) {
    return opencodeErrorResponse(c, 503, "ocgo_unavailable", "OpenCode is not available");
  }

  const bareId = route.modelId ?? stripOpenCodeNamespace(route.resolvedModel, { legacyOpenCode: true }) ?? "";
  if (!bareId) return opencodeErrorResponse(c, 400, "ocgo_invalid_model", "Invalid OpenCode model ID");

  const finishRequest = bridge.pool.beginClientRequest();
  let requestFinished = false;
  const finishClient = (outcome: OpenCodeOutcome) => {
    if (requestFinished) return;
    requestFinished = true;
    finishRequest(outcome);
  };
  const fail = (status: ContentfulStatusCode, code: string, message: string): Response => {
    finishClient(c.req.raw.signal.aborted ? "cancelled" : "failed");
    return opencodeErrorResponse(c, status, code, message);
  };

  const tier = route.tier as OpenCodeTier | undefined;
  const session = resolveOpenCodeSession(c, options.codexRequest.prompt_cache_key ?? undefined);
  const selection = bridge.pool.acquire(bareId, session);
  if (selection.kind === "busy") {
    return fail(503, "ocgo_busy", "OpenCode credentials for this model are busy");
  }
  if (selection.kind === "backoff") {
    c.header("Retry-After", String(selection.retryAfterSeconds));
    return fail(429, "ocgo_backoff", "OpenCode credentials for this model are temporarily unavailable");
  }
  if (selection.kind !== "selected") {
    return fail(503, "ocgo_no_credential", "No OpenCode credential is available for this model");
  }

  let lease = selection.lease;

  const buildUpstream = (apiKey: string): UpstreamAdapter => bridge.opencode
    ? createOpenCodeUpstream({
        config: bridge.opencode,
        modelId: bareId,
        tier,
        apiKey,
        ...(session ? { sessionId: session.id } : {}),
      })
    : new OpenCodeUpstream(bridge.legacy.base_url, apiKey, bridge.legacy.timeout_seconds);

  // The adapters normalize reasoning effort themselves; keep the caller's model
  // reference intact and only swap the model shown to the direct handler.
  const codexRequest: typeof options.codexRequest = { ...options.codexRequest, model: route.resolvedModel };
  const directReq: HandleDirectRequestOptions["req"] = {
    ...options.proxyReq,
    model: route.resolvedModel,
    codexRequest,
  };

  for (let attempt = 0; attempt < 2; attempt++) {
    let upstream: UpstreamAdapter;
    try {
      upstream = buildUpstream(lease.apiKey);
    } catch {
      lease.release();
      return fail(502, "ocgo_request_failed", "OpenCode upstream could not be prepared");
    }
    const settle = lease.beginAttempt();
    let usage: OpenCodeTokens | undefined;
    try {
      const response = await handleDirectRequest({
        c,
        upstream,
        req: directReq,
        fmt: options.fmt,
        rethrowUpstreamErrors: true,
        onUsage: (info) => {
          usage = {
            inputTokens: info.input_tokens,
            outputTokens: info.output_tokens,
            ...(info.cached_tokens !== undefined ? { cachedTokens: info.cached_tokens } : {}),
          };
        },
      });
      if (options.codexRequest.stream !== true) {
        if (response.ok) {
          lease.complete();
          settle("succeeded", usage);
          finishClient("succeeded");
        } else {
          settle("failed");
          finishClient("failed");
        }
        lease.release();
        return response;
      }
      return withLeaseRelease(response, lease, response.ok, (ok) => {
        const outcome: OpenCodeOutcome = ok
          ? "succeeded"
          : c.req.raw.signal.aborted ? "cancelled" : "failed";
        settle(outcome, usage);
        finishClient(outcome);
      });
    } catch (error) {
      settle(c.req.raw.signal.aborted ? "cancelled" : "failed");
      const info = normalizeOpenCodeError(error);
      if (info && !c.req.raw.signal.aborted) {
        lease.reportFailure(info.failure, info.retryAfterSeconds);
      }
      const canRetry = attempt === 0 && info?.retryable && !c.req.raw.signal.aborted;
      const requireIndependentGroup = info?.requireIndependentGroup ?? false;
      if (canRetry && (!requireIndependentGroup || lease.quotaGroup)) {
        const previous = lease;
        previous.release();
        const replacement = bridge.pool.acquire(bareId, session, { previous, requireIndependentGroup });
        if (replacement.kind === "selected") {
          lease = replacement.lease;
          continue;
        }
      }
      lease.release();
      if (c.req.raw.signal.aborted) {
        return fail(499 as ContentfulStatusCode, "ocgo_cancelled", "OpenCode request cancelled");
      }
      if (info) {
        if (info.retryAfterSeconds !== undefined) c.header("Retry-After", String(info.retryAfterSeconds));
        return fail(
          info.status as ContentfulStatusCode,
          info.code,
          info.message,
        );
      }
      const status = (error as { status?: number }).status;
      return fail(
        (typeof status === "number" && status >= 400 ? status : 502) as ContentfulStatusCode,
        "ocgo_request_failed",
        "OpenCode request did not complete",
      );
    }
  }
  lease.release();
  return fail(502, "ocgo_request_failed", "OpenCode request did not complete");
}
