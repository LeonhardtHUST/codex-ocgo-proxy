import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OpenCodeUsageLedger,
  createFsOpenCodeUsagePersistence,
  createMemoryOpenCodeUsagePersistence,
  hashCredentialId,
} from "@src/opencode/usage-store.js";

describe("OpenCode usage ledger", () => {
  it("persists client requests separately from upstream attempts and survives restart", () => {
    const persistence = createMemoryOpenCodeUsagePersistence();
    const first = new OpenCodeUsageLedger(persistence);
    first.record({
      requestId: "req-1",
      providerId: "opencode-zen",
      model: "glm-5.3",
      surface: "chat",
      wire: "chat-completions",
      outcome: "succeeded",
      status: 200,
      latencyMs: 120,
      tokens: { inputTokens: 10, outputTokens: 4 },
      upstreamAttempts: [
        { index: 0, credentialId: "secret-credential-id", outcome: "failed", status: 401, errorCode: "ocgo_invalid_key" },
        { index: 1, credentialId: "second-secret-id", outcome: "succeeded", status: 200, tokens: { inputTokens: 10, outputTokens: 4 } },
      ],
    });

    const restarted = new OpenCodeUsageLedger(createMemoryOpenCodeUsagePersistence(persistence.lines));
    const summary = restarted.summary();
    expect(summary.clientRequests).toMatchObject({ total: 1, succeeded: 1, failed: 0, cancelled: 0, successRate: 1 });
    expect(summary.upstreamAttempts).toMatchObject({ total: 2, succeeded: 1, failed: 1, cancelled: 0 });
    expect(summary.tokens.inputTokens).toEqual({ total: 10, reported: 1, unknown: 0 });
    expect(summary.tokens.outputTokens).toEqual({ total: 4, reported: 1, unknown: 0 });
    expect(summary.tokens.cachedTokens).toEqual({ total: null, reported: 0, unknown: 1 });
    expect(summary.tokens.reasoningTokens).toEqual({ total: null, reported: 0, unknown: 1 });
    expect(summary.byProvider["opencode-zen"]).toMatchObject({ clientRequests: 1, succeeded: 1, upstreamAttempts: 2 });
    expect(summary.persisted).toBe(true);
    expect(summary.officialQuota).toBeNull();
  });

  it("does not count retries, failures or cancellations as extra client successes", () => {
    const ledger = new OpenCodeUsageLedger(createMemoryOpenCodeUsagePersistence());
    ledger.record({
      requestId: "req-failed",
      providerId: "opencode-go",
      model: "kimi",
      surface: "messages",
      outcome: "failed",
      status: 403,
      latencyMs: 10,
      errorCode: "ocgo_model_denied",
      upstreamAttempts: [
        { index: 0, outcome: "failed", status: 403 },
        { index: 1, outcome: "failed", status: 403 },
      ],
    });
    ledger.record({
      requestId: "req-cancelled",
      providerId: "opencode-go",
      model: "kimi",
      surface: "responses",
      outcome: "cancelled",
      status: 499,
      latencyMs: 20,
      upstreamAttempts: [{ index: 0, outcome: "cancelled", status: 0 }],
    });
    const summary = ledger.summary();
    expect(summary.clientRequests).toMatchObject({ total: 2, succeeded: 0, failed: 1, cancelled: 1, successRate: 0 });
    expect(summary.upstreamAttempts).toMatchObject({ total: 3, succeeded: 0, failed: 2, cancelled: 1 });
  });

  it("keeps tokens unknown when the upstream omitted them and never stores plaintext keys", () => {
    const ledger = new OpenCodeUsageLedger(createMemoryOpenCodeUsagePersistence());
    const record = ledger.record({
      requestId: "req-unknown",
      providerId: "opencode-zen",
      model: "glm-5.3",
      surface: "embeddings",
      outcome: "succeeded",
      status: 200,
      latencyMs: 5,
      upstreamAttempts: [{
        index: 0,
        credentialId: "API_KEY_SHOULD_NOT_LEAK",
        outcome: "succeeded",
        status: 200,
        errorCode: "raw upstream body Bearer sk-secret",
      }],
    });
    const summary = ledger.summary();
    expect(summary.tokens.inputTokens).toEqual({ total: null, reported: 0, unknown: 1 });
    expect(summary.tokens.outputTokens).toEqual({ total: null, reported: 0, unknown: 1 });
    expect(record.upstreamAttempts[0].credentialId).toBe(hashCredentialId("API_KEY_SHOULD_NOT_LEAK"));
    const serialized = JSON.stringify(ledger.list());
    expect(serialized).not.toContain("API_KEY_SHOULD_NOT_LEAK");
    expect(serialized).not.toContain("sk-secret");
  });

  it("recovers from corrupt lines, writes bounded JSONL, and rotates large files", () => {
    const dir = mkdtempSync(join(tmpdir(), "opencode-ledger-"));
    const file = join(dir, "opencode-usage.jsonl");
    appendFileSync(file, "not-json\n");
    const persistence = createFsOpenCodeUsagePersistence(file);
    const ledger = new OpenCodeUsageLedger(persistence);
    ledger.record({
      requestId: "req-1",
      providerId: "opencode-zen",
      model: "glm-5.3",
      surface: "responses",
      outcome: "succeeded",
      status: 200,
      latencyMs: 1,
      tokens: { inputTokens: 1, outputTokens: 1 },
    });
    const lines = readFileSync(file, "utf8").trim().split("\n");
    const valid = lines.map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    expect(valid).toHaveLength(1);
    expect(lines.at(-1)!.length).toBeLessThan(4096);
    expect(valid[0].requestId).toBe("req-1");

    // Force rotation on the next append by filling the file past the 2 MiB cap.
    writeFileSync(file, "x".repeat(2 * 1024 * 1024 + 10));
    ledger.record({
      requestId: "req-2",
      providerId: "opencode-zen",
      model: "glm-5.3",
      surface: "responses",
      outcome: "failed",
      status: 502,
      latencyMs: 2,
    });
    expect(readFileSync(`${file}.1`, "utf8").length).toBeGreaterThan(2 * 1024 * 1024);
    expect(readFileSync(file, "utf8").trim().split("\n")).toHaveLength(1);
  });

  it("buckets provider-dimension history for the Usage Stats filter", () => {
    const ledger = new OpenCodeUsageLedger(createMemoryOpenCodeUsagePersistence());
    const now = new Date().toISOString();
    ledger.record({
      requestId: "req-1",
      timestamp: now,
      providerId: "opencode-zen",
      model: "glm-5.3",
      surface: "chat",
      outcome: "succeeded",
      status: 200,
      latencyMs: 10,
      tokens: { inputTokens: 5, outputTokens: 2 },
      upstreamAttempts: [{ index: 0, outcome: "succeeded", status: 200 }],
    });
    const history = ledger.history(24, "hourly");
    expect(history).toHaveLength(1);
    expect(history[0]).toMatchObject({ request_count: 1, succeeded: 1, input_tokens: 5, output_tokens: 2, upstream_attempts: 1 });
  });
});
