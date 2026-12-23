/**
 * Persistent local usage ledger for the OpenCode provider family.
 *
 * Responsibilities:
 *   - one line per *client request* (retries and key switches stay inside that record
 *     as `upstreamAttempts`, so a failed attempt is never counted as a second success);
 *   - append-only JSONL on disk (`data/opencode-usage.jsonl`) with size-bounded lines
 *     and rotation, so history survives a restart;
 *   - sanitized output: no API keys, no raw upstream bodies, credential ids are hashed.
 *
 * Official quota/balance fields are deliberately absent (`null`/unknown) because the
 * upstream exposes no verified quota contract for these credentials.
 */

import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { getDataDir } from "../paths.js";

export type OpenCodeLedgerOutcome = "succeeded" | "failed" | "cancelled";

export interface OpenCodeUsageTokens {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  reasoningTokens?: number;
}

export interface OpenCodeUsageAttempt {
  index: number;
  /** Opaque, hashed credential reference (never the key or raw credential id). */
  credentialId?: string;
  outcome: OpenCodeLedgerOutcome;
  status: number;
  latencyMs?: number;
  tokens?: OpenCodeUsageTokens;
  errorCode?: string;
}

export interface OpenCodeUsageRecord {
  requestId: string;
  timestamp: string;
  providerId: string;
  model: string;
  surface: string;
  wire?: string;
  outcome: OpenCodeLedgerOutcome;
  status: number;
  latencyMs: number;
  tokens?: OpenCodeUsageTokens;
  errorCode?: string;
  upstreamAttempts: OpenCodeUsageAttempt[];
}

export type OpenCodeUsageRecordInput = Omit<OpenCodeUsageRecord, "timestamp" | "upstreamAttempts"> & {
  timestamp?: string;
  upstreamAttempts?: OpenCodeUsageAttempt[];
};

export interface UsageTokenSummary {
  total: number | null;
  reported: number;
  unknown: number;
}

export interface UsageOutcomeSummary {
  succeeded: number;
  failed: number;
  cancelled: number;
}

export interface OpenCodeUsageSummary {
  clientRequests: UsageOutcomeSummary & { total: number; successRate: number | null };
  upstreamAttempts: UsageOutcomeSummary & { total: number };
  tokens: {
    inputTokens: UsageTokenSummary;
    outputTokens: UsageTokenSummary;
    cachedTokens: UsageTokenSummary;
    reasoningTokens: UsageTokenSummary;
  };
  officialQuota: null;
  byProvider: Record<string, OpenCodeUsageProviderSummary>;
  byModel: Record<string, { clientRequests: number; succeeded: number; failed: number; cancelled: number; tokens: OpenCodeUsageSummary["tokens"] }>;
  bySurface: Record<string, { clientRequests: number; succeeded: number; failed: number; cancelled: number }>;
  persisted: true;
}

export interface OpenCodeUsageProviderSummary {
  clientRequests: number;
  succeeded: number;
  failed: number;
  cancelled: number;
  upstreamAttempts: number;
  tokens: OpenCodeUsageSummary["tokens"];
}

const MAX_LINE_BYTES = 4096;
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_RECORDS_IN_MEMORY = 20_000;
const MAX_STRING = 160;
const SAFE_TOKEN_REGEX = /^[A-Za-z0-9._:-]+$/;

function safeString(value: unknown, fallback = "unknown"): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  return trimmed.slice(0, MAX_STRING).replace(/[\u0000-\u001f\u007f]/g, "?");
}

function safeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function sanitizeTokens(tokens: OpenCodeUsageTokens | undefined): OpenCodeUsageTokens | undefined {
  if (!tokens) return undefined;
  const out: OpenCodeUsageTokens = {};
  const input = safeNumber(tokens.inputTokens);
  const output = safeNumber(tokens.outputTokens);
  const cached = safeNumber(tokens.cachedTokens);
  const reasoning = safeNumber(tokens.reasoningTokens);
  if (input !== undefined) out.inputTokens = input;
  if (output !== undefined) out.outputTokens = output;
  if (cached !== undefined) out.cachedTokens = cached;
  if (reasoning !== undefined) out.reasoningTokens = reasoning;
  return Object.keys(out).length > 0 ? out : undefined;
}

export function hashCredentialId(credentialId: string | undefined): string | undefined {
  if (!credentialId) return undefined;
  const digest = createHash("sha256").update(credentialId).digest("hex").slice(0, 12);
  return `cred-${digest}`;
}

