/**
 * OpenCode bridge for provider family inbound routes.
 *
 * All format-based routes (chat / messages / Gemini) go through one generalized
 * `handleOpenCodeWithFormat` so credential leasing, key switching, error normalization,
 * logging, client-key usage and the persistent usage ledger cannot drift between routes.
 * JSON passthrough surfaces (images / embeddings) use `handleOpenCodeJson`.
 */

import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { randomUUID } from "node:crypto";
import type { OpenCodeLease, OpenCodePool, OpenCodeSession } from "../auth/opencode-pool.js";
import type { OpenCodeOutcome, OpenCodeTokens } from "../auth/opencode-usage.js";
import type { AppConfig } from "../config-schema.js";
import type { CodexResponsesRequest } from "../proxy/codex-types.js";
import { OpenCodeUpstream } from "../proxy/opencode-sidecar-upstream.js";
import { X_OPENCODE_SESSION_HEADER } from "../proxy/opencode-headers.js";
import type { UpstreamAdapter } from "../proxy/upstream-adapter.js";
import type { OpenCodeConfig } from "../opencode/config.js";
import { createOpenCodeUpstream, isOpenCodeServing } from "../opencode/dispatch.js";
import { normalizeOpenCodeError, normalizeOpenCodeUpstreamError } from "../opencode/error-normalization.js";
import type { OpenCodeTier } from "../opencode/namespace.js";
import { stripOpenCodeNamespace } from "../opencode/namespace.js";
import { recordOpenCodeUsage, type OpenCodeUsageAttempt } from "../opencode/usage-store.js";
import { enqueueLogEntry } from "../logs/entry.js";
import { isRecord } from "../translation/shared-utils.js";
import { recordClientKeyUsage, validateClientKeyModel } from "./shared/proxy-handler-utils.js";
import { opencodeErrorResponse } from "./opencode-responses.js";
import { handleDirectRequest } from "./shared/direct-request-handler.js";
import type { HandleDirectRequestOptions } from "./shared/proxy-handler-types.js";
import { getOpenCodeCatalog } from "../opencode/catalog-runtime.js";
import { resolveEntryForTier } from "../opencode/dispatch.js";
import { resolveWireProtocol } from "../opencode/adapter.js";
import { buildOpenCodeSessionId, buildProjectId, deriveCacheIdentity } from "../opencode/cache-identity.js";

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
  route: { resolvedModel: string; modelId?: string; tier?: string; providerId?: string };
  proxyReq: HandleDirectRequestOptions["req"];
  codexRequest: CodexResponsesRequest;
  fmt: HandleDirectRequestOptions["fmt"];
}

export interface OpenCodeFormatOptions {
  c: Context;
  bridge: OpenCodeBridge;
  route: { resolvedModel: string; modelId?: string; tier?: string; providerId?: string };
  /** Client-facing surface label for the usage ledger. */
  surface: string;
  fmt: HandleDirectRequestOptions["fmt"];
  /** Build the translated Codex request for the resolved namespace model. */
  buildCodexRequest: (resolvedModel: string) => CodexResponsesRequest;
  /** Build the direct-request descriptor (model, streaming flags, tuple schema...). */
  buildProxyReq: (resolvedModel: string, codexRequest: CodexResponsesRequest) => HandleDirectRequestOptions["req"];
  /** Egress log path (defaults to the request path). */
  logPath?: string;
}

function providerIdForRoute(route: { providerId?: string; tier?: string }): string {
  if (route.providerId) return route.providerId;
  if (route.tier === "go") return "opencode-go";
  if (route.tier === "zen-free") return "opencode-zen-free";
  return "opencode-zen";
}

function openCodeTokensFromUsage(usage: { input_tokens?: number; output_tokens?: number; cached_tokens?: number } | undefined): OpenCodeTokens | undefined {
  if (!usage) return undefined;
  const out: OpenCodeTokens = {};
  if (typeof usage.input_tokens === "number") out.inputTokens = usage.input_tokens;
  if (typeof usage.output_tokens === "number") out.outputTokens = usage.output_tokens;
  if (typeof usage.cached_tokens === "number") out.cachedTokens = usage.cached_tokens;
  return Object.keys(out).length > 0 ? out : undefined;
}

