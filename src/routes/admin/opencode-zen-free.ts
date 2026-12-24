/**
 * Admin API for the zen-free aggregated pool.
 *
 * GET reports the persisted switches plus the live pool snapshot. POST updates the
 * switches in `data/local.yaml` and hot-applies them (no restart), so the dashboard
 * is the configuration surface instead of sending users to edit YAML by hand.
 * `/reset` remains the only way to clear the channel breaker.
 */

import { Hono, type Context } from "hono";
import { safeEqual } from "../../auth/safe-equal.js";
import { validateSession } from "../../auth/dashboard-session.js";
import { parseSessionCookie } from "../../utils/parse-cookie.js";
import type { OpenCodeConfig } from "../../opencode/config.js";
import type { ZenFreePool } from "../../opencode/zen-free-pool.js";

const PATH = "/admin/opencode/zen-free";

export interface OpenCodeZenFreePatch {
  enabled?: boolean;
  pool_all_keys?: boolean;
}

export interface OpenCodeZenFreeState {
  enabled: boolean;
  pool_all_keys: boolean;
  pool: ZenFreePool | null;
}

export interface OpenCodeZenFreeOptions {
  /** Static compatibility inputs for tests / callers that own a pool directly. */
  pool?: ZenFreePool | null;
  config?: OpenCodeConfig;
  /** Prefer dynamic state so settings changes are visible without rebuilding routes. */
  resolveState?: () => OpenCodeZenFreeState;
  /** Override persistence (tests). Defaults to writing local.yaml + reloading config. */
  persist?: (patch: OpenCodeZenFreePatch) => Promise<void> | void;
  getMasterKey: () => string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsePatch(body: unknown): OpenCodeZenFreePatch | string {
  if (!isRecord(body)) return "request body must be a JSON object";
  const keys = Object.keys(body);
  if (keys.length === 0) return "provide enabled and/or pool_all_keys";
  if (keys.some((key) => key !== "enabled" && key !== "pool_all_keys")) {
    return "only enabled and pool_all_keys can be updated";
  }
  const patch: OpenCodeZenFreePatch = {};
  if ("enabled" in body) {
    if (typeof body.enabled !== "boolean") return "enabled must be a boolean";
    patch.enabled = body.enabled;
  }
  if ("pool_all_keys" in body) {
    if (typeof body.pool_all_keys !== "boolean") return "pool_all_keys must be a boolean";
    patch.pool_all_keys = body.pool_all_keys;
  }
  return patch;
}

/** Persist the switches into the local overlay and reload the config singleton. */
export async function persistZenFreeSettings(patch: OpenCodeZenFreePatch): Promise<void> {
  const [{ mutateYaml }, configModule, { migrateLegacyOpenCodeSection }] = await Promise.all([
    import("../../utils/yaml-mutate.js"),
    import("../../config.js"),
    import("../../opencode/config.js"),
  ]);
  mutateYaml(configModule.getLocalConfigPath(), (data: Record<string, unknown>) => {
    // Writing the new section must not skip migration of an existing legacy `ocgo:` block.
    migrateLegacyOpenCodeSection(data);
    if (!isRecord(data.opencode)) data.opencode = {};
    const opencode = data.opencode as Record<string, unknown>;
    if (!isRecord(opencode.upstreams)) opencode.upstreams = {};
    const upstreams = opencode.upstreams as Record<string, unknown>;
    if (!isRecord(upstreams.zen_free)) upstreams.zen_free = {};
    const zenFree = upstreams.zen_free as Record<string, unknown>;
    if (patch.enabled !== undefined) zenFree.enabled = patch.enabled;
    if (patch.pool_all_keys !== undefined) zenFree.pool_all_keys = patch.pool_all_keys;
  });
  configModule.reloadAllConfigs();
}

export function createOpenCodeZenFreeRoutes(options: OpenCodeZenFreeOptions): Hono {
  const app = new Hono();
  const reject = (c: Context) => c.json({ error: "Dashboard login or master API key required" }, 401, { "X-Dashboard-Auth": "required" });

  app.use(`${PATH}/*`, async (c, next) => {
    c.header("Cache-Control", "no-store");
    const provided = /^Bearer ([^\s]+)$/i.exec(c.req.header("Authorization") ?? "")?.[1];
    const master = options.getMasterKey();
    if (provided && master && safeEqual(provided, master)) return next();
    const session = parseSessionCookie(c.req.header("cookie"));
    if (!session || !validateSession(session)) return reject(c);
    if (c.req.method !== "GET" && ![undefined, "same-origin", "none"].includes(c.req.header("Sec-Fetch-Site"))) {
      return c.json({ error: "Cross-origin OpenCode management is not allowed" }, 403);
    }
    return next();
  });

  const readState = (): OpenCodeZenFreeState => {
    if (options.resolveState) return options.resolveState();
    const config = options.config;
    const enabled = Boolean(config?.enabled && config.upstreams.zen_free.enabled);
    return {
      enabled,
      pool_all_keys: config?.upstreams.zen_free.pool_all_keys ?? false,
      pool: options.pool ?? null,
    };
  };

  const publicState = () => {
    const state = readState();
    return {
      enabled: state.enabled,
      pool_all_keys: state.pool_all_keys,
      snapshot: state.enabled && state.pool ? state.pool.snapshot() : null,
    };
  };

  app.get(PATH, (c) => c.json(publicState()));

  app.post(PATH, async (c) => {
    const body: unknown = await c.req.json().catch(() => null);
    const patch = parsePatch(body);
    if (typeof patch === "string") return c.json({ error: patch }, 400);
    try {
      await (options.persist ?? persistZenFreeSettings)(patch);
    } catch (error) {
      return c.json({ ok: false, error: error instanceof Error ? error.message : "failed to save settings" }, 500);
    }
    return c.json({ ok: true, ...publicState() });
  });

  app.post(`${PATH}/reset`, async (c) => {
    const state = readState();
    const pool = state.pool;
    if (!pool) return c.json({ ok: false, error: "zen-free pool is disabled" }, 409);
    const body: unknown = await c.req.json().catch(() => ({}));
    const scope = (body && typeof body === "object" && (body as { scope?: unknown }).scope) || "breaker";
    if (scope === "all") {
      pool.reset();
      return c.json({ ok: true, scope: "all" });
    }
    if (scope !== "breaker") return c.json({ ok: false, error: "scope must be breaker or all" }, 400);
    pool.resetBreaker();
    return c.json({ ok: true, scope: "breaker", snapshot: pool.snapshot() });
  });

  return app;
}
