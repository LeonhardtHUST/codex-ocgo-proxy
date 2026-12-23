/**
 * Integration contract: client WebSocket `/v1/responses` + OpenCode bridge + mock upstream.
 * No real provider or account is used; the upstream is a loopback HTTP server.
 */

import { once } from "node:events";
import { createServer, type Server as HttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serve } from "@hono/node-server";
import { WebSocket } from "ws";
import type { Server } from "node:http";
import type { AccountPool } from "@src/auth/account-pool.js";
import type { ClientKeyPool } from "@src/auth/client-key-pool.js";
import type { OpenCodeCredential } from "@src/auth/opencode-key-store.js";
import { OpenCodePool } from "@src/auth/opencode-pool.js";
import { UpstreamRouter } from "@src/proxy/upstream-router.js";
import { OpenCodeConfigSchema } from "@src/opencode/config.js";
import { createResponsesRoutes } from "@src/routes/responses.js";
import { ResponsesWebSocketServer } from "@src/routes/responses-websocket.js";
import {
  OpenCodeUsageLedger,
  createMemoryOpenCodeUsagePersistence,
  resetOpenCodeUsageLedger,
  setOpenCodeUsageLedger,
} from "@src/opencode/usage-store.js";

const mockConfig = {
  server: { proxy_api_key: "fake-master" as string | null },
  model: {
    default: "gpt-5.5",
    system_prompt_strategy: "instructions" as const,
    aliases: {},
    custom_models: [],
  },
  auth: { rotation_strategy: "least_used" as const, rate_limit_backoff_seconds: 60 },
};

vi.mock("@src/config.js", () => ({ getConfig: () => mockConfig }));
vi.mock("@src/paths.js", () => ({
  getDataDir: vi.fn(() => "/tmp/test-opencode-ws-data"),
  getConfigDir: vi.fn(() => "config"),
}));