function safeErrorCode(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return /^[A-Za-z0-9._:-]{1,80}$/.test(value) ? value : undefined;
}

function sanitizeAttempt(attempt: OpenCodeUsageAttempt, fallbackIndex: number): OpenCodeUsageAttempt {
  const outcome: OpenCodeLedgerOutcome =
    attempt.outcome === "succeeded" || attempt.outcome === "failed" || attempt.outcome === "cancelled"
      ? attempt.outcome
      : "failed";
  const status = typeof attempt.status === "number" && Number.isFinite(attempt.status)
    ? Math.max(0, Math.trunc(attempt.status))
    : 0;
  const credential = attempt.credentialId
    ? /^cred-[0-9a-f]{12}$/.test(attempt.credentialId)
      ? attempt.credentialId
      : hashCredentialId(attempt.credentialId)
    : undefined;
  const tokens = sanitizeTokens(attempt.tokens);
  return {
    index: safeNumber(attempt.index) ?? fallbackIndex,
    ...(credential ? { credentialId: credential } : {}),
    outcome,
    status,
    ...(typeof attempt.latencyMs === "number" && Number.isFinite(attempt.latencyMs) && attempt.latencyMs >= 0
      ? { latencyMs: Math.round(attempt.latencyMs) }
      : {}),
    ...(tokens ? { tokens } : {}),
    ...(safeErrorCode(attempt.errorCode) ? { errorCode: safeErrorCode(attempt.errorCode) } : {}),
  };
}

function sanitizeRecord(input: OpenCodeUsageRecordInput): OpenCodeUsageRecord {
  const outcome: OpenCodeLedgerOutcome =
    input.outcome === "succeeded" || input.outcome === "failed" || input.outcome === "cancelled"
      ? input.outcome
      : "failed";
  const tokens = sanitizeTokens(input.tokens);
  const record: OpenCodeUsageRecord = {
    requestId: safeString(input.requestId, randomUUID().slice(0, 8)),
    timestamp: typeof input.timestamp === "string" && !Number.isNaN(Date.parse(input.timestamp))
      ? new Date(input.timestamp).toISOString()
      : new Date().toISOString(),
    providerId: safeString(input.providerId, "opencode-unknown"),
    model: safeString(input.model),
    surface: safeString(input.surface),
    ...(typeof input.wire === "string" && input.wire && SAFE_TOKEN_REGEX.test(input.wire)
      ? { wire: input.wire }
      : {}),
    outcome,
    status: typeof input.status === "number" && Number.isFinite(input.status)
      ? Math.max(0, Math.trunc(input.status))
      : 0,
    latencyMs: typeof input.latencyMs === "number" && Number.isFinite(input.latencyMs) && input.latencyMs >= 0
      ? Math.round(input.latencyMs)
      : 0,
    ...(tokens ? { tokens } : {}),
    ...(safeErrorCode(input.errorCode) ? { errorCode: safeErrorCode(input.errorCode) } : {}),
    upstreamAttempts: (input.upstreamAttempts ?? []).slice(0, 16).map((attempt, index) => sanitizeAttempt(attempt, index)),
  };
  let serialized = JSON.stringify(record);
  if (Buffer.byteLength(serialized, "utf8") > MAX_LINE_BYTES) {
    record.upstreamAttempts = record.upstreamAttempts.slice(0, 4).map((attempt) => ({
      ...attempt,
      ...(attempt.errorCode ? { errorCode: attempt.errorCode.slice(0, 64) } : {}),
    }));
    record.model = record.model.slice(0, 96);
    serialized = JSON.stringify(record);
  }
  return record;
}

export interface OpenCodeUsagePersistence {
  /** Existing JSONL lines, oldest first. Missing file is allowed. */
  load(): string[];
  /** Append one sanitized JSON line (without newline). */
  append(line: string): void;
}

