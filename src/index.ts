import { readLanRuntime, type LanRuntimeState } from "./utils/lan-access.js";
import "./utils/install-dev-logger.js";

import { Hono } from "hono";
import { serve } from "@hono/node-server";
import { loadConfig, loadFingerprint, getConfig, hasLocalOverride } from "./config.js";
import { initContext } from "./context.js";
import { AccountPool } from "./auth/account-pool.js";
import { RefreshScheduler } from "./auth/refresh-scheduler.js";
import { KeepaliveScheduler } from "./auth/keepalive-scheduler.js";

import { requestId } from "./middleware/request-id.js";
import { logger } from "./middleware/logger.js";
import { errorHandler } from "./middleware/error-handler.js";
import { dashboardAuth } from "./middleware/dashboard-auth.js";
import { logCapture } from "./middleware/log-capture.js";
import { cors } from "./middleware/cors.js";

import type { Server } from "http";
import type { UpstreamAdapter } from "./proxy/upstream-adapter.js";
import { createAuthRoutes } from "./routes/auth.js";
import { createAccountRoutes } from "./routes/accounts.js";
import { createChatRoutes } from "./routes/chat.js";
import { createMessagesRoutes } from "./routes/messages.js";
import { createGeminiRoutes } from "./routes/gemini.js";
import { createModelRoutes } from "./routes/models.js";
import { createWebRoutes } from "./routes/web.js";
import { CookieJar } from "./proxy/cookie-jar.js";
import { ProxyPool } from "./proxy/proxy-pool.js";
import { setWsPoolConfig, getWsPool } from "./proxy/ws-pool.js";
import { createProxyRoutes } from "./routes/proxies.js";
import { createResponsesRoutes } from "./routes/responses.js";
import { ResponsesWebSocketServer } from "./routes/responses-websocket.js";
import { createImagesRoutes } from "./routes/images.js";
import { startUpdateChecker, stopUpdateChecker } from "./update-checker.js";
import { startMemoModelRefresher } from "./memo-model-refresher.js";
import { fetchRemotePricingCatalog, startPricingSyncScheduler } from "./auth/pricing-sync.js";
import { startProxyUpdateChecker, stopProxyUpdateChecker, setCloseHandler, getDeployMode } from "./self-update.js";
import { initProxy } from "./tls/proxy.js";
import { cleanupStaleLocks } from "./auth/refresh-lock.js";
import { initTransport, getTransport } from "./tls/transport.js";
import {
  loadStaticModels,
  applyBackendModelsForPlan,
  hasAccountSnapshots,
  OFFICIAL_CATALOG_PLAN,
} from "./models/model-store.js";
import { startModelRefresh, stopModelRefresh } from "./models/model-fetcher.js";
import { OfficialCatalogSync, toBackendModelEntries } from "./models/official-model-catalog.js";
import { startQuotaRefresh, stopQuotaRefresh } from "./auth/usage-refresher.js";
import { ActiveQuotaRefresher } from "./auth/active-quota-refresher.js";
import { UsageStatsStore } from "./auth/usage-stats.js";
import { startSessionCleanup, stopSessionCleanup } from "./auth/dashboard-session.js";
import { createDashboardAuthRoutes } from "./routes/dashboard-login.js";
import { OpenAIUpstream } from "./proxy/openai-upstream.js";
import { AnthropicUpstream } from "./proxy/anthropic-upstream.js";
import { GeminiUpstream } from "./proxy/gemini-upstream.js";
import { ApiKeyPool } from "./auth/api-key-pool.js";
import { OpenCodeKeyStore } from "./auth/opencode-key-store.js";
import { startOpenCodeCatalogRefresh } from "./opencode/catalog-runtime.js";
import { getOpenCodeCatalog } from "./opencode/catalog-runtime.js";
import { RustRouterProcess, setActiveRustRouter } from "./opencode/rust-router.js";
import { createKeySelector, createZenFreePool, freeModelPredicate } from "./opencode/zen-free-runtime.js";
import { ZenFreePool } from "./opencode/zen-free-pool.js";
import { createOpenCodeZenFreeRoutes } from "./routes/admin/opencode-zen-free.js";
import { createAutostartRoutes } from "./routes/admin/autostart.js";
import { enableAutostart } from "./autostart/index.js";
import { FallbackGraphStore } from "./opencode/fallback-graph/store.js";
import { createOpenCodeFallbackGraphRoutes } from "./routes/admin/opencode-fallback-graph.js";
import { createOpenCodeAdminRoutes } from "./routes/admin/opencode.js";
import { providerDescriptorForRoute, providerIdForRoute } from "./opencode/providers.js";
import { OpenCodePool } from "./auth/opencode-pool.js";
import { ClientKeyPool } from "./auth/client-key-pool.js";
import { FallbackUpstreamStore } from "./auth/fallback-upstream.js";
import { createApiKeyRoutes } from "./routes/api-keys.js";
import { ApiKeyModelCache } from "./auth/api-key-model-cache.js";
import { ApiKeyMemoStore } from "./auth/api-key-memo-store.js";
import { createEmbeddingsRoutes } from "./routes/embeddings.js";
import { createRuntimeUpstreamRouter } from "./proxy/upstream-router-bootstrap.js";
import { startOllamaBridge, stopOllamaBridge } from "./ollama/server.js";
import { createOfficialAgentRoutes } from "./routes/official-agent.js";
import { installUncaughtErrorHandlers } from "./logs/error-log.js";
import { awaitServerListening } from "./utils/await-listening.js";
import { getDataDir } from "./paths.js";
import { InstanceLockedError, acquireInstanceLock, type InstanceLockHandle } from "./utils/instance-lock.js";

