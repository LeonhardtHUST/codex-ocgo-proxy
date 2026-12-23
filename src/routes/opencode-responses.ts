import { randomUUID } from "node:crypto";
import type { Context } from "hono";
import { stream } from "hono/streaming";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { OpenCodeLease, OpenCodePool, OpenCodeSession } from "../auth/opencode-pool.js";
import { readOpenCodeTokens, type OpenCodeOutcome, type OpenCodeTokens } from "../auth/opencode-usage.js";
import { X_OPENCODE_SESSION_HEADER } from "../proxy/opencode-headers.js";
import type { AppConfig } from "../config-schema.js";
import type { CodexResponsesRequest } from "../proxy/codex-types.js";
import { hasUnsupportedOpenCodeInput, OpenCodeUpstream } from "../proxy/opencode-sidecar-upstream.js";
import type { UpstreamAdapter } from "../proxy/upstream-adapter.js";
import type { OpenCodeConfig } from "../opencode/config.js";
import type { OpenCodeTier } from "../opencode/namespace.js";
import { createOpenCodeUpstream, isOpenCodeServing, resolveTimeoutSeconds } from "../opencode/dispatch.js";
import { isRecord, prepareSchema } from "../translation/shared-utils.js";
import { collectPassthrough, extractResponseUsage } from "./responses-passthrough.js";
import { recordClientKeyUsage } from "./shared/proxy-handler-utils.js";
import { sanitizeClientMetadata } from "../proxy/openai-subagent.js";
import { normalizeOpenCodeError } from "../opencode/error-normalization.js";
import { enqueueLogEntry, updateLogEntry } from "../logs/entry.js";
import { calculateLogMetrics } from "../logs/metrics.js";

export interface OpenCodeResponsesOptions {
  config: AppConfig["ocgo"];
  pool: Pick<OpenCodePool, "acquire" | "beginClientRequest">;
  /**
   * OpenCode provider family. When present, requests are forwarded straight to
   * opencode.ai on the protocol the catalog declares; when absent, the legacy
   * loopback OpenCode sidecar is used unchanged.
   */
  opencode?: OpenCodeConfig;
  /** Test seam: build the adapter for one attempt. */
  createUpstream?: (args: { modelId: string; apiKey: string; tier?: OpenCodeTier }) => UpstreamAdapter;
}

function localSession(c: Context, body: Record<string, unknown>): OpenCodeSession | undefined {
  const id = c.req.header(X_OPENCODE_SESSION_HEADER)?.trim() ||
    (typeof body.prompt_cache_key === "string" ? body.prompt_cache_key.trim() : "");
  if (!id || id.length > 256) return undefined;
  if (c.get("authRole") === "master") return { id, caller: { kind: "master" } };
  const clientKey: unknown = c.get("clientKey");
  if (isRecord(clientKey) && typeof clientKey.id === "string") {
    return { id, caller: { kind: "client_key", id: clientKey.id } };
  }
  return undefined;
}

export function opencodeErrorResponse(c: Context, status: ContentfulStatusCode, code: string, message: string): Response {
  return c.json({ type: "error", error: { type: status === 429 ? "rate_limit_error" : status >= 500 ? "server_error" : "invalid_request_error", code, message } }, status);
}

export function unsupportedOpenCodeEndpoint(c: Context): Response {
  return opencodeErrorResponse(c, 400, "ocgo_unsupported_endpoint", "OpenCode supports the Responses generation endpoint only");
}

const MAX_RESPONSE_METADATA_ENTRIES = 16;
const MAX_RESPONSE_METADATA_KEY_LENGTH = 64;
const MAX_RESPONSE_METADATA_VALUE_LENGTH = 512;
const MAX_SAFETY_IDENTIFIER_LENGTH = 512;

