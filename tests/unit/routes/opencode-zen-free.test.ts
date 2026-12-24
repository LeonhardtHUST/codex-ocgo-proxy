import { describe, expect, it, vi } from "vitest";
import { createSession } from "@src/auth/dashboard-session.js";
import { OpenCodeConfigSchema } from "@src/opencode/config.js";
import { ZenFreePool } from "@src/opencode/zen-free-pool.js";
import { createOpenCodeZenFreeRoutes } from "@src/routes/admin/opencode-zen-free.js";

vi.mock("@src/config.js", () => ({ getConfig: () => ({ session: { ttl_minutes: 5 } }) }));

function config(overrides: Record<string, unknown> = {}) {
  return OpenCodeConfigSchema.parse({
    enabled: true,
    upstreams: { zen_free: { enabled: true, pool_all_keys: true } },
    ...overrides,
  });
}

function app(pool: ZenFreePool | null, cfg = config()) {
  return createOpenCodeZenFreeRoutes({ pool, config: cfg, getMasterKey: () => "master-key" });
}

const auth = { Authorization: "Bearer master-key" };

describe("zen-free admin routes", () => {
  it("requires the master key or a dashboard session", async () => {
    const instance = app(new ZenFreePool({ readCredentials: () => [] }, { poolAllKeys: true }));
    expect((await instance.request("/admin/opencode/zen-free")).status).toBe(401);
  });

  it("reports the switch state and a null snapshot when the pool is off", async () => {
    const instance = app(null, config({ upstreams: { zen_free: { enabled: false, pool_all_keys: false } } }));
    const response = await instance.request("/admin/opencode/zen-free", { headers: auth });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ enabled: false, pool_all_keys: false, snapshot: null });
  });

  it("returns the pool snapshot when enabled", async () => {
    const pool = new ZenFreePool({
      readCredentials: () => [{ id: "k1", enabled: true, apiKey: "secret", models: ["big-pickle"], quotaGroup: null }],
    }, { poolAllKeys: true });
    const instance = app(pool);
    const response = await instance.request("/admin/opencode/zen-free", { headers: auth });
    const body = await response.json() as { enabled: boolean; snapshot: { keys: Array<{ id: string }> } };
    expect(body.enabled).toBe(true);
    expect(body.snapshot.keys).toHaveLength(1);
  });

  it("refuses to reset when the pool is disabled", async () => {
    const instance = app(null);
    const response = await instance.request("/admin/opencode/zen-free/reset", { method: "POST", headers: auth });
    expect(response.status).toBe(409);
  });

  it("resets the channel breaker by default and everything on request", async () => {
    const pool = new ZenFreePool({
      readCredentials: () => [{ id: "k1", enabled: true, apiKey: "secret", models: ["big-pickle"], quotaGroup: null }],
    }, { poolAllKeys: true, breakerThreshold: 1 });
    pool.recordFailure("k1", "free_limit", 1);
    expect(pool.snapshot().channel.open).toBe(true);

    const instance = app(pool);
    const breaker = await instance.request("/admin/opencode/zen-free/reset", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(breaker.status).toBe(200);
    expect(await breaker.json()).toMatchObject({ ok: true, scope: "breaker" });
    expect(pool.snapshot().channel.open).toBe(false);

    pool.recordFailure("k1", "rate_limited", 60);
    const all = await instance.request("/admin/opencode/zen-free/reset", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "all" }),
    });
    expect(await all.json()).toMatchObject({ ok: true, scope: "all" });
    expect(pool.snapshot().keys[0].cooldownSeconds).toBe(0);
  });

  it("rejects cross-origin cookie resets but accepts same-origin dashboard requests", async () => {
    const pool = new ZenFreePool({ readCredentials: () => [] }, { poolAllKeys: true });
    const instance = app(pool);
    const cookie = { Cookie: `_codex_session=${createSession().id}` };
    const crossOrigin = await instance.request("/admin/opencode/zen-free/reset", {
      method: "POST",
      headers: { ...cookie, "Sec-Fetch-Site": "cross-site", "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(crossOrigin.status).toBe(403);
    const sameOrigin = await instance.request("/admin/opencode/zen-free/reset", {
      method: "POST",
      headers: { ...cookie, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(sameOrigin.status).toBe(200);
  });

  it("rejects an unknown reset scope", async () => {
    const pool = new ZenFreePool({ readCredentials: () => [] }, { poolAllKeys: true });
    const instance = app(pool);
    const response = await instance.request("/admin/opencode/zen-free/reset", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "everything" }),
    });
    expect(response.status).toBe(400);
  });
  it("updates enabled and pool_all_keys in place and returns the new live state", async () => {
    let state = { enabled: false, pool_all_keys: false, pool: null as ZenFreePool | null };
    const persist = vi.fn((patch: { enabled?: boolean; pool_all_keys?: boolean }) => {
      if (patch.enabled !== undefined) state = { ...state, enabled: patch.enabled };
      if (patch.pool_all_keys !== undefined) state = { ...state, pool_all_keys: patch.pool_all_keys };
      if (state.enabled && state.pool_all_keys) {
        state = { ...state, pool: new ZenFreePool({ readCredentials: () => [] }, { poolAllKeys: true }) };
      }
    });
    const instance = createOpenCodeZenFreeRoutes({
      resolveState: () => state,
      persist,
      getMasterKey: () => "master-key",
    });

    const enabledOnly = await instance.request("/admin/opencode/zen-free", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(enabledOnly.status).toBe(200);
    expect(await enabledOnly.json()).toMatchObject({ ok: true, enabled: true, pool_all_keys: false, snapshot: null });
    expect(persist).toHaveBeenLastCalledWith({ enabled: true });

    const both = await instance.request("/admin/opencode/zen-free", {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true, pool_all_keys: true }),
    });
    expect(both.status).toBe(200);
    const body = await both.json() as { ok: boolean; enabled: boolean; pool_all_keys: boolean; snapshot: unknown };
    expect(body).toMatchObject({ ok: true, enabled: true, pool_all_keys: true });
    expect(body.snapshot).not.toBeNull();
  });

  it("rejects malformed settings updates without calling persistence", async () => {
    const persist = vi.fn();
    const instance = createOpenCodeZenFreeRoutes({
      resolveState: () => ({ enabled: false, pool_all_keys: false, pool: null }),
      persist,
      getMasterKey: () => "master-key",
    });
    for (const body of [{}, { enabled: "yes" }, { pool_all_keys: 1 }, { upstreams: {} }, null]) {
      const response = await instance.request("/admin/opencode/zen-free", {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(400);
    }
    expect(persist).not.toHaveBeenCalled();
  });

  it("refuses unauthenticated settings updates", async () => {
    const persist = vi.fn();
    const instance = createOpenCodeZenFreeRoutes({
      resolveState: () => ({ enabled: false, pool_all_keys: false, pool: null }),
      persist,
      getMasterKey: () => "master-key",
    });
    const response = await instance.request("/admin/opencode/zen-free", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(response.status).toBe(401);
    expect(persist).not.toHaveBeenCalled();
  });

});
