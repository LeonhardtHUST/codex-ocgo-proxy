import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import type { AccountPool } from "@src/auth/account-pool.js";
import type { UsageStatsPersistence } from "@src/auth/usage-stats.js";
import { UsageStatsStore } from "@src/auth/usage-stats.js";
import { createUsageStatsRoutes } from "@src/routes/admin/usage-stats.js";
import { createOpenCodeAdminRoutes } from "@src/routes/admin/opencode.js";
import {
  OpenCodeUsageLedger,
  createMemoryOpenCodeUsagePersistence,
  resetOpenCodeUsageLedger,
  setOpenCodeUsageLedger,
} from "@src/opencode/usage-store.js";

vi.mock("@src/paths.js", () => ({ getDataDir: vi.fn(() => "/tmp/test-opencode-usage-api") }));

function mockAccountPool(): AccountPool {
  return {
    getAllEntries: () => [{
      id: "e1",
      status: "active",
      usage: { input_tokens: 500, output_tokens: 100, request_count: 4, cached_tokens: 50 },
    }],
  } as unknown as AccountPool;
}

function storeWithNoHistory(): UsageStatsStore {
  const persistence: UsageStatsPersistence = {
    load: () => ({ version: 1, snapshots: [] }),
    save: vi.fn(),
  };
  return new UsageStatsStore(persistence);
}

describe("OpenCode usage API compatibility", () => {
  let ledger: OpenCodeUsageLedger;

  beforeEach(() => {
    ledger = new OpenCodeUsageLedger(createMemoryOpenCodeUsagePersistence());
    ledger.record({
      requestId: "req-1",
      providerId: "opencode-zen",
      model: "glm-5.3",
      surface: "chat",
      wire: "chat-completions",
      outcome: "succeeded",
      status: 200,
      latencyMs: 15,
      tokens: { inputTokens: 20, outputTokens: 8, cachedTokens: 3 },
      upstreamAttempts: [
        { index: 0, credentialId: "cred-raw", outcome: "failed", status: 401, errorCode: "ocgo_invalid_key" },
        { index: 1, credentialId: "cred-raw-2", outcome: "succeeded", status: 200, tokens: { inputTokens: 20, outputTokens: 8 } },
      ],
    });
    setOpenCodeUsageLedger(ledger);
  });

  afterEach(() => {
    resetOpenCodeUsageLedger();
  });

  it("keeps legacy summary fields and adds a provider-dimension block", async () => {
    const app = new Hono();
    app.route("/", createUsageStatsRoutes(mockAccountPool(), storeWithNoHistory()));
    const response = await app.request("/admin/usage-stats/summary");
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    // Legacy fields (existing Codex consumers) remain unchanged.
    expect(body).toMatchObject({
      total_input_tokens: 500,
      total_output_tokens: 100,
      total_cached_tokens: 50,
      total_request_count: 4,
      total_estimated_cost_usd: 0,
      total_accounts: 1,
      active_accounts: 1,
    });
    expect(body.by_provider).toMatchObject({
      codex: {
        total_input_tokens: 500,
        total_output_tokens: 100,
        total_cached_tokens: 50,
        total_request_count: 4,
      },
      opencode: {
        clientRequests: { total: 1, succeeded: 1, failed: 0, cancelled: 0, successRate: 1 },
        upstreamAttempts: { total: 2, succeeded: 1, failed: 1, cancelled: 0 },
        officialQuota: null,
      },
    });
    expect(JSON.stringify(body)).not.toContain("cred-raw");
    expect(JSON.stringify(body)).not.toContain("cred-raw-2");
  });

  it("keeps default history unchanged and supports provider=opencode/all", async () => {
    const app = new Hono();
    app.route("/", createUsageStatsRoutes(mockAccountPool(), storeWithNoHistory()));

    const legacy = await app.request("/admin/usage-stats/history");
    expect(legacy.status).toBe(200);
    expect(await legacy.json()).toEqual({ granularity: "hourly", hours: 24, data_points: [] });

    const opencode = await app.request("/admin/usage-stats/history?granularity=hourly&hours=24&provider=opencode");
    expect(opencode.status).toBe(200);
    const opencodeBody = await opencode.json() as { provider: string; data_points: Array<Record<string, unknown>>; opencode: { clientRequests: { total: number } } };
    expect(opencodeBody.provider).toBe("opencode");
    expect(opencodeBody.data_points).toHaveLength(1);
    expect(opencodeBody.data_points[0]).toMatchObject({ request_count: 1, input_tokens: 20, output_tokens: 8, cached_tokens: 3 });
    expect(opencodeBody.opencode.clientRequests.total).toBe(1);

    const all = await app.request("/admin/usage-stats/history?provider=all");
    expect(all.status).toBe(200);
    expect(await all.json()).toMatchObject({
      provider: "all",
      data_points: [],
      by_provider: { codex: { data_points: [] }, opencode: { summary: { clientRequests: { total: 1 } } } },
    });

    const invalid = await app.request("/admin/usage-stats/history?provider=invalid");
    expect(invalid.status).toBe(400);
  });

  it("serves /admin/opencode/usage with sanitized explicit usage and no raw key", async () => {
    const app = new Hono();
    app.route("/", createOpenCodeAdminRoutes({
      store: { readCredentials: () => [], replaceCredentials: () => {} },
      pool: {
        snapshot: () => ({
          clientRequests: { started: 0, succeeded: 0, failed: 0, cancelled: 0, inFlight: 0 },
          officialQuota: null,
          credentials: [],
        }),
        acquire: () => ({ kind: "unavailable" }),
      },
      config: { enabled: true, base_url: "http://127.0.0.1:1/v1", timeout_seconds: 30 } as never,
      getMasterKey: () => "fake-master",
    }));
    const denied = await app.request("/admin/opencode/usage");
    expect(denied.status).toBe(401);

    const response = await app.request("/admin/opencode/usage", {
      headers: { Authorization: "Bearer fake-master" },
    });
    expect(response.status).toBe(200);
    const body = await response.json() as Record<string, unknown>;
    expect(body).toMatchObject({
      clientRequests: { total: 1, succeeded: 1 },
      upstreamAttempts: { total: 2, succeeded: 1, failed: 1 },
      officialQuota: null,
    });
    expect(Array.isArray(body.recent)).toBe(true);
    expect(JSON.stringify(body)).not.toContain("cred-raw");
  });
});