export function createFsOpenCodeUsagePersistence(filePath?: string): OpenCodeUsagePersistence {
  const resolvePath = () => filePath ?? resolve(getDataDir(), "opencode-usage.jsonl");
  const rotated = () => `${resolvePath()}.1`;
  return {
    load(): string[] {
      const path = resolvePath();
      const lines: string[] = [];
      if (existsSync(rotated())) {
        try { lines.push(...readFileSync(rotated(), "utf8").split("\n")); } catch { /* ignore */ }
      }
      if (existsSync(path)) {
        try { lines.push(...readFileSync(path, "utf8").split("\n")); } catch { /* ignore */ }
      }
      return lines.filter((line) => line.trim().length > 0);
    },
    append(line: string): void {
      const path = resolvePath();
      try {
        if (!existsSync(dirname(path))) mkdirSync(dirname(path), { recursive: true });
        if (existsSync(path) && statSync(path).size >= MAX_FILE_BYTES) {
          // Atomic rotation: write the old content to .1 then truncate the live file.
          writeFileSync(rotated(), readFileSync(path));
          writeFileSync(path, "");
        }
        appendFileSync(path, `${line}\n`, "utf8");
      } catch (error) {
        console.error("[OpenCodeUsage] persistence failed:", error instanceof Error ? error.message : error);
      }
    },
  };
}

export function createMemoryOpenCodeUsagePersistence(initial: string[] = []): OpenCodeUsagePersistence & { lines: string[] } {
  const lines = [...initial];
  return {
    lines,
    load: () => [...lines],
    append: (line: string) => { lines.push(line); },
  };
}

function emptyOutcome(): UsageOutcomeSummary {
  return { succeeded: 0, failed: 0, cancelled: 0 };
}

function emptyTokens(): OpenCodeUsageSummary["tokens"] {
  return {
    inputTokens: { total: null, reported: 0, unknown: 0 },
    outputTokens: { total: null, reported: 0, unknown: 0 },
    cachedTokens: { total: null, reported: 0, unknown: 0 },
    reasoningTokens: { total: null, reported: 0, unknown: 0 },
  };
}

function addTokens(totals: OpenCodeUsageSummary["tokens"], tokens: OpenCodeUsageTokens | undefined): void {
  const fields = [
    ["inputTokens", tokens?.inputTokens],
    ["outputTokens", tokens?.outputTokens],
    ["cachedTokens", tokens?.cachedTokens],
    ["reasoningTokens", tokens?.reasoningTokens],
  ] as const;
  for (const [field, value] of fields) {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
      const current = totals[field];
      current.total = Math.min(Number.MAX_SAFE_INTEGER, (current.total ?? 0) + value);
      current.reported += 1;
    } else {
      totals[field].unknown += 1;
    }
  }
}

export class OpenCodeUsageLedger {
  readonly #persistence: OpenCodeUsagePersistence;
  #records: OpenCodeUsageRecord[];
  #lineCount = 0;

  constructor(persistence: OpenCodeUsagePersistence = createFsOpenCodeUsagePersistence()) {
    this.#persistence = persistence;
    this.#records = this.#load();
  }