function connect(port: number, auth?: string): Promise<WebSocket> {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/responses`, {
    ...(auth ? { headers: { Authorization: auth } } : {}),
  });
  return new Promise((resolve, reject) => {
    ws.once("open", () => resolve(ws));
    ws.once("unexpected-response", (_request, response) => reject({ status: response.statusCode }));
    ws.once("error", reject);
  });
}

function nextFrames(ws: WebSocket, count: number): Promise<unknown[]> {
  const frames: unknown[] = [];
  return new Promise((resolve, reject) => {
    const onMessage = (data: Buffer | string) => {
      const parsed = JSON.parse(typeof data === "string" ? data : data.toString("utf8"));
      frames.push(parsed);
      if (frames.length >= count) {
        cleanup();
        resolve(frames);
      }
    };
    const onClose = () => {
      cleanup();
      reject(new Error(`closed after ${frames.length}/${count}`));
    };
    const cleanup = () => {
      ws.off("message", onMessage);
      ws.off("close", onClose);
    };
    ws.on("message", onMessage);
    ws.on("close", onClose);
  });
}

const sse = (type: string, fields: object = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;

describe("OpenCode Responses WebSocket mock contract", () => {
  let upstream: HttpServer;
  let server: Server;
  let wsServer: ResponsesWebSocketServer;
  let port: number;
  let pool: OpenCodePool;
  let credentials: OpenCodeCredential[];
  let seen: Array<{ url: string; headers: Record<string, string | string[] | undefined>; raw: string }>;
  let behavior: "ok" | "401" | "hold";
  let upstreamClosed: Promise<boolean>;
  let notifyClosed: (value: boolean) => void;

  let ledger: OpenCodeUsageLedger;
  beforeEach(async () => {
    vi.clearAllMocks();
    ledger = new OpenCodeUsageLedger(createMemoryOpenCodeUsagePersistence());
    setOpenCodeUsageLedger(ledger);
    seen = [];
    behavior = "ok";
    credentials = [{ id: "cred-1", name: "Test", apiKey: "fake-key-1", enabled: true, models: ["grok-4.7"] }];
    let disconnected!: (value: boolean) => void;
    upstreamClosed = new Promise((resolve) => { disconnected = resolve; });
    notifyClosed = disconnected;
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        seen.push({ url: request.url ?? "", headers: request.headers, raw: Buffer.concat(chunks).toString() });
        response.once("close", () => notifyClosed(!response.writableEnded));
        if (behavior === "401") {
          response.writeHead(401, { "Content-Type": "application/json" })
            .end(JSON.stringify({ error: { type: "AuthError", message: "bad key" } }));
          return;
        }
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.write(sse("response.created", { response: { id: "resp_1" } }));
        response.write(sse("response.output_text.delta", { delta: "Hello" }));
        if (behavior === "hold") return;
        response.end(sse("response.completed", {
          response: { id: "resp_1", status: "completed", usage: { input_tokens: 4, output_tokens: 2 } },
        }));
      });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as AddressInfo).port;
    pool = new OpenCodePool({ readCredentials: () => credentials });
    const router = new UpstreamRouter(new Map(), {}, "codex");
    router.enableOpenCodeNamespace();
    const opencode = OpenCodeConfigSchema.parse({
      enabled: true,
      upstreams: {
        go: { base_url: `http://127.0.0.1:${upstreamPort}/go` },
        zen: { base_url: `http://127.0.0.1:${upstreamPort}/zen` },
      },
    });
    const accountPool = {
      validateProxyApiKey: (value: string) => value === "fake-master",
      isAuthenticated: () => false,
      getPoolSummary: () => ({ active: 0, total: 0 }),
    } as unknown as AccountPool;
    const app = createResponsesRoutes(accountPool, undefined, undefined, router, undefined, undefined, {
      config: { enabled: true, base_url: `http://127.0.0.1:${upstreamPort}/legacy/v1`, timeout_seconds: 20 },
      pool,
      opencode,
    });
    const handle = serve({ fetch: app.fetch, hostname: "127.0.0.1", port: 0 });
    server = handle as unknown as Server;
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    port = (server.address() as AddressInfo).port;
    wsServer = new ResponsesWebSocketServer({
      server,
      app,
      accountPool,
      clientKeyPool: undefined as unknown as ClientKeyPool,
      resolveModelProvider: (model) => {
        const match = router.resolveMatch(model);
        return match.kind === "provider"
          ? { providerId: match.providerId, ...(match.descriptor ? { descriptor: match.descriptor } : {}) }
          : undefined;
      },
    });
  });

  afterEach(async () => {
    resetOpenCodeUsageLedger();
    await wsServer?.close();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
    if (upstream) await new Promise<void>((resolve) => { upstream.close(() => resolve()); upstream.closeAllConnections(); });
  });

  it("streams OpenCode Responses SSE events back as WebSocket frames", async () => {
    const ws = await connect(port, "Bearer fake-master");
    const frames = nextFrames(ws, 3);
    ws.send(JSON.stringify({ type: "response.create", model: "opencode:grok-4.7", input: "Hello", stream: true }));
    const received = await frames as Array<{ type?: string; delta?: string }>;
    expect(received.map((frame) => frame.type)).toEqual([
      "response.created",
      "response.output_text.delta",
      "response.completed",
    ]);
    expect(received[1].delta).toBe("Hello");
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("/go/openai/v1/responses");
    expect(seen[0].headers.authorization).toBe("Bearer fake-key-1");
    const summary = ledger.summary();
    expect(summary.clientRequests).toMatchObject({ total: 1, succeeded: 1 });
    expect(summary.bySurface.responses).toMatchObject({ clientRequests: 1, succeeded: 1 });
    ws.close();
  });

  it("rejects unauthenticated or invalid-key upgrades", async () => {
    await expect(connect(port)).rejects.toMatchObject({ status: 401 });
    await expect(connect(port, "Bearer wrong")).rejects.toMatchObject({ status: 401 });
  });

  it("maps an OpenCode upstream 401 to an error frame with HTTP-equivalent semantics", async () => {
    behavior = "401";
    const ws = await connect(port, "Bearer fake-master");
    const frames = nextFrames(ws, 1);
    ws.send(JSON.stringify({ type: "response.create", model: "opencode:grok-4.7", input: "Hello", stream: true }));
    const [frame] = await frames as Array<{ type: string; error: { code: string; type: string } }>;
    expect(frame).toMatchObject({
      type: "error",
      error: { code: "ocgo_invalid_key", type: "invalid_request_error" },
    });
    expect(seen).toHaveLength(1);
    ws.close();
  });

  it("returns an explicit error frame for unsupported continuation instead of dropping frames", async () => {
    const ws = await connect(port, "Bearer fake-master");
    const frames = nextFrames(ws, 1);
    ws.send(JSON.stringify({
      type: "response.create",
      model: "opencode:grok-4.7",
      input: "Hello",
      previous_response_id: "resp_prev",
      stream: true,
    }));
    const [frame] = await frames as Array<{ type: string; error: { code: string } }>;
    expect(frame).toMatchObject({ type: "error", error: { code: "ocgo_unsupported_request" } });
    expect(seen).toEqual([]);
    ws.close();
  });

  it("cancels the upstream stream and releases the lease when the client disconnects", async () => {
    behavior = "hold";
    const ws = await connect(port, "Bearer fake-master");
    const frames = nextFrames(ws, 2);
    ws.send(JSON.stringify({ type: "response.create", model: "opencode:grok-4.7", input: "Hello", stream: true }));
    await frames;
    ws.close();
    await expect(Promise.race([
      upstreamClosed,
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2000)),
    ])).resolves.toBe(true);
    await vi.waitFor(() => {
      expect(pool.snapshot().credentials[0].busy).toBe(false);
      expect(pool.snapshot().clientRequests.inFlight).toBe(0);
    });
  });
});
