import { randomUUID } from "node:crypto";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { MAX_OPENCODE_CREDENTIALS, OpenCodeCredentialInputSchema, type OpenCodeKeyStore } from "../../auth/opencode-key-store.js";
import type { OpenCodePool } from "../../auth/opencode-pool.js";
import { OpenCodeUpstream } from "../../proxy/opencode-sidecar-upstream.js";
import type { UpstreamAdapter } from "../../proxy/upstream-adapter.js";
import type { AppConfig } from "../../config-schema.js";
import { isOpenCodeModelId, OPENCODE_MODEL_PREFIX } from "../../opencode-legacy-config.js";
import { parseOpenCodeModelRef, type OpenCodeTier } from "../../opencode/namespace.js";
import type { OpenCodeConfig } from "../../opencode/config.js";
import { createOpenCodeUpstream, resolveTimeoutSeconds } from "../../opencode/dispatch.js";
import { normalizeOpenCodeError } from "../../opencode/error-normalization.js";
import { readOpenCodeTokens } from "../../auth/opencode-usage.js";
import { isRecord } from "../../translation/shared-utils.js";
import { z } from "zod";
import { safeEqual } from "../../auth/safe-equal.js";
import { validateSession } from "../../auth/dashboard-session.js";
import { parseSessionCookie } from "../../utils/parse-cookie.js";
import { getOpenCodeUsageLedger } from "../../opencode/usage-store.js";

const path = "/admin/opencode/keys";
const createSchema = OpenCodeCredentialInputSchema.extend({ enabled: OpenCodeCredentialInputSchema.shape.enabled.default(true) });
const updateSchema = OpenCodeCredentialInputSchema.partial();
function verifyModelRef(value: string): boolean {
  return parseOpenCodeModelRef(value, { legacyOpenCode: true }) !== null || isOpenCodeModelId(value);
}

const verifySchema = z.object({ model: z.string().refine(verifyModelRef) }).strict();

interface Options {
  store: Pick<OpenCodeKeyStore, "readCredentials" | "replaceCredentials">;
  pool: Pick<OpenCodePool, "snapshot" | "acquire">;
  config: AppConfig["ocgo"];
  /** New OpenCode section; when present verification uses the direct provider path. */
  opencode?: OpenCodeConfig;
  getMasterKey: () => string | null;
}