  #load(): OpenCodeUsageRecord[] {
    const records: OpenCodeUsageRecord[] = [];
    for (const line of this.#persistence.load()) {
      if (line.length > MAX_LINE_BYTES * 2) continue;
      try {
        const parsed = JSON.parse(line) as OpenCodeUsageRecord;
        if (!parsed || typeof parsed !== "object" || typeof parsed.requestId !== "string") continue;
        const sanitized = sanitizeRecord(parsed);
        records.push(sanitized);
      } catch {
        // Corrupt/truncated line: skip it instead of losing the whole history.
      }
    }
    this.#lineCount = records.length;
    return records.slice(-MAX_RECORDS_IN_MEMORY);
  }

  record(input: OpenCodeUsageRecordInput): OpenCodeUsageRecord {
    const record = sanitizeRecord(input);
    this.#records.push(record);
    if (this.#records.length > MAX_RECORDS_IN_MEMORY) {
      this.#records = this.#records.slice(-MAX_RECORDS_IN_MEMORY);
    }
    this.#persistence.append(JSON.stringify(record));
    this.#lineCount += 1;
    return record;
  }

  list(): OpenCodeUsageRecord[] {
    return [...this.#records];
  }

  clear(): void {
    this.#records = [];
    this.#lineCount = 0;
  }

  summary(): OpenCodeUsageSummary {
    const clientRequests = { ...emptyOutcome(), total: 0 };
    const upstreamAttempts = { ...emptyOutcome(), total: 0 };
    const tokens = emptyTokens();
    const byProvider: Record<string, OpenCodeUsageProviderSummary> = {};
    const byModel: OpenCodeUsageSummary["byModel"] = {};
    const bySurface: OpenCodeUsageSummary["bySurface"] = {};

    for (const record of this.#records) {
      clientRequests.total += 1;
      clientRequests[record.outcome] += 1;
      addTokens(tokens, record.tokens);

      const provider = byProvider[record.providerId] ??= {
        clientRequests: 0, succeeded: 0, failed: 0, cancelled: 0, upstreamAttempts: 0, tokens: emptyTokens(),
      };
      provider.clientRequests += 1;
      provider[record.outcome] += 1;
      addTokens(provider.tokens, record.tokens);

      const model = byModel[record.model] ??= { clientRequests: 0, succeeded: 0, failed: 0, cancelled: 0, tokens: emptyTokens() };
      model.clientRequests += 1;
      model[record.outcome] += 1;
      addTokens(model.tokens, record.tokens);

      const surface = bySurface[record.surface] ??= { clientRequests: 0, succeeded: 0, failed: 0, cancelled: 0 };
      surface.clientRequests += 1;
      surface[record.outcome] += 1;

      for (const attempt of record.upstreamAttempts) {
        upstreamAttempts.total += 1;
        upstreamAttempts[attempt.outcome] += 1;
        provider.upstreamAttempts += 1;
      }
    }

    const terminal = clientRequests.succeeded + clientRequests.failed + clientRequests.cancelled;
    return {
      clientRequests: {
        ...clientRequests,
        successRate: terminal > 0 ? clientRequests.succeeded / terminal : null,
      },
      upstreamAttempts,
      tokens,
      officialQuota: null,
      byProvider,
      byModel,
      bySurface,
      persisted: true,
    };
  }

  /** Bucketed history for the provider-dimension Usage Stats filter. */
  history(hours: number | "all", granularity: "raw" | "five_min" | "hourly" | "daily") {
    const stepMs = granularity === "raw"
      ? 0
      : granularity === "five_min" ? 5 * 60_000
        : granularity === "hourly" ? 60 * 60_000
          : 24 * 60 * 60_000;
    const cutoff = hours === "all" ? 0 : Date.now() - hours * 60 * 60_000;
    const buckets = new Map<string, {
      timestamp: string; request_count: number; succeeded: number; failed: number; cancelled: number;
      input_tokens: number; output_tokens: number; cached_tokens: number;
      token_unknown: number; upstream_attempts: number;
    }>();
    for (const record of this.#records) {
      const ts = Date.parse(record.timestamp);
      if (Number.isNaN(ts) || ts < cutoff) continue;
      const bucketTs = stepMs > 0 ? Math.floor(ts / stepMs) * stepMs : ts;
      const key = String(bucketTs);
      const bucket = buckets.get(key) ?? {
        timestamp: new Date(bucketTs).toISOString(),
        request_count: 0, succeeded: 0, failed: 0, cancelled: 0,
        input_tokens: 0, output_tokens: 0, cached_tokens: 0,
        token_unknown: 0, upstream_attempts: 0,
      };
      bucket.request_count += 1;
      bucket[record.outcome] += 1;
      bucket.input_tokens += record.tokens?.inputTokens ?? 0;
      bucket.output_tokens += record.tokens?.outputTokens ?? 0;
      bucket.cached_tokens += record.tokens?.cachedTokens ?? 0;
      if (record.tokens?.inputTokens === undefined || record.tokens?.outputTokens === undefined) bucket.token_unknown += 1;
      bucket.upstream_attempts += record.upstreamAttempts.length;
      buckets.set(key, bucket);
    }
    return [...buckets.values()].sort((a, b) => a.timestamp.localeCompare(b.timestamp));
  }
}

let activeLedger: OpenCodeUsageLedger | null = null;

export function getOpenCodeUsageLedger(): OpenCodeUsageLedger {
  if (!activeLedger) activeLedger = new OpenCodeUsageLedger();
  return activeLedger;
}

export function setOpenCodeUsageLedger(ledger: OpenCodeUsageLedger | null): void {
  activeLedger = ledger;
}

export function resetOpenCodeUsageLedger(): void {
  activeLedger = null;
}

/** Best-effort record function used by every OpenCode route. */
export function recordOpenCodeUsage(input: OpenCodeUsageRecordInput): void {
  try {
    getOpenCodeUsageLedger().record(input);
  } catch (error) {
    console.error("[OpenCodeUsage] record failed:", error instanceof Error ? error.message : error);
  }
}
