import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountPool } from "@src/auth/account-pool.js";
import type { OpenCodeCredential } from "@src/auth/opencode-key-store.js";
import { OpenCodePool } from "@src/auth/opencode-pool.js";
import { UpstreamRouter } from "@src/proxy/upstream-router.js";
import { createChatRoutes } from "@src/routes/chat.js";
import { createMessagesRoutes } from "@src/routes/messages.js";
import type { OpenCodeBridge } from "@src/routes/opencode-bridge.js";
import { logStore } from "@src/logs/store.js";
import {
  OpenCodeUsageLedger,
  createMemoryOpenCodeUsagePersistence,
  resetOpenCodeUsageLedger,
  setOpenCodeUsageLedger,
} from "@src/opencode/usage-store.js";

vi.mock("@src/config.js", () => ({
  getConfig: () => ({
    server: { proxy_api_key: "fake-master" },
    model: {
      default: "gpt-5.5",
      inject_desktop_context: false,
      suppress_desktop_directives: true,
      system_prompt_strategy: "instructions",
      default_reasoning_effort: null,
      default_service_tier: null,
      default_tools: [],
    },
  }),
}));

const model = "ocgo:kimi-k2.5";
const master = "fake-master";
const firstKey = "fake-ocgo-first-key";
const secondKey = "fake-ocgo-second-key";
const sse = (type: string, fields: object = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;

describe("OpenCode chat and messages bridge", () => {
  let server: Server;
  let credentials: OpenCodeCredential[];
  let failures: Record<string, { status: number; code: string }>;
  let received: string[];
  let pool: OpenCodePool;
  let app: ReturnType<typeof createChatRoutes>;

  beforeEach(async () => {
    setOpenCodeUsageLedger(new OpenCodeUsageLedger(createMemoryOpenCodeUsagePersistence()));
    credentials = [{ id: "first", name: "First", apiKey: firstKey, enabled: true, models: ["kimi-k2.5"] }];
    failures = {};
    received = [];
    server = createServer((request, response) => {
      request.resume();
      request.on("end", () => {
        const authorization = request.headers.authorization ?? "";
        received.push(authorization);
        const failure = failures[authorization];
        if (failure) {
          response.writeHead(failure.status, { "Content-Type": "application/json", "Retry-After": "17" });
          response.end(JSON.stringify({ error: { code: failure.code, message: "rejected" } }));
          return;
        }
        response.writeHead(200, { "Content-Type": "text/event-stream" });
        response.end(
          sse("response.output_text.delta", { delta: "Hello" })
          + sse("response.completed", {
            response: { id: "resp_mock", status: "completed", usage: { input_tokens: 5, output_tokens: 3 } },
          }),
        );
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const router = new UpstreamRouter(new Map(), {}, "codex");
    router.enableOpenCodeNamespace();
    const store = { readCredentials: () => credentials };
    pool = new OpenCodePool(store, () => 0);
    const legacy = {
      enabled: true,
      base_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      timeout_seconds: 10,
    };
    const accountPool = {
      validateProxyApiKey: (value: string) => value === master,
      isAuthenticated: () => true,
    } as unknown as AccountPool;
    const bridge: OpenCodeBridge = { legacy, pool };
    app = createChatRoutes(accountPool, undefined, undefined, router, undefined, undefined, bridge);
    app.route("/", createMessagesRoutes(accountPool, undefined, undefined, router, undefined, undefined, bridge));
  });

  afterEach(async () => {
    resetOpenCodeUsageLedger();
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  });

  const request = (path: string, body: object) => app.request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${master}` },
    body: JSON.stringify(body),
  });

  it("switches keys once on a structured chat rejection and records attempts", async () => {
    credentials.push({ ...credentials[0], id: "second", apiKey: secondKey });
    failures[`Bearer ${firstKey}`] = { status: 401, code: "invalid_api_key" };
    const response = await request("/v1/chat/completions", {
      model,
      stream: true,
      messages: [{ role: "user", content: "Hello" }],
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Hello");
    expect(received).toEqual([`Bearer ${firstKey}`, `Bearer ${secondKey}`]);
    const snapshot = pool.snapshot();
    expect(snapshot).toMatchObject({
      clientRequests: { started: 1, succeeded: 1, failed: 0, cancelled: 0, inFlight: 0 },
      credentials: [
        { invalid: true, busy: false, upstreamAttempts: { started: 1, failed: 1 } },
        { invalid: false, busy: false, upstreamAttempts: { started: 1, succeeded: 1 } },
      ],
    });
    expect(JSON.stringify(snapshot)).not.toContain(firstKey);
  });

  it("switches keys once on a structured messages model denial", async () => {
    credentials.push({ ...credentials[0], id: "second", apiKey: secondKey });
    failures[`Bearer ${firstKey}`] = { status: 403, code: "model_not_allowed" };
    const response = await request("/v1/messages", {
      model,
      stream: true,
      max_tokens: 32,
      messages: [{ role: "user", content: "Hello" }],
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Hello");
    expect(received).toEqual([`Bearer ${firstKey}`, `Bearer ${secondKey}`]);
    expect(pool.snapshot().credentials[0]).toMatchObject({ deniedModels: ["kimi-k2.5"] });
  });

  it("logs sanitized ingress and egress records for the OpenCode bridge", async () => {
    logStore.clear();
    const response = await request("/v1/chat/completions", {
      model,
      stream: true,
      messages: [{ role: "user", content: "Hello" }],
    });
    expect(response.status).toBe(200);
    await response.text();
    const records = logStore.list({ limit: 100 }).records;
    expect(records.find((record) => record.direction === "ingress")).toMatchObject({
      model,
      stream: true,
      status: 200,
    });
    expect(records.find((record) => record.direction === "egress")).toMatchObject({
      provider: "opencode-sidecar",
      model,
      status: 200,
    });
    expect(JSON.stringify(records)).not.toContain(firstKey);
  });

  it("does not switch keys for a content policy rejection", async () => {
    credentials.push({ ...credentials[0], id: "second", apiKey: secondKey });
    failures[`Bearer ${firstKey}`] = { status: 400, code: "content_policy_violation" };
    const response = await request("/v1/chat/completions", {
      model,
      stream: true,
      messages: [{ role: "user", content: "Hello" }],
    });
    expect(response.status).toBe(400);
    expect(received).toEqual([`Bearer ${firstKey}`]);
  });
});