export function createOpenCodeAdminRoutes({ store, pool, config, opencode, getMasterKey }: Options): Hono {
  const app = new Hono();
  const reject = (c: Context) => c.json({ error: "Dashboard login or master API key required" }, 401, { "X-Dashboard-Auth": "required" });
  app.use(`${path}/*`, async (c, next) => {
    c.header("Cache-Control", "no-store");
    const provided = /^Bearer ([^\s]+)$/i.exec(c.req.header("Authorization") ?? "")?.[1];
    const master = getMasterKey();
    if (provided && master && safeEqual(provided, master)) return next();

    const session = parseSessionCookie(c.req.header("cookie"));
    if (!session || !validateSession(session)) return reject(c);
    if (c.req.method !== "GET" && ![undefined, "same-origin", "none"].includes(c.req.header("Sec-Fetch-Site"))) {
      return c.json({ error: "Cross-origin OpenCode management is not allowed" }, 403);
    }
    return next();
  });
  const limit = bodyLimit({ maxSize: 32 * 1024, onError: (c) => c.json({ error: "OpenCode request body too large" }, 413) });
  const readJson = (c: Context) => /^application\/json(?:\s*;|$)/i.test(c.req.header("Content-Type") ?? "")
    ? c.req.json<unknown>().catch(() => null) : null;
  const storeError = (c: Context) => c.json({ error: "OpenCode credential store is unavailable" }, 503);

  app.get(path, (c) => {
    try { return c.json({ enabled: true, ...pool.snapshot() }); } catch { return storeError(c); }
  });

  app.get("/admin/opencode/usage", async (c, next) => {
    c.header("Cache-Control", "no-store");
    const provided = /^Bearer ([^\s]+)$/i.exec(c.req.header("Authorization") ?? "")?.[1];
    const master = getMasterKey();
    if (!(provided && master && safeEqual(provided, master))) {
      const session = parseSessionCookie(c.req.header("cookie"));
      if (!session || !validateSession(session)) return reject(c);
    }
    return next();
  }, (c) => {
    const ledger = getOpenCodeUsageLedger();
    const records = ledger.list();
    const summary = ledger.summary();
    return c.json({
      ...summary,
      history: ledger.history(24, "hourly"),
      // Recent records are already sanitized (no keys, hashed credential refs).
      recent: records.slice(-100).reverse(),
      credentials: pool.snapshot().credentials.map((entry) => ({ id: entry.id, name: entry.name, enabled: entry.enabled })),
    });
  });

  app.post(path, limit, async (c) => {
    const parsed = createSchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: "Invalid OpenCode credential fields" }, 400);
    const id = randomUUID();
    try {
      const entries = store.readCredentials();
      if (entries.length >= MAX_OPENCODE_CREDENTIALS) return c.json({ error: "OpenCode credential pool is full" }, 409);
      if (entries.some((entry) => entry.apiKey === parsed.data.apiKey)) return c.json({ error: "OpenCode credential already exists" }, 409);
      store.replaceCredentials([...entries, { ...parsed.data, id }]);
      pool.snapshot(); // Reconcile in-memory health/affinity before the next mutation.
    } catch { return storeError(c); }
    return c.json({ id }, 201);
  });

  app.patch(`${path}/:id`, limit, async (c) => {
    const parsed = updateSchema.safeParse(await readJson(c));
    if (!parsed.success || Object.keys(parsed.data).length === 0) return c.json({ error: "Invalid OpenCode credential fields" }, 400);
    const id = c.req.param("id");
    try {
      const entries = store.readCredentials();
      const entry = entries.find((item) => item.id === id);
      if (!entry) return c.json({ error: "OpenCode credential not found" }, 404);
      const patch = parsed.data;
      if (patch.apiKey && entries.some((item) => item.id !== id && item.apiKey === patch.apiKey)) {
        return c.json({ error: "OpenCode credential already exists" }, 409);
      }
      const next = { ...entry, ...patch };
      if (next.apiKey !== entry.apiKey && patch.quotaGroup === undefined) next.quotaGroup = null;
      store.replaceCredentials(entries.map((item) => item.id === id ? next : item));
      pool.snapshot();
    } catch { return storeError(c); }
    return c.json({ id });
  });

  app.delete(`${path}/:id`, (c) => {
    try {
      const entries = store.readCredentials();
      const remaining = entries.filter(({ id }) => id !== c.req.param("id"));
      if (remaining.length === entries.length) return c.json({ error: "OpenCode credential not found" }, 404);
      store.replaceCredentials(remaining);
      pool.snapshot();
    } catch { return storeError(c); }
    return c.body(null, 204);
  });
  app.post(`${path}/:id/verify`, limit, async (c) => {
    
    const parsed = verifySchema.safeParse(await readJson(c));
    if (!parsed.success) return c.json({ error: "Select a configured OpenCode model" }, 400);
    const { model } = parsed.data;
    const ref = parseOpenCodeModelRef(model, { legacyOpenCode: true });
    const bareModel = ref?.modelId ?? model;
    const tier = ref?.tier as OpenCodeTier | undefined;
    const id = c.req.param("id");
    let selection;
    try {
      const entry = store.readCredentials().find((item) => item.id === id);
      if (!entry) return c.json({ error: "OpenCode credential not found" }, 404);
      if (!entry.models.includes(bareModel)) return c.json({ error: "Model not assigned to this OpenCode credential" }, 400);
      selection = pool.acquire(bareModel, undefined, undefined, id);
    } catch { return storeError(c); }
    if (selection.kind === "backoff") {
      return c.json({ error: "OpenCode credential is cooling down" }, 429, { "Retry-After": String(selection.retryAfterSeconds) });
    }
    if (selection.kind !== "selected") return c.json({ error: "OpenCode credential is disabled, unavailable or busy" }, 409);
    const { lease } = selection;
    const abort = new AbortController();
    const timeoutSeconds = Math.min(15, resolveTimeoutSeconds({
      opencode,
      legacyTimeoutSeconds: config.timeout_seconds,
    }));
    const timeout = AbortSignal.timeout(Math.max(1, timeoutSeconds) * 1000);
    const signal = AbortSignal.any([c.req.raw.signal, abort.signal, timeout]);
    const settle = lease.beginAttempt();
    try {
      const upstream: UpstreamAdapter = opencode
        ? createOpenCodeUpstream({ config: opencode, modelId: bareModel, ...(tier ? { tier } : {}), apiKey: lease.apiKey })
        : new OpenCodeUpstream(config.base_url, lease.apiKey, timeoutSeconds);
      const response = await upstream.createResponse({
        model: opencode ? bareModel : `${OPENCODE_MODEL_PREFIX}${bareModel}`,
        input: [{ role: "user", content: [{ type: "input_text", text: "Reply with OK." }] }],
        stream: true, store: false,
      }, signal);
      for await (const event of upstream.parseStream(response)) {
        if (signal.aborted) break;
        if (event.event === "response.completed" && isRecord(event.data) && isRecord(event.data.response)) {
          settle?.("succeeded", readOpenCodeTokens(event.data.response));
          return c.json({ ok: true });
        }
      }
      if (timeout.aborted) return c.json({ error: "OpenCode verification did not complete" }, 504);
      return c.json({ error: "OpenCode verification did not complete" }, 502);
    } catch (e) {
      const info = normalizeOpenCodeError(e);
      if (info && !signal.aborted) {
        lease.reportFailure(info.failure, info.retryAfterSeconds);
        if (info.retryAfterSeconds !== undefined) c.header("Retry-After", String(info.retryAfterSeconds));
        return c.json(
          { error: "OpenCode verification failed", code: info.code },
          info.status === 429 ? 429 : info.status === 504 || timeout.aborted ? 504 : 502,
        );
      }
      if (timeout.aborted) return c.json({ error: "OpenCode verification failed" }, 504);
      return c.json({ error: "OpenCode verification failed" }, 502);
    } finally {
      settle?.(signal.aborted ? "cancelled" : "failed");
      abort.abort();
      lease.release();
    }
  });
  return app;
}