function sanitizeResponseMetadata(value: unknown): Record<string, string> | undefined {
  const entries = Object.entries(sanitizeClientMetadata(value))
    .slice(0, MAX_RESPONSE_METADATA_ENTRIES)
    .map(([key, raw]) => [
      key.slice(0, MAX_RESPONSE_METADATA_KEY_LENGTH),
      raw.slice(0, MAX_RESPONSE_METADATA_VALUE_LENGTH),
    ] as const);
  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

function buildOpenCodeResponsesRequest(
  route: { resolvedModel: string },
  body: Record<string, unknown>,
): CodexResponsesRequest {
  const request: CodexResponsesRequest = {
    model: route.resolvedModel,
    input: typeof body.input === "string"
      ? [{ role: "user", content: [{ type: "input_text", text: body.input }] }]
      : body.input as CodexResponsesRequest["input"],
    stream: true,
    store: typeof body.store === "boolean" ? body.store : false,
  };
  if (typeof body.instructions === "string") request.instructions = body.instructions;
  if (Array.isArray(body.tools)) request.tools = body.tools;
  if (typeof body.parallel_tool_calls === "boolean") request.parallel_tool_calls = body.parallel_tool_calls;
  if (typeof body.tool_choice === "string") request.tool_choice = body.tool_choice;
  else if (isRecord(body.tool_choice) && typeof body.tool_choice.type === "string") {
    request.tool_choice = {
      type: body.tool_choice.type,
      ...(typeof body.tool_choice.name === "string" ? { name: body.tool_choice.name } : {}),
    };
  }
  if (isRecord(body.reasoning)) {
    const effort = typeof body.reasoning.effort === "string" ? body.reasoning.effort : undefined;
    const summary = typeof body.reasoning.summary === "string" ? body.reasoning.summary : undefined;
    if (effort || summary) {
      request.reasoning = {
        ...(summary ? { summary } : {}),
        ...(effort ? { effort } : {}),
      };
    }
  }
  if (typeof body.service_tier === "string" && body.service_tier.trim()) {
    request.service_tier = body.service_tier.trim();
  }
  if (typeof body.prompt_cache_key === "string" && body.prompt_cache_key.trim()) {
    request.prompt_cache_key = body.prompt_cache_key.trim();
  }
  if (body.truncation === "auto" || body.truncation === "disabled") {
    request.truncation = body.truncation;
  }
  if (typeof body.safety_identifier === "string" && body.safety_identifier.trim()) {
    request.safety_identifier = body.safety_identifier.trim().slice(0, MAX_SAFETY_IDENTIFIER_LENGTH);
  }
  const metadata = sanitizeResponseMetadata(body.metadata);
  if (metadata) request.metadata = metadata;
  if (isRecord(body.client_metadata)) {
    const clientMetadata = sanitizeClientMetadata(body.client_metadata);
    if (Object.keys(clientMetadata).length > 0) request.client_metadata = clientMetadata;
  }
  if (Array.isArray(body.include) && body.include.every((value) => typeof value === "string")) {
    request.include = body.include as string[];
  }
  if (typeof body.max_output_tokens === "number" && Number.isFinite(body.max_output_tokens) && body.max_output_tokens > 0) {
    request.max_output_tokens = Math.trunc(body.max_output_tokens);
  }
  if (typeof body.temperature === "number" && Number.isFinite(body.temperature)) {
    request.temperature = body.temperature;
  }
  if (typeof body.top_p === "number" && Number.isFinite(body.top_p)) {
    request.top_p = body.top_p;
  }
  if (isRecord(body.text) && isRecord(body.text.format) && typeof body.text.format.type === "string") {
    let formatSchema: Record<string, unknown> | undefined;
    if (isRecord(body.text.format.schema)) {
      formatSchema = prepareSchema(body.text.format.schema).schema;
    }
    request.text = {
      format: {
        type: body.text.format.type as "text" | "json_object" | "json_schema",
        ...(typeof body.text.format.name === "string" ? { name: body.text.format.name } : {}),
        ...(formatSchema ? { schema: formatSchema } : {}),
        ...(typeof body.text.format.strict === "boolean" ? { strict: body.text.format.strict } : {}),
      },
    };
  }
  return request;
}

export async function handleOpenCodeResponses(
  c: Context,
  body: Record<string, unknown>,
  route: { resolvedModel: string; modelId?: string; tier?: string },
  options?: OpenCodeResponsesOptions,
): Promise<Response> {
  // Do not expose a paid upstream when the app is running in no-auth mode.
  if (c.get("authRole") !== "master" && c.get("authRole") !== "client_key") {
    return opencodeErrorResponse(c, 401, "ocgo_auth_required", "OpenCode requires a configured App access key");
  }
  const modelId = route.modelId;
  if (!modelId) return opencodeErrorResponse(c, 400, "ocgo_invalid_model", "Invalid OpenCode model ID");
  if (body.previous_response_id != null || body.conversation != null || body.turnState != null ||
      (Array.isArray(body.input) && hasUnsupportedOpenCodeInput(body.input))) {
    return opencodeErrorResponse(c, 400, "ocgo_unsupported_request", "OpenCode supports text and function tools without server-side continuation");
  }
  if (typeof body.input !== "string" && !Array.isArray(body.input)) {
    return opencodeErrorResponse(c, 400, "ocgo_invalid_input", "OpenCode input must be text or an array of input items");
  }
  if (!options || !isOpenCodeServing({ legacyEnabled: options.config.enabled, opencode: options.opencode })) {
    return opencodeErrorResponse(c, 503, "ocgo_unavailable", "OpenCode is not available");
  }
  const tier = route.tier as OpenCodeTier | undefined;
  const timeoutSeconds = resolveTimeoutSeconds({
    opencode: options.opencode,
    legacyTimeoutSeconds: options.config.timeout_seconds,
  });
  const requestId = c.get("requestId") ?? randomUUID().slice(0, 8);
  const startMs = Date.now();
  const streamRequested = body.stream === true;
  let egressLogged = false;
  const logEgress = (provider: string, status: number, path: string, extra: Record<string, unknown> = {}) => {
    egressLogged = true;
    enqueueLogEntry({
      requestId,
      direction: "egress",
      method: "POST",
      path,
      model: route.resolvedModel,
      provider,
      status,
      latencyMs: Date.now() - startMs,
      stream: streamRequested,
      request: { model: route.resolvedModel, stream: streamRequested },
      ...extra,
    });
  };
  const finalizeLog = (status: number, extra: Record<string, unknown> = {}) => {
    const durationMs = Date.now() - startMs;
    updateLogEntry(requestId, { status, latencyMs: durationMs, durationMs, ...extra });
  };

  const request = buildOpenCodeResponsesRequest(route, body);

  const abort = new AbortController();
  const deadline = AbortSignal.timeout(timeoutSeconds * 1000);
  const clientSignal = AbortSignal.any([c.req.raw.signal, abort.signal]);
  const signal = AbortSignal.any([clientSignal, deadline]);
  let lease: OpenCodeLease | undefined;
  let streaming = false;
  const finishRequest = options.pool.beginClientRequest();
  let finishAttempt: ((outcome: OpenCodeOutcome, usage?: OpenCodeTokens) => void) | undefined;
  let succeeded = false;
  const finish = () => {
    const terminal = succeeded ? "succeeded" : clientSignal.aborted ? "cancelled" : "failed";
    finishAttempt?.(terminal);
    finishRequest(terminal);
  };
  try {
    if (signal.aborted) return opencodeErrorResponse(c, 499 as ContentfulStatusCode, "ocgo_cancelled", "OpenCode request cancelled");
    const session = localSession(c, body);
    const selection = options.pool.acquire(modelId, session);
    if (selection.kind === "busy") return opencodeErrorResponse(c, 503, "ocgo_busy", "OpenCode credentials for this model are busy");
    if (selection.kind === "backoff") {
      c.header("Retry-After", String(selection.retryAfterSeconds));
      return opencodeErrorResponse(c, 429, "ocgo_backoff", "OpenCode credentials for this model are temporarily unavailable");
    }
    if (selection.kind !== "selected") return opencodeErrorResponse(c, 503, "ocgo_no_credential", "No OpenCode credential is available for this model");
    lease = selection.lease;
    const send = async (attempt: OpenCodeLease) => {
      const upstream = options.createUpstream
        ? options.createUpstream({ modelId, apiKey: attempt.apiKey, ...(tier ? { tier } : {}) })
        : options.opencode
          ? createOpenCodeUpstream({ config: options.opencode, modelId, tier, apiKey: attempt.apiKey })
          : new OpenCodeUpstream(options.config.base_url, attempt.apiKey, timeoutSeconds);
      try {
        finishAttempt = undefined;
        const response = await upstream.createResponse(request, signal, () => { finishAttempt = attempt.beginAttempt(); });
        return { upstream, response };
      } catch (error) {
        finishAttempt?.(clientSignal.aborted ? "cancelled" : "failed");
        const info = normalizeOpenCodeError(error);
        if (info && !signal.aborted) attempt.reportFailure(info.failure, info.retryAfterSeconds);
        throw error;
      }
    };
    // Retry only a structured rejection before a successful HTTP response. Never replay SSE,
    // requests that depend on upstream continuity, or ambiguous transport/rate-limit failures.
    let result;
    try {
      result = await send(lease);
    } catch (error) {
      const info = normalizeOpenCodeError(error);
      if (signal.aborted || !info?.retryable) throw error;
      const requireIndependentGroup = info.requireIndependentGroup;
      if (requireIndependentGroup && !lease.quotaGroup) throw error;
      const previous = lease;
      previous.release();
      const replacement = options.pool.acquire(modelId, session, { previous, requireIndependentGroup });
      if (replacement.kind !== "selected") throw error;
      lease = replacement.lease;
      result = await send(lease);
    }
    const { upstream, response } = result;
    const activeLease = lease;
    logEgress(upstream.tag, response.status, upstream.logPath ?? "/v1/responses");
    if (body.stream !== true) {
      const result = await collectPassthrough(upstream, response, route.resolvedModel);
      signal.throwIfAborted();
      succeeded = true;
      finishAttempt?.("succeeded", readOpenCodeTokens(result.response));
      activeLease.complete();
      recordClientKeyUsage(c, route.resolvedModel, result.usage);
      const metrics = calculateLogMetrics({
        startMs, endMs: Date.now(), model: route.resolvedModel, usage: result.usage, isStreaming: false,
      });
      c.set("metrics", metrics);
      finalizeLog(response.status, { usage: result.usage, metrics });
      return c.json(result.response);
    }
    c.header("Content-Type", "text/event-stream");
    c.header("Cache-Control", "no-cache");
    c.header("X-Accel-Buffering", "no");
    let streamUsage: ReturnType<typeof extractResponseUsage> | undefined;
    const streamed = stream(c, async (writer) => {
      // Mark streaming only once the callback actually runs: if the client disappears
      // before that, the outer finally must still release the lease.
      streaming = true;
      writer.onAbort(() => abort.abort());
      try {
        for await (const event of upstream.parseStream(response)) {
          if (clientSignal.aborted) break;
          if (deadline.aborted) {
            await writer.write('event: error\ndata: {"type":"error","error":{"code":"ocgo_timeout","message":"OpenCode request timed out"}}\n\n');
            break;
          }
          if (event.event === "response.completed") {
            activeLease.complete();
            const data = event.data;
            succeeded = true;
            finishAttempt?.("succeeded", readOpenCodeTokens(isRecord(data) ? data.response : undefined));
            const usage = isRecord(data) && isRecord(data.response) ? data.response.usage : undefined;
            streamUsage = isRecord(usage) ? extractResponseUsage(usage) : undefined;
            recordClientKeyUsage(c, route.resolvedModel, streamUsage);
          }
          await writer.write(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
        }
      } catch {
        if (!signal.aborted) {
          const error = { type: "error", error: { code: "ocgo_stream_failed", message: "OpenCode stream did not complete" } };
          await writer.write(`event: error\ndata: ${JSON.stringify(error)}\n\n`);
        }
      } finally {
        finish();
        abort.abort();
        activeLease.release();
        const metrics = calculateLogMetrics({
          startMs, endMs: Date.now(), model: route.resolvedModel, usage: streamUsage, isStreaming: true,
        });
        c.set("metrics", metrics);
        finalizeLog(succeeded ? response.status : clientSignal.aborted ? 499 : 502, {
          ...(streamUsage ? { usage: streamUsage } : {}),
          ...(succeeded ? {} : { error: clientSignal.aborted ? "OpenCode request cancelled" : "OpenCode stream did not complete" }),
          metrics,
        });
      }
    });
    return streamed;
  } catch (error) {
    if (clientSignal.aborted) {
      const message = "OpenCode request cancelled";
      if (!egressLogged) logEgress("opencode", 499, "/v1/responses", { error: message });
      finalizeLog(499, { error: message });
      return opencodeErrorResponse(c, 499 as ContentfulStatusCode, "ocgo_cancelled", message);
    }
    if (deadline.aborted) {
      const message = "OpenCode request timed out";
      if (!egressLogged) logEgress("opencode", 504, "/v1/responses", { error: message });
      finalizeLog(504, { error: message });
      return opencodeErrorResponse(c, 504, "ocgo_timeout", message);
    }
    const info = normalizeOpenCodeError(error);
    if (info) {
      if (info.retryAfterSeconds !== undefined) c.header("Retry-After", String(info.retryAfterSeconds));
      if (!egressLogged) logEgress("opencode", info.status, "/v1/responses", { error: info.message });
      finalizeLog(info.status, { error: info.message });
      return opencodeErrorResponse(c, info.status as ContentfulStatusCode, info.code, info.message);
    }
    const message = "OpenCode request did not complete";
    if (!egressLogged) logEgress("opencode", 502, "/v1/responses", { error: message });
    finalizeLog(502, { error: message });
    return opencodeErrorResponse(c, 502, "ocgo_request_failed", message);
  } finally {
    if (!streaming) {
      finish();
      abort.abort();
      lease?.release();
    }
  }
}