function resolveWireForRoute(route: { tier?: string; modelId?: string; resolvedModel?: string }): string | undefined {
  try {
    const modelId = route.modelId ?? stripOpenCodeNamespace(route.resolvedModel ?? "", { legacyOpenCode: true }) ?? undefined;
    if (!modelId) return undefined;
    const tier = route.tier === "go" || route.tier === "zen" || route.tier === "zen-free" ? route.tier : undefined;
    const entry = resolveEntryForTier(getOpenCodeCatalog(), tier, modelId);
    return resolveWireProtocol(entry);
  } catch {
    return undefined;
  }
}

/**
 * Generalized format-route handler: leases a credential, runs any `FormatAdapter`
 * through `handleDirectRequest`, switches key once on a pre-commit structured
 * rejection, and records logs/metrics/usage exactly once per client request.
 */
export async function handleOpenCodeWithFormat(options: OpenCodeFormatOptions): Promise<Response> {
  const { c, bridge, route, fmt } = options;
  if (!isOpenCodeServing({ legacyEnabled: bridge.legacy.enabled, opencode: bridge.opencode })) {
    return opencodeErrorResponse(c, 503, "ocgo_unavailable", "OpenCode is not available");
  }

  const bareId = route.modelId ?? stripOpenCodeNamespace(route.resolvedModel, { legacyOpenCode: true }) ?? "";
  if (!bareId) return opencodeErrorResponse(c, 400, "ocgo_invalid_model", "Invalid OpenCode model ID");

  const requestId = c.get("requestId") ?? randomUUID().slice(0, 8);
  c.set("requestId", requestId);
  const startMs = Date.now();
  const surface = options.surface;
  const providerId = providerIdForRoute(route);
  const wire = resolveWireForRoute(route);
  const attempts: OpenCodeUsageAttempt[] = [];
  const finishRequest = bridge.pool.beginClientRequest();
  let requestFinished = false;
  let terminalOutcome: OpenCodeOutcome = "failed";
  let terminalStatus = 502;
  let terminalErrorCode: string | undefined;
  let clientUsage: OpenCodeTokens | undefined;
  const finishClient = (outcome: OpenCodeOutcome) => {
    if (requestFinished) return;
    requestFinished = true;
    terminalOutcome = outcome;
    finishRequest(outcome);
    recordOpenCodeUsage({
      requestId,
      providerId,
      model: bareId,
      surface,
      ...(wire ? { wire } : {}),
      outcome,
      status: terminalStatus,
      latencyMs: Date.now() - startMs,
      ...(clientUsage ? { tokens: clientUsage } : {}),
      ...(terminalErrorCode ? { errorCode: terminalErrorCode } : {}),
      upstreamAttempts: attempts,
    });
  };
  const fail = (status: ContentfulStatusCode, code: string, message: string): Response => {
    terminalStatus = status;
    terminalErrorCode = code;
    finishClient(c.req.raw.signal.aborted ? "cancelled" : "failed");
    return opencodeErrorResponse(c, status, code, message);
  };

  const tier = route.tier as OpenCodeTier | undefined;
  const seedCodexRequest = options.buildCodexRequest(route.resolvedModel);
  const session = resolveOpenCodeSession(c, seedCodexRequest.prompt_cache_key ?? undefined);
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

  for (let attempt = 0; attempt < 2; attempt++) {
    let upstream: UpstreamAdapter;
    try {
      upstream = buildUpstream(lease.apiKey);
    } catch {
      lease.release();
      return fail(502, "ocgo_request_failed", "OpenCode upstream could not be prepared");
    }
    const codexRequest: CodexResponsesRequest = { ...seedCodexRequest, model: route.resolvedModel };
    const directReq: HandleDirectRequestOptions["req"] = {
      ...options.buildProxyReq(route.resolvedModel, codexRequest),
      model: route.resolvedModel,
      codexRequest,
    };
    const settle = lease.beginAttempt();
    const attemptStarted = Date.now();
    const attemptRecord: OpenCodeUsageAttempt = {
      index: attempt,
      credentialId: lease.credentialId,
      outcome: "failed",
      status: 0,
      latencyMs: 0,
    };
    attempts.push(attemptRecord);
    let usage: OpenCodeTokens | undefined;
    try {
      const response = await handleDirectRequest({
        c,
        upstream,
        req: directReq,
        fmt,
        rethrowUpstreamErrors: true,
        onUsage: (info) => {
          const tokens = openCodeTokensFromUsage(info);
          if (tokens) clientUsage = tokens;
          usage = tokens;
        },
      });
      attemptRecord.status = response.status;
      attemptRecord.latencyMs = Date.now() - attemptStarted;
      if (directReq.isStreaming !== true) {
        if (response.ok) {
          lease.complete();
          settle("succeeded", usage);
          attemptRecord.outcome = "succeeded";
          if (usage) attemptRecord.tokens = usage;
          terminalStatus = response.status;
          finishClient("succeeded");
        } else {
          settle("failed");
          terminalStatus = response.status;
          finishClient("failed");
        }
        lease.release();
        return response;
      }
      return withLeaseRelease(response, lease, response.ok, (ok) => {
        const outcome: OpenCodeOutcome = ok
          ? "succeeded"
          : c.req.raw.signal.aborted ? "cancelled" : "failed";
        attemptRecord.outcome = outcome;
        attemptRecord.status = ok ? response.status : (outcome === "cancelled" ? 499 : 502);
        attemptRecord.latencyMs = Date.now() - attemptStarted;
        if (usage) attemptRecord.tokens = usage;
        settle(outcome, usage);
        terminalStatus = attemptRecord.status;
        if (!ok) terminalErrorCode = outcome === "cancelled" ? "ocgo_cancelled" : "ocgo_stream_failed";
        finishClient(outcome);
      });
    } catch (error) {
      const outcome: OpenCodeOutcome = c.req.raw.signal.aborted ? "cancelled" : "failed";
      settle(outcome);
      attemptRecord.outcome = outcome;
      attemptRecord.latencyMs = Date.now() - attemptStarted;
      const info = normalizeOpenCodeError(error);
      attemptRecord.status = info?.status ?? ((error as { status?: number }).status ?? 502);
      attemptRecord.errorCode = info?.code ?? "ocgo_request_failed";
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
        return fail(info.status as ContentfulStatusCode, info.code, info.message);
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

/** Back-compat wrapper used by chat/messages. */
export async function handleOpenCodeDirect(options: OpenCodeDirectOptions): Promise<Response> {
  const surface = options.c.req.path === "/v1/chat/completions" ? "chat" : "messages";
  return handleOpenCodeWithFormat({
    c: options.c,
    bridge: options.bridge,
    route: options.route,
    surface,
    fmt: options.fmt,
    buildCodexRequest: () => options.codexRequest,
    buildProxyReq: () => options.proxyReq,
  });
}

// ── JSON passthrough surfaces (images / embeddings) ─────────────────

export interface OpenCodeJsonOptions {
  c: Context;
  bridge: OpenCodeBridge;
  route: { resolvedModel: string; modelId?: string; tier?: string; providerId?: string };
  surface: string;
  clientModel: string;
  /** Build the upstream URL for a credential-independent attempt. */
  buildUrl: () => string;
  /** Build the JSON request body for the attempt. */
  buildBody: () => Record<string, unknown>;
  /** Upstream HTTP method (defaults to POST). */
  method?: string;
  /** Optional wire label for ledger/logging. */
  wire?: string;
  /** Request path shown in egress logs. */
  logPath?: string;
}

function jsonTokens(record: Record<string, unknown> | undefined): OpenCodeTokens | undefined {
  const usage = isRecord(record?.usage) ? record.usage : undefined;
  const out: OpenCodeTokens = {};
  const input = typeof usage?.prompt_tokens === "number" ? usage.prompt_tokens
    : typeof usage?.input_tokens === "number" ? usage.input_tokens : undefined;
  const output = typeof usage?.completion_tokens === "number" ? usage.completion_tokens
    : typeof usage?.output_tokens === "number" ? usage.output_tokens : undefined;
  if (input !== undefined) out.inputTokens = input;
  if (output !== undefined) out.outputTokens = output;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Serve one JSON surface through the OpenCode credential pool: same lease/retry,
 * error normalization, logging, client-key usage and persistent ledger as format routes.
 */
export async function handleOpenCodeJson(options: OpenCodeJsonOptions): Promise<Response> {
  const { c, bridge, route } = options;
  if (!isOpenCodeServing({ legacyEnabled: bridge.legacy.enabled, opencode: bridge.opencode })) {
    return opencodeErrorResponse(c, 503, "ocgo_unavailable", "OpenCode is not available");
  }
  const bareId = route.modelId ?? stripOpenCodeNamespace(route.resolvedModel, { legacyOpenCode: true }) ?? "";
  if (!bareId) return opencodeErrorResponse(c, 400, "ocgo_invalid_model", "Invalid OpenCode model ID");
  const modelCheck = validateClientKeyModel(c, options.clientModel);
  if (!modelCheck.allowed) {
    return c.json({
      type: "error",
      error: { type: "invalid_request_error", code: "model_not_allowed", message: modelCheck.message, param: "model" },
    }, 403);
  }

  const requestId = c.get("requestId") ?? randomUUID().slice(0, 8);
  c.set("requestId", requestId);
  const startMs = Date.now();
  const providerId = providerIdForRoute(route);
  const attempts: OpenCodeUsageAttempt[] = [];
  const finishRequest = bridge.pool.beginClientRequest();
  let requestFinished = false;
  let terminalStatus = 502;
  let terminalErrorCode: string | undefined;
  let clientUsage: OpenCodeTokens | undefined;
  let egressLogged = false;
  const logEgress = (provider: string, status: number, path: string, extra: Record<string, unknown> = {}) => {
    egressLogged = true;
    enqueueLogEntry({
      requestId,
      direction: "egress",
      method: options.method ?? "POST",
      path,
      model: route.resolvedModel,
      provider,
      status,
      latencyMs: Date.now() - startMs,
      stream: false,
      request: { model: route.resolvedModel },
      ...extra,
    });
  };
  const finalize = (outcome: OpenCodeOutcome, status: number, errorCode?: string) => {
    terminalStatus = status;
    if (errorCode) terminalErrorCode = errorCode;
    if (requestFinished) return;
    requestFinished = true;
    finishRequest(outcome);
    recordOpenCodeUsage({
      requestId,
      providerId,
      model: bareId,
      surface: options.surface,
      ...(options.wire ? { wire: options.wire } : {}),
      outcome,
      status: terminalStatus,
      latencyMs: Date.now() - startMs,
      ...(clientUsage ? { tokens: clientUsage } : {}),
      ...(terminalErrorCode ? { errorCode: terminalErrorCode } : {}),
      upstreamAttempts: attempts,
    });
  };
  const fail = (status: ContentfulStatusCode, code: string, message: string): Response => {
    const outcome: OpenCodeOutcome = c.req.raw.signal.aborted ? "cancelled" : "failed";
    finalize(outcome, status, code);
    return opencodeErrorResponse(c, status, code, message);
  };

  const tier = route.tier as OpenCodeTier | undefined;
  const session = resolveOpenCodeSession(c, undefined);
  const selection = bridge.pool.acquire(bareId, session);
  if (selection.kind === "busy") return fail(503, "ocgo_busy", "OpenCode credentials for this model are busy");
  if (selection.kind === "backoff") {
    c.header("Retry-After", String(selection.retryAfterSeconds));
    return fail(429, "ocgo_backoff", "OpenCode credentials for this model are temporarily unavailable");
  }
  if (selection.kind !== "selected") return fail(503, "ocgo_no_credential", "No OpenCode credential is available for this model");

  let lease = selection.lease;
  for (let attempt = 0; attempt < 2; attempt++) {
    const settle = lease.beginAttempt();
    const attemptStarted = Date.now();
    const attemptRecord: OpenCodeUsageAttempt = {
      index: attempt,
      credentialId: lease.credentialId,
      outcome: "failed",
      status: 0,
      latencyMs: 0,
    };
    attempts.push(attemptRecord);
    const path = options.logPath ?? c.req.path;
    try {
      const upstream = bridge.opencode
        ? createOpenCodeUpstream({
            config: bridge.opencode,
            modelId: bareId,
            tier,
            apiKey: lease.apiKey,
            ...(session ? { sessionId: session.id } : {}),
          })
        : undefined;
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Authorization": `Bearer ${lease.apiKey}`,
        "x-opencode-client": "cli",
        "user-agent": "opencode/1.0.0",
      };
      const cacheConfig = bridge.opencode;
      if (cacheConfig?.cache_header_aggregation) {
        const upstream = resolveEntryForTier(getOpenCodeCatalog(), tier, bareId)?.upstream ?? tier ?? "zen";
        const identity = deriveCacheIdentity({
          ...(session?.id ? { clientSessionId: session.id } : {}),
          model: bareId,
          upstream,
        });
        headers[X_OPENCODE_SESSION_HEADER] = buildOpenCodeSessionId(identity);
        if (cacheConfig.project_seed) headers["x-opencode-project"] = buildProjectId(cacheConfig.project_seed);
      } else {
        if (session?.id) headers[X_OPENCODE_SESSION_HEADER] = session.id;
        if (cacheConfig?.project_seed) headers["x-opencode-project"] = buildProjectId(cacheConfig.project_seed);
      }
      const response = await fetch(options.buildUrl(), {
        method: options.method ?? "POST",
        headers,
        body: JSON.stringify(options.buildBody()),
        signal: c.req.raw.signal,
      });
      attemptRecord.status = response.status;
      attemptRecord.latencyMs = Date.now() - attemptStarted;
      const providerTag = upstream?.tag ?? `opencode-${tier ?? "zen"}`;
      logEgress(providerTag, response.status, path);
      if (response.ok) {
        let parsed: Record<string, unknown> | undefined;
        const text = await response.text();
        try { parsed = JSON.parse(text) as Record<string, unknown>; } catch { parsed = undefined; }
        clientUsage = jsonTokens(parsed);
        if (clientUsage) attemptRecord.tokens = clientUsage;
        lease.complete();
        settle("succeeded", clientUsage);
        attemptRecord.outcome = "succeeded";
        lease.release();
        finalize("succeeded", response.status);
        recordClientKeyUsage(c, options.clientModel, clientUsage ? {
          input_tokens: clientUsage.inputTokens ?? 0,
          output_tokens: clientUsage.outputTokens ?? 0,
          ...(clientUsage.cachedTokens !== undefined ? { cached_tokens: clientUsage.cachedTokens } : {}),
        } : undefined);
        return new Response(text, {
          status: response.status,
          headers: { "Content-Type": response.headers.get("content-type") ?? "application/json" },
        });
      }
      const raw = await response.text().catch(() => "");
      let body: unknown = raw;
      try { body = raw ? JSON.parse(raw) : raw; } catch { /* keep text */ }
      const retryAfterHeader = response.headers.get("retry-after");
      const retryAfter = retryAfterHeader && Number.isFinite(Number(retryAfterHeader))
        ? Math.max(1, Math.round(Number(retryAfterHeader))) : undefined;
      const info = normalizeOpenCodeUpstreamError(response.status, body, retryAfter);
      attemptRecord.status = info.status;
      attemptRecord.errorCode = info.code;
      settle("failed");
      if (info.retryable && !c.req.raw.signal.aborted) lease.reportFailure(info.failure, info.retryAfterSeconds);
      const canRetry = attempt === 0 && info.retryable && !c.req.raw.signal.aborted;
      const requireIndependentGroup = info.requireIndependentGroup;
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
      if (c.req.raw.signal.aborted) return fail(499 as ContentfulStatusCode, "ocgo_cancelled", "OpenCode request cancelled");
      if (info.retryAfterSeconds !== undefined) c.header("Retry-After", String(info.retryAfterSeconds));
      return fail(info.status as ContentfulStatusCode, info.code, info.message);
    } catch (error) {
      const outcome: OpenCodeOutcome = c.req.raw.signal.aborted ? "cancelled" : "failed";
      const info = normalizeOpenCodeError(error);
      attemptRecord.outcome = outcome;
      attemptRecord.status = info?.status ?? 502;
      attemptRecord.latencyMs = Date.now() - attemptStarted;
      attemptRecord.errorCode = info?.code ?? "ocgo_request_failed";
      if (!egressLogged) logEgress(`opencode-${tier ?? "zen"}`, attemptRecord.status, path, { error: info?.message ?? "OpenCode request failed" });
      settle(outcome);
      if (info && !c.req.raw.signal.aborted) lease.reportFailure(info.failure, info.retryAfterSeconds);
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
      if (c.req.raw.signal.aborted) return fail(499 as ContentfulStatusCode, "ocgo_cancelled", "OpenCode request cancelled");
      if (info) {
        if (info.retryAfterSeconds !== undefined) c.header("Retry-After", String(info.retryAfterSeconds));
        return fail(info.status as ContentfulStatusCode, info.code, info.message);
      }
      return fail(502, "ocgo_request_failed", "OpenCode request did not complete");
    }
  }
  lease.release();
  return fail(502, "ocgo_request_failed", "OpenCode request did not complete");
}
