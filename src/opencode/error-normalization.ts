/**
 * Compatibility normalization between the legacy loopback error class and the
 * direct-gateway error taxonomy plus the repository's canonical CodexApiError.
 *
 * Route handlers and the credential pool still speak the legacy `ocgo_*` codes and
 * failure classes; keeping the translation in one place lets the direct adapter,
 * the Rust adapter and the legacy sidecar share retry / health semantics.
 */

import { CodexApiError } from "../proxy/codex-types.js";
import {
  OpenCodeError as SidecarOpenCodeError,
  classifyOpenCodeFailure as classifySidecarFailure,
  safeRetryAfter as parseRetryAfterHeader,
  type OpenCodeFailureKind,
} from "../proxy/opencode-sidecar-errors.js";
import {
  OpenCodeError as DirectOpenCodeError,
  classifyOpenCodeFailure as classifyDirectFailure,
  type OpenCodeFailure as DirectOpenCodeFailure,
} from "./errors.js";

export interface OpenCodeRequestError {
  status: number;
  /** Public `ocgo_*` error code kept for compatibility with existing clients. */
  code: string;
  message: string;
  retryAfterSeconds?: number;
  /** Failure kind understood by the credential pool. */
  failure: OpenCodeFailureKind;
  /** Whether a pre-commit rejection may be retried on another credential. */
  retryable: boolean;
  /** Independent group is required when switching after quota exhaustion. */
  requireIndependentGroup: boolean;
}

function parseErrorBody(raw: unknown): unknown {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") return raw;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return trimmed;
  }
}

function retryAfterFromHeaders(headers: unknown): number | undefined {
  if (!headers) return undefined;
  const value = typeof (headers as { get?: unknown }).get === "function"
    ? (headers as { get(name: string): string | null }).get("retry-after")
    : (headers as Record<string, unknown>)["retry-after"] ?? (headers as Record<string, unknown>)["Retry-After"];
  return typeof value === "string" ? parseRetryAfterHeader(value) : undefined;
}

function mapDirectFailure(
  failure: DirectOpenCodeFailure,
  status: number,
): Pick<OpenCodeRequestError, "code" | "failure" | "retryable" | "requireIndependentGroup" | "status"> {
  switch (failure) {
    case "invalid_key":
    case "auth_failed":
      return { status: status >= 400 && status < 500 ? status : 401, code: "ocgo_invalid_key", failure: "invalid_key", retryable: true, requireIndependentGroup: false };
    case "model_denied":
      return { status: status >= 400 && status < 500 ? status : 403, code: "ocgo_model_denied", failure: "model_denied", retryable: true, requireIndependentGroup: false };
    case "rate_limited":
      return { status: status === 429 ? 429 : 429, code: "ocgo_rate_limited", failure: "key_rate_limit", retryable: true, requireIndependentGroup: false };
    case "free_limit":
      return { status: 429, code: "ocgo_rate_limited", failure: "unknown_rate_limit", retryable: false, requireIndependentGroup: false };
    case "quota_exhausted":
      return { status: status === 402 || status === 429 ? status : 429, code: "ocgo_quota_exhausted", failure: "quota_group_exhausted", retryable: true, requireIndependentGroup: true };
    case "policy_rejected":
      return { status: status >= 400 && status < 500 ? status : 400, code: "ocgo_policy_rejected", failure: "policy_rejected", retryable: false, requireIndependentGroup: false };
    case "timeout":
      return { status: 504, code: "ocgo_timeout", failure: "other", retryable: false, requireIndependentGroup: false };
    case "unsupported_capability":
    case "unsupported_protocol":
      return { status: status >= 400 && status < 500 ? status : 400, code: "ocgo_unsupported_request", failure: "other", retryable: false, requireIndependentGroup: false };
    case "upstream_unavailable":
      return { status: status >= 500 ? status : 502, code: "ocgo_bad_response", failure: "other", retryable: false, requireIndependentGroup: false };
    case "unknown":
    default:
      if (status >= 500) return { status, code: "ocgo_bad_response", failure: "other", retryable: false, requireIndependentGroup: false };
      if (status >= 400) return { status, code: "ocgo_rejected", failure: "other", retryable: false, requireIndependentGroup: false };
      return { status: 502, code: "ocgo_request_failed", failure: "other", retryable: false, requireIndependentGroup: false };
  }
}

/**
 * Turn any error thrown by an OpenCode adapter or `handleDirectRequest` into the
 * shared request-error shape. Returns undefined for errors that are not upstream
 * rejections (the caller still has to format an opaque 502).
 */
export function normalizeOpenCodeError(error: unknown): OpenCodeRequestError | undefined {
  if (error instanceof SidecarOpenCodeError) {
    const failure = error.failure;
    return {
      status: error.status,
      code: error.code,
      message: error.message,
      ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
      failure,
      retryable: failure === "invalid_key" || failure === "model_denied" || failure === "key_rate_limit" || failure === "quota_group_exhausted",
      requireIndependentGroup: failure === "quota_group_exhausted",
    };
  }
  if (error instanceof DirectOpenCodeError) {
    const mapped = mapDirectFailure(error.failure, error.status);
    return {
      ...mapped,
      message: error.message,
      ...(error.retryAfterSeconds !== undefined ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
    };
  }
  if (error instanceof CodexApiError) {
    const status = error.status >= 400 ? error.status : 502;
    const body = parseErrorBody(error.body);
    const failure = classifyDirectFailure(status, body);
    const mapped = mapDirectFailure(failure, status);
    const retryAfter = retryAfterFromHeaders(error.headers);
    return {
      ...mapped,
      message: mapped.code === "ocgo_quota_exhausted"
        ? "OpenCode reported shared quota exhaustion"
        : error.message,
      ...(retryAfter !== undefined ? { retryAfterSeconds: retryAfter } : {}),
    };
  }
  return undefined;
}

/** Classify an upstream rejection for callers that only have status + body. */
export function normalizeOpenCodeUpstreamError(status: number, body: unknown, retryAfterSeconds?: number): OpenCodeRequestError {
  const failure = classifySidecarFailure(status, body);
  if (failure !== "other" || classifyDirectFailure(status, body) !== "unknown") {
    // Prefer the legacy classifier when it produced a specific class; it knows the
    // loopback contract codes, while the direct classifier covers gateway envelopes.
    if (failure !== "other") {
      return {
        status,
        code: failure === "invalid_key" ? "ocgo_invalid_key"
          : failure === "model_denied" ? "ocgo_model_denied"
          : failure === "policy_rejected" ? "ocgo_policy_rejected"
          : failure === "quota_group_exhausted" ? "ocgo_quota_exhausted"
          : "ocgo_rate_limited",
        message: "OpenCode upstream rejected the request",
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        failure,
        retryable: failure === "invalid_key" || failure === "model_denied" || failure === "key_rate_limit" || failure === "quota_group_exhausted",
        requireIndependentGroup: failure === "quota_group_exhausted",
      };
    }
    const direct = classifyDirectFailure(status, body);
    const mapped = mapDirectFailure(direct, status);
    return {
      ...mapped,
      message: "OpenCode upstream rejected the request",
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    };
  }
  const mapped = mapDirectFailure("unknown", status);
  return { ...mapped, message: "OpenCode upstream rejected the request", ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}) };
}