export interface ServerHandle {
  close: () => Promise<void>;
  port: number;
}

export interface StartOptions {
  host?: string;
  port?: number;
  /** Who is starting the backend; recorded in the instance lock for diagnostics. */
  entrypoint?: "cli" | "desktop";
}

function urlHostForLocalRequest(host: string): string {
  if (host === "0.0.0.0" || host === "::") return "127.0.0.1";
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

/**
 * Core startup logic shared by CLI and Electron entry points.
 * Throws on config errors instead of calling process.exit().
 */
/** Rust router owned by the running server, stopped on shutdown. */
let rustRouter: RustRouterProcess | null = null;

export async function startServer(options?: StartOptions): Promise<ServerHandle> {
  // Funnel uncaught errors / unhandled rejections into the local
  // error log before anything else can throw. Idempotent — Electron
  // main may have already called this earlier.
  installUncaughtErrorHandlers("server");

  // Load configuration
  console.log("[Init] Loading configuration...");
  const config = loadConfig();
  const fingerprint = loadFingerprint();

  // One backend per data directory. CLI and the desktop shell share `data/` (two SQLite
  // databases, scheduler state, several caches), so a second starter must fail loudly here
  // instead of silently writing the same files as the first one.
  const instanceLock: InstanceLockHandle = acquireInstanceLock({
    dataDir: getDataDir(),
    kind: options?.entrypoint === "desktop" ? "desktop" : "cli",
  });

  // Load static model catalog (before transport/auth init)
  loadStaticModels();

  // Official catalog sync (Branch C). Runs after loadStaticModels() so the
  // normal config/data cache load happens first. The snapshot is refreshed
  // when missing or older than `model.official_catalog_refresh_hours`, and
  // seeds the store only when no authenticated snapshot exists. ModelFetcher
  // keeps it fresh on later cycles. No credentials are involved, so all
  // failures only warn and startup continues to the authenticated fetch.
  let officialCatalogSync: OfficialCatalogSync | null = null;
  if (config.model.official_catalog_sync) {
    officialCatalogSync = new OfficialCatalogSync({
      maxAgeMs: config.model.official_catalog_refresh_hours * 60 * 60 * 1000,
    });
    try {
      const snapshot = await officialCatalogSync.refreshIfStale();
      if (snapshot && snapshot.models.length > 0 && !hasAccountSnapshots()) {
        applyBackendModelsForPlan(OFFICIAL_CATALOG_PLAN, toBackendModelEntries(snapshot.models));
        console.log(`[Init] Seeded ${snapshot.models.length} official models from ${snapshot.sourceUrl}`);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[Init] Official catalog seed skipped: ${msg}`);
    }
  }

  // Detect proxy (config > env > auto-detect local ports)
  await initProxy();

  // Initialize TLS transport (auto-selects curl CLI or libcurl FFI)
  const transport = await initTransport();
  initContext(config, fingerprint, transport);

  // Clean up stale refresh locks from previous crashes
  cleanupStaleLocks();

  // Initialize managers
  const accountPool = new AccountPool();
  const refreshScheduler = new RefreshScheduler(accountPool);
  const cookieJar = new CookieJar();
  const proxyPool = new ProxyPool();
  const keepaliveScheduler = new KeepaliveScheduler(accountPool, cookieJar);
  refreshScheduler.setProxyPool(proxyPool);

  // Reactive refresh: when upstream 401 marks an account expired, trigger immediate RT→AT refresh.
  // Skip if the scheduler itself just marked it expired (permanent failure) — isRefreshing() is
  // still true at that point because the callback fires synchronously inside doRefresh's try block.
  accountPool.onExpired((id) => {
    if (!refreshScheduler.isRefreshing(id)) {
      refreshScheduler.triggerRefreshNow(id);
    }
  });

  // Create Hono app
  const app = new Hono();

  // Global middleware
  app.use("*", cors);
  app.use("*", requestId);
  app.use("*", logger);
  app.onError(errorHandler);
  app.use("*", dashboardAuth);
  app.use("*", logCapture);

  // Build upstream router from config
  const cfg = getConfig();

  // Wire WS connection pool to user config (defaults to enabled). Without
  // this call `getWsPool()` would always use DEFAULT_WS_POOL_CONFIG and
  // ignore `ws_pool.enabled: false` overrides — breaking the rollback path.
  setWsPoolConfig({
    enabled: cfg.ws_pool.enabled,
    maxAgeMs: cfg.ws_pool.max_age_ms,
    maxPerAccount: cfg.ws_pool.max_per_account,
  });
  const adapters = new Map<string, UpstreamAdapter>();
  if (cfg.providers.openai) {
    adapters.set(
      "openai",
      new OpenAIUpstream("openai", cfg.providers.openai.api_key, cfg.providers.openai.base_url),
    );
    console.log("[Init] OpenAI upstream configured");
  }
  if (cfg.providers.anthropic) {
    adapters.set("anthropic", new AnthropicUpstream(cfg.providers.anthropic.api_key, cfg.providers.anthropic.base_url));
    console.log("[Init] Anthropic upstream configured");
  }
  if (cfg.providers.gemini) {
    adapters.set("gemini", new GeminiUpstream(cfg.providers.gemini.api_key, cfg.providers.gemini.base_url));
    console.log("[Init] Gemini upstream configured");
  }
  for (const [name, provider] of Object.entries(cfg.providers.custom)) {
    adapters.set(name, new OpenAIUpstream(name, provider.api_key, provider.base_url));
    console.log(`[Init] Custom upstream "${name}" configured (${provider.base_url})`);
    for (const model of provider.models) {
      if (!cfg.model_routing[model]) {
        cfg.model_routing[model] = name;
      }
    }
  }
  // Initialize API key pool for runtime-managed third-party keys
  const apiKeyPool = new ApiKeyPool();
  const hasApiKeys = apiKeyPool.getAll().length > 0;
  const upstreamRouter = createRuntimeUpstreamRouter(adapters, cfg.model_routing, apiKeyPool, proxyPool);
  const openCodeStore = new OpenCodeKeyStore();
  const fallbackGraphStore = new FallbackGraphStore();
  const baseOpenCodePool = new OpenCodePool(openCodeStore);
  // zen-free aggregation: free models may rotate over every credential when enabled.
  // The pool is resolved dynamically so toggling it in the dashboard applies immediately.
  const zenFreeCredentialSource = { readCredentials: () => openCodeStore.readCredentials() };
  let zenFreePool = createZenFreePool(zenFreeCredentialSource, cfg.opencode);
  const getZenFreePool = () => {
    const current = getConfig().opencode;
    if (!current.enabled || !current.upstreams.zen_free.enabled || !current.upstreams.zen_free.pool_all_keys) {
      zenFreePool = null;
      return null;
    }
    if (!zenFreePool) zenFreePool = new ZenFreePool(zenFreeCredentialSource, { poolAllKeys: true });
    return zenFreePool;
  };
  const keySelector = createKeySelector({
    pool: baseOpenCodePool,
    getZenFree: getZenFreePool,
    isFreeModel: freeModelPredicate(getOpenCodeCatalog()),
  });
  const legacyOpenCodeOptions = { config: cfg.ocgo, pool: keySelector, opencode: cfg.opencode, graphStore: fallbackGraphStore };
  /** Bridge for the chat-completions / messages inbound routes. */
  const opencodeBridge = { legacy: cfg.ocgo, opencode: cfg.opencode, pool: keySelector };
  // The namespace is always registered: opencode is a first-class provider, not an opt-in.
  upstreamRouter.enableOpenCodeNamespace();
  // OpenCode provider family: catalog refresh runs off the request path.
  upstreamRouter.setLegacyOpenCodePrefix(cfg.opencode?.legacy_prefix ?? true);
  startOpenCodeCatalogRefresh(cfg.opencode);

  // In-repo Rust router: started after the catalog exists, so it can be seeded.
  rustRouter = null;
  if (cfg.opencode.rust_routing.enabled && !cfg.opencode.rust_routing.legacy_sidecar) {
    rustRouter = new RustRouterProcess({
      config: cfg.opencode.rust_routing,
      upstreamRoots: {
        go: cfg.opencode.upstreams.go.base_url,
        zen: cfg.opencode.upstreams.zen.base_url,
      },
    });
    setActiveRustRouter(rustRouter);
    void rustRouter.start().then(async (ready) => {
      if (!ready) {
        console.warn(`[OpenCode] Rust router degraded: ${rustRouter?.status().lastError ?? "unknown"}`);
        return;
      }
      await rustRouter?.pushCatalog(getOpenCodeCatalog());
      console.log(`[OpenCode] Rust router ready on port ${cfg.opencode!.rust_routing.port}`);
    });
  }
  if (hasApiKeys) console.log(`[Init] API key pool: ${apiKeyPool.getAll().length} key(s) loaded`);

  // Daily memo model-list refresher (opt-out via local.yaml: api_keys.memo_auto_refresh: false)
  const apiKeyModelCache = new ApiKeyModelCache();
  const memoStore = new ApiKeyMemoStore();
  let stopMemoModelRefresher: (() => void) | null = null;
  if (cfg.api_keys?.memo_auto_refresh !== false) {
    stopMemoModelRefresher = startMemoModelRefresher(memoStore, apiKeyModelCache);
    const memoCount = memoStore.list().length;
    if (memoCount > 0) console.log(`[Init] Memo model refresher: daily cycle for ${memoCount} memo(s)`);
  }

  // Multi-source dynamic pricing catalog sync (opt-out via pricing.auto_sync: false)
  let stopPricingSync: (() => void) | null = null;
  if (cfg.pricing?.auto_sync !== false) {
    const urls = cfg.pricing?.table_urls;
    const intervalMs = (cfg.pricing?.sync_interval_hours ?? 24) * 60 * 60 * 1000;
    const startupAbort = new AbortController();
    const stopScheduler = startPricingSyncScheduler({ urls, intervalMs });
    stopPricingSync = () => {
      startupAbort.abort();
      stopScheduler();
    };
    fetchRemotePricingCatalog({ urls, signal: startupAbort.signal }).catch(() => {});
  }

  // Initialize Client Key pool for distribution
  const clientKeyPool = new ClientKeyPool(
    undefined,
    () => getConfig().server.proxy_api_key ?? accountPool.getProxyApiKey() ?? null,
  );
  const hasClientKeys = clientKeyPool.getAll().length > 0;
  if (hasClientKeys) console.log(`[Init] Client key pool: ${clientKeyPool.getAll().length} key(s) loaded`);

  // Last-resort upstream apikey (single, Responses API wire). Used only when
  // every OAuth account is unavailable.
  const fallbackUpstreamStore = new FallbackUpstreamStore();

  // Mount routes
  const authRoutes = createAuthRoutes(accountPool, refreshScheduler, apiKeyPool);
  const accountRoutes = createAccountRoutes(accountPool, refreshScheduler, cookieJar, proxyPool, fallbackUpstreamStore);
  const chatRoutes = createChatRoutes(accountPool, cookieJar, proxyPool, upstreamRouter, clientKeyPool, fallbackUpstreamStore, opencodeBridge);
  const messagesRoutes = createMessagesRoutes(accountPool, cookieJar, proxyPool, upstreamRouter, clientKeyPool, fallbackUpstreamStore, opencodeBridge);
  const geminiRoutes = createGeminiRoutes(accountPool, cookieJar, proxyPool, upstreamRouter, clientKeyPool, fallbackUpstreamStore, opencodeBridge);
  const responsesRoutes = createResponsesRoutes(accountPool, cookieJar, proxyPool, upstreamRouter, clientKeyPool, fallbackUpstreamStore, legacyOpenCodeOptions);
  const imagesRoutes = createImagesRoutes(accountPool, cookieJar, proxyPool, clientKeyPool, upstreamRouter, opencodeBridge);
  const apiKeyRoutes = createApiKeyRoutes(apiKeyPool, apiKeyModelCache, memoStore, proxyPool);
  const embeddingsRoutes = createEmbeddingsRoutes(accountPool, apiKeyPool, clientKeyPool, proxyPool, upstreamRouter, opencodeBridge);
  const proxyRoutes = createProxyRoutes(proxyPool, accountPool);
  const usageStats = new UsageStatsStore();
  usageStats.recoverBaseline(accountPool);
  let getLanRuntime: () => LanRuntimeState | null = () => null;
  const webRoutes = createWebRoutes(accountPool, usageStats, clientKeyPool, keepaliveScheduler, () => getLanRuntime());

  app.route("/", createDashboardAuthRoutes());
  app.route("/", authRoutes);
  app.route("/", accountRoutes);
  app.route("/", apiKeyRoutes);
  app.route("/", createOpenCodeAdminRoutes({
    ...legacyOpenCodeOptions,
    store: openCodeStore,
    getMasterKey: () => getConfig().server.proxy_api_key ?? accountPool.getProxyApiKey() ?? null,
  }));
  app.route("/", createOpenCodeFallbackGraphRoutes({
    store: fallbackGraphStore,
    getMasterKey: () => getConfig().server.proxy_api_key ?? accountPool.getProxyApiKey() ?? null,
  }));
  app.route("/", createOpenCodeZenFreeRoutes({
    resolveState: () => {
      const opencode = getConfig().opencode;
      return {
        enabled: opencode.enabled && opencode.upstreams.zen_free.enabled,
        pool_all_keys: opencode.upstreams.zen_free.pool_all_keys,
        pool: getZenFreePool(),
      };
    },
    getMasterKey: () => getConfig().server.proxy_api_key ?? accountPool.getProxyApiKey() ?? null,
  }));
  app.route("/", createAutostartRoutes({
    getSettings: () => ({
      mode: cfg.autostart.mode,
      scope: cfg.autostart.scope,
      runAsAdmin: cfg.autostart.run_as_admin,
      delaySeconds: cfg.autostart.delay_seconds,
    }),
    getMasterKey: () => getConfig().server.proxy_api_key ?? accountPool.getProxyApiKey() ?? null,
  }));
  // Desired-state reconciliation: only ever *adds* the entry. Removing autostart stays an
  // explicit admin action so a config edit cannot silently unschedule the user's startup.
  if (cfg.autostart.enabled) {
    void enableAutostart({
      mode: cfg.autostart.mode,
      scope: cfg.autostart.scope,
      runAsAdmin: cfg.autostart.run_as_admin,
      delaySeconds: cfg.autostart.delay_seconds,
    }).then((result) => {
      if (result.ok) console.log(`[Autostart] registered (${cfg.autostart.mode}/${cfg.autostart.scope})`);
      else if (result.elevationRequired) console.warn("[Autostart] registration needs elevation: POST /admin/autostart/elevate");
      else console.warn(`[Autostart] registration failed: ${result.error ?? "unknown"}`);
    });
  }
  app.route("/", embeddingsRoutes);
  app.route("/", chatRoutes);
  app.route("/", messagesRoutes);
  app.route("/", geminiRoutes);
  app.route("/", responsesRoutes);
  app.route("/", imagesRoutes);
  app.route("/", createOfficialAgentRoutes());
  app.route("/", proxyRoutes);
  app.route("/", createModelRoutes(apiKeyPool, clientKeyPool, {
    listProviders: () => upstreamRouter.listProviders(),
    fallbackUpstream: fallbackUpstreamStore,
  }));
  app.route("/", webRoutes);

  // Start server
  // User's explicit local.yaml host wins over programmatic options (e.g. Electron's 127.0.0.1 default)
  const port = options?.port ?? config.server.port;
  const host = hasLocalOverride("server", "host")
    ? config.server.host
    : (options?.host ?? config.server.host);

  const poolSummary = accountPool.getPoolSummary();
  const displayHost = (host === "0.0.0.0" || host === "::") ? "localhost" : host;

  // Box width in characters between the two border glyphs. Rows pad to it so a longer
  // host/port cannot push the right border out of alignment.
  const bannerWidth = 42;
  const bannerBorder = (left: string, right: string) => `${left}${"═".repeat(bannerWidth)}${right}`;
  const bannerCenter = (text: string) => {
    const pad = Math.max(0, bannerWidth - text.length);
    const before = Math.floor(pad / 2);
    return `║${" ".repeat(before)}${text}${" ".repeat(pad - before)}║`;
  };
  const bannerRow = (text: string) => `║  ${text.padEnd(bannerWidth - 2)}║`;

  console.log(`
${bannerBorder("╔", "╗")}
${bannerCenter("OpenCodeX-Router")}
${bannerBorder("╠", "╣")}
${bannerRow(`Status: ${accountPool.isAuthenticated() ? "Authenticated ✓" : "Not logged in"}`)}
${bannerRow(`Listen: http://${displayHost}:${port}`)}
${bannerRow(`API:    http://${displayHost}:${port}/v1`)}
${bannerBorder("╚", "╝")}
`);

  if (accountPool.isAuthenticated()) {
    const user = accountPool.getUserInfo();
    console.log(`  User: ${user?.email ?? "unknown"}`);
    console.log(`  Plan: ${user?.planType ?? "unknown"}`);
    console.log(`  Key:  ${config.server.proxy_api_key ?? accountPool.getProxyApiKey()}`);
    console.log(`  Pool: ${poolSummary.active} active / ${poolSummary.total} total accounts`);
  } else {
    console.log(`  Open http://${displayHost}:${port} to login`);
  }
  console.log();

  // Start dashboard session cleanup
  startSessionCleanup();

  // Start background update checkers
  // (Electron has its own native auto-updater — skip proxy update checker)
  startUpdateChecker();
  if (getDeployMode() !== "electron") {
    startProxyUpdateChecker();
  }

  // Start background model refresh (requires auth to be ready)
  startModelRefresh(accountPool, cookieJar, proxyPool, officialCatalogSync);

  // Start usage stats snapshot timer (no upstream requests — quota is collected passively)
  startQuotaRefresh(accountPool, usageStats);

  // Start active quota refresher — proactively syncs limit_reached / dirty accounts
  const activeQuotaRefresher = new ActiveQuotaRefresher(accountPool, { cookieJar, proxyPool });
  activeQuotaRefresher.start();

  // Start account keepalive scheduler (no-op when disabled in config)
  keepaliveScheduler.start();

  // Start proxy health check timer (if proxies exist)
  proxyPool.startHealthCheckTimer();

  const server = serve({
    fetch: app.fetch,
    hostname: host,
    port,
  });

  // Accept client WebSocket upgrades on /v1/responses (issue #681). The socket is
  // only a transport; each response.create frame is re-dispatched through the same
  // POST handler. HTTP POST+SSE remains the fallback. Must be closed in shutdown.
  const responsesWebsocket = new ResponsesWebSocketServer({
    server: server as Server,
    app,
    accountPool,
    clientKeyPool,
    resolveModelProvider: (model) => {
      const match = upstreamRouter.resolveMatch(model);
      const descriptor = providerDescriptorForRoute(match);
      const providerId = providerIdForRoute(match);
      return descriptor && providerId ? { providerId, descriptor } : undefined;
    },
  });

  // `serve()` returns synchronously before `listen()` actually binds.
  // Wait for the listening event (or surface bind errors as a real
  // rejection of startServer) so callers' try/catch can react —
  // notably main.ts's port-fallback path, which was getting bypassed
  // because EADDRINUSE fired after `await startServer(...)` resolved.
  await awaitServerListening(server);

  // Resolve actual port (may differ from requested when port=0)
  const addr = server.address();
  const actualPort = (addr && typeof addr === "object") ? addr.port : port;
  getLanRuntime = () => readLanRuntime(server);
  const upstreamBaseUrl = `http://${urlHostForLocalRequest(host)}:${actualPort}`;
  await startOllamaBridge(getConfig(), { upstreamBaseUrl });

  const close = async (): Promise<void> => {
    await stopOllamaBridge();
    await responsesWebsocket.close();
    return new Promise((resolve) => {
      server.close(() => {
        stopUpdateChecker();
        stopMemoModelRefresher?.();
        stopPricingSync?.();
        stopProxyUpdateChecker();
        stopModelRefresh();
        stopQuotaRefresh();
        activeQuotaRefresher.stop();
        stopSessionCleanup();
        keepaliveScheduler.destroy();
        refreshScheduler.destroy();
        proxyPool.destroy();
        cookieJar.destroy();
        accountPool.destroy();
        apiKeyPool.destroy();
        clientKeyPool.destroy();
        resolve();
      });
    });
  };

  // Record the port so the "already running" message can point at the live instance.
  instanceLock.update({ port: actualPort });

  // Crash paths cannot run this; a stale lock is reclaimed by liveness on the next start.
  process.once("exit", () => instanceLock.release());

  // Register close handler so self-update can attempt graceful shutdown before restart
  setCloseHandler(close);

  return {
    close: async () => {
      await close();
      instanceLock.release();
    },
    port: actualPort,
  };
}

// ── CLI entry point ──────────────────────────────────────────────────

async function main() {
  let handle: ServerHandle;

  // Retry on EADDRINUSE — the previous process may still be releasing the port after a self-update restart
  const MAX_RETRIES = 10;
  const RETRY_DELAY_MS = 1000;
  for (let attempt = 1; ; attempt++) {
    try {
      handle = await startServer();
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      // A second backend on the same data directory is not a transient failure: retrying
      // would just collide again, and running alongside corrupts shared state.
      if (err instanceof InstanceLockedError) {
        const port = err.holder.port ? `, port ${err.holder.port}` : "";
        console.error(
          `[Init] This data directory is already served by a ${err.holder.kind} instance ` +
            `(pid ${err.holder.pid}${port}).`,
        );
        console.error(`[Init] Lock file: ${err.file}`);
        console.error("[Init] Stop that instance first, or run this one against a different data directory.");
        process.exit(3);
      }
      if (code === "EADDRINUSE" && attempt < MAX_RETRIES) {
        console.warn(`[Init] Port in use, retrying in ${RETRY_DELAY_MS}ms (attempt ${attempt}/${MAX_RETRIES})...`);
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
        continue;
      }
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[Init] Failed to start server: ${msg}`);
      console.error("[Init] Make sure config/default.yaml and config/fingerprint.yaml exist and are valid YAML.");
      process.exit(1);
    }
  }

  // P1-7: Graceful shutdown — stop accepting, drain, then cleanup
  let shutdownCalled = false;
  const shutdown = () => {
    if (shutdownCalled) return;
    shutdownCalled = true;
    console.log("\n[Shutdown] Stopping new connections...");
    // Stop the sidecar before draining so no request is in flight to a dead router.
    void rustRouter?.stop();
    setActiveRustRouter(null);

    const forceExit = setTimeout(() => {
      console.error("[Shutdown] Timeout after 10s — forcing exit");
      process.exit(1);
    }, 10_000);
    if (forceExit.unref) forceExit.unref();

    handle.close().then(async () => {
      getTransport().destroy?.();
      try {
        await getWsPool().shutdown();
      } catch { /* never throws today, but defend against future regressions */ }
      console.log("[Shutdown] Server closed, cleanup complete.");
      clearTimeout(forceExit);
      process.exit(0);
    }).catch((err) => {
      console.error("[Shutdown] Error during cleanup:", err instanceof Error ? err.message : err);
      clearTimeout(forceExit);
      process.exit(1);
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

// Only run CLI entry when executed directly (not imported by Electron)
const isDirectRun = process.argv[1]?.includes("index");
if (isDirectRun) {
  main().catch((err) => {
    console.error("Fatal error:", err);
    process.kill(process.pid, "SIGTERM");
    setTimeout(() => process.exit(1), 2000).unref();
  });
}
