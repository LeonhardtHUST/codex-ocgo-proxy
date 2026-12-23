/**
 * OpenCode parity surfaces: Gemini generate/stream, images, embeddings.
 * All upstream behavior is supplied by a loopback HTTP mock; no real provider is called.
 */

import { once } from "node:events";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountPool } from "@src/auth/account-pool.js";
import type { ClientKeyPool } from "@src/auth/client-key-pool.js";
import type { OpenCodeCredential } from "@src/auth/opencode-key-store.js";
import { OpenCodePool } from "@src/auth/opencode-pool.js";
import { ApiKeyPool } from "@src/auth/api-key-pool.js";
import { UpstreamRouter } from "@src/proxy/upstream-router.js";
import { OpenCodeConfigSchema } from "@src/opencode/config.js";
import { createGeminiRoutes } from "@src/routes/gemini.js";
import { createImagesRoutes } from "@src/routes/images.js";
import { createEmbeddingsRoutes } from "@src/routes/embeddings.js";
import { createMessagesRoutes } from "@src/routes/messages.js";
import type { OpenCodeBridge } from "@src/routes/opencode-bridge.js";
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
  getDataDir: vi.fn(() => "/tmp/test-opencode-capabilities-data"),
  getConfigDir: vi.fn(() => "config"),
}));

const master = "fake-master";
const clientKey = "fake-client-key";

interface Seen {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  raw: string;
}

describe("OpenCode parity surfaces (mock contract)", () => {
  let server: Server;
  let baseUrl: string;
  let seen: Seen[];
  let credentials: OpenCodeCredential[];
  let handler: (request: Seen) => { status: number; headers?: Record<string, string>; body: string; contentType?: string };
  let pool: OpenCodePool;
  let bridge: OpenCodeBridge;
  let app: ReturnType<typeof createGeminiRoutes>;
  let recordUsage: ReturnType<typeof vi.fn>;
  let releaseSlot: ReturnType<typeof vi.fn>;
  let ledger: OpenCodeUsageLedger;

  beforeEach(async () => {
    vi.clearAllMocks();
    ledger = new OpenCodeUsageLedger(createMemoryOpenCodeUsagePersistence());
    setOpenCodeUsageLedger(ledger);
    seen = [];
    credentials = [{ id: "cred-1", name: "Test", apiKey: "fake-key-1", enabled: true, models: ["gemini-3.5-flash", "gpt-image-2.5-sunburst", "text-embedding-3-small"] }];
    handler = () => ({ status: 200, body: "{}", contentType: "application/json" });
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const observed: Seen = {
          url: request.url ?? "",
          headers: request.headers,
          raw: Buffer.concat(chunks).toString(),
        };
        seen.push(observed);
        const reply = handler(observed);
        response.writeHead(reply.status, {
          "Content-Type": reply.contentType ?? "application/json",
          ...(reply.headers ?? {}),
        });
        response.end(reply.body);
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const store = { readCredentials: () => credentials };
    pool = new OpenCodePool(store);
    const opencode = OpenCodeConfigSchema.parse({
      enabled: true,
      upstreams: {
        go: { base_url: `${baseUrl}/go` },
        zen: { base_url: `${baseUrl}/zen` },
      },
    });
    const legacy = { enabled: true, base_url: `${baseUrl}/legacy/v1`, timeout_seconds: 30 } as unknown as OpenCodeBridge["legacy"];
    bridge = { legacy, opencode, pool };
    const router = new UpstreamRouter(new Map(), {}, "codex");
    router.enableOpenCodeNamespace();
    const accountPool = { validateProxyApiKey: (value: string) => value === master } as AccountPool;
    recordUsage = vi.fn();
    releaseSlot = vi.fn();
    const clientPool = {
      getByKey: (value: string) => value === clientKey
        ? { id: "ck-1", allowed_models: ["opencode:gemini-3.5-flash", "opencode:gpt-image-2.5-sunburst", "opencode:text-embedding-3-small"] }
        : undefined,
      validateAccess: () => ({ allowed: true }),
      acquireSlot: () => true,
      releaseSlot,
      recordUsage,
    } as unknown as ClientKeyPool;
    app = createGeminiRoutes(accountPool, undefined, undefined, router, clientPool, undefined, bridge);
    app.route("/", createImagesRoutes(accountPool, undefined, undefined, clientPool, router, bridge));
    app.route("/", createEmbeddingsRoutes(accountPool, new ApiKeyPool({ load: () => [], save: () => {} }), clientPool, undefined, router, bridge));
    app.route("/", createMessagesRoutes(accountPool, undefined, undefined, router, clientPool, undefined, bridge));
  });

  afterEach(async () => {
    resetOpenCodeUsageLedger();
    await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
  });

  const headers = (token = master) => ({
    "Content-Type": "application/json",
    Authorization: `Bearer ${token}`,
  });

  const geminiOk = () => JSON.stringify({
    candidates: [{ content: { role: "model", parts: [{ text: "hi" }] }, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1 },
  });

  it("routes Gemini generateContent on a google-wire model to the catalog Google endpoint", async () => {
    handler = () => ({
      status: 200,
      contentType: "text/event-stream",
      body: `data: ${geminiOk()}\n\n`,
    });
    const response = await app.request("/v1beta/models/opencode:gemini-3.5-flash:generateContent", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Hello" }] }] }),
    });
    expect(response.status).toBe(200);
    const body = await response.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
    expect(body.candidates?.[0]?.content?.parts?.[0]?.text).toBe("hi");
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toContain("/zen/google/v1beta/models/gemini-3.5-flash:streamGenerateContent?alt=sse");
    expect(seen[0].url).toContain("key=fake-key-1");
  });

  it("streams Gemini SSE and records metrics for streamGenerateContent", async () => {
    handler = () => ({
      status: 200,
      contentType: "text/event-stream",
      body: `data: ${geminiOk()}\n\n`,
    });
    const response = await app.request("/v1beta/models/opencode:gemini-3.5-flash:streamGenerateContent?alt=sse", {
      method: "POST",
      headers: headers(clientKey),
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Hello" }] }] }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const text = await response.text();
    expect(text).toContain("hi");
    expect(releaseSlot).toHaveBeenCalled();
    expect(seen).toHaveLength(1);
  });

  it("switches OpenCode credential once on a pre-response 401 in Gemini", async () => {
    credentials = [
      { id: "cred-1", name: "One", apiKey: "fake-key-1", enabled: true, models: ["gemini-3.5-flash"] },
      { id: "cred-2", name: "Two", apiKey: "fake-key-2", enabled: true, models: ["gemini-3.5-flash"] },
    ];
    handler = (request) => request.url.includes("fake-key-1")
      ? { status: 401, body: JSON.stringify({ error: { type: "AuthError", message: "bad key" } }) }
      : { status: 200, contentType: "text/event-stream", body: `data: ${geminiOk()}\n\n` };
    const response = await app.request("/v1beta/models/opencode:gemini-3.5-flash:generateContent", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Hello" }] }] }),
    });
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(2);
    expect(seen[0].url).toContain("key=fake-key-1");
    expect(seen[1].url).toContain("key=fake-key-2");
  });

  it("enforces client-key model ACL before reading credentials or contacting upstream", async () => {
    const response = await app.request("/v1beta/models/opencode:gemini-3.4-other:generateContent", {
      method: "POST",
      headers: headers(clientKey),
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Hello" }] }] }),
    });
    expect(response.status).toBe(403);
    expect(seen).toEqual([]);
  });

  it("serves OpenCode images generations with catalog-selected wire and credentials", async () => {
    credentials = [{ id: "cred-1", name: "Test", apiKey: "fake-key-1", enabled: true, models: ["gpt-image-2.5-sunburst"] }];
    handler = () => ({ status: 200, body: JSON.stringify({ created: 1, data: [{ url: "https://example.invalid/image.png" }] }) });
    const response = await app.request("/v1/images/generations", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ model: "opencode:gpt-image-2.5-sunburst", prompt: "a cat", size: "1024x1024" }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ created: 1, data: [{ url: "https://example.invalid/image.png" }] });
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("/zen/openai/v1/images/generations");
    expect(seen[0].headers.authorization).toBe("Bearer fake-key-1");
    expect(JSON.parse(seen[0].raw)).toMatchObject({
      model: "gpt-image-2.5-sunburst",
      prompt: "a cat",
      size: "1024x1024",
    });
  });

  it("serves OpenCode images edits on the matching upstream path", async () => {
    credentials = [{ id: "cred-1", name: "Test", apiKey: "fake-key-1", enabled: true, models: ["gpt-image-2.5-sunburst"] }];
    handler = () => ({ status: 200, body: JSON.stringify({ created: 1, data: [{ b64_json: "AA==" }] }) });
    const response = await app.request("/v1/images/edits", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ model: "opencode:gpt-image-2.5-sunburst", prompt: "make it blue" }),
    });
    expect(response.status).toBe(200);
    expect(seen[0].url).toBe("/zen/openai/v1/images/edits");
    expect(JSON.parse(seen[0].raw)).toMatchObject({ model: "gpt-image-2.5-sunburst", prompt: "make it blue" });
  });

  it("returns no_credential without upstream for OpenCode images when pool is empty", async () => {
    credentials = [];
    const response = await app.request("/v1/images/generations", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ model: "opencode:gpt-image-2.5-sunburst", prompt: "a cat" }),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "ocgo_no_credential" } });
    expect(seen).toEqual([]);
  });

  it("serves OpenCode embeddings with passthrough fields through the OpenCode pool", async () => {
    credentials = [{ id: "cred-1", name: "Test", apiKey: "fake-key-1", enabled: true, models: ["text-embedding-3-small"] }];
    handler = () => ({
      status: 200,
      body: JSON.stringify({
        object: "list",
        data: [{ object: "embedding", index: 0, embedding: "AAAA" }],
        model: "text-embedding-3-small",
        usage: { prompt_tokens: 3, total_tokens: 3 },
      }),
    });
    const response = await app.request("/v1/embeddings", {
      method: "POST",
      headers: headers(clientKey),
      body: JSON.stringify({
        model: "opencode:text-embedding-3-small",
        input: "hello",
        encoding_format: "base64",
        dimensions: 256,
      }),
    });
    expect(response.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toBe("/zen/openai/v1/embeddings");
    expect(seen[0].headers.authorization).toBe("Bearer fake-key-1");
    expect(JSON.parse(seen[0].raw)).toMatchObject({
      model: "text-embedding-3-small",
      input: "hello",
      encoding_format: "base64",
      dimensions: 256,
    });
    expect(recordUsage).toHaveBeenCalledWith("ck-1", "opencode:text-embedding-3-small", { input_tokens: 3, output_tokens: 0, cached_tokens: 0 }, undefined);
    const summary = ledger.summary();
    expect(summary.clientRequests).toMatchObject({ total: 1, succeeded: 1 });
    expect(summary.upstreamAttempts).toMatchObject({ total: 1, succeeded: 1 });
    expect(summary.bySurface.embeddings).toMatchObject({ clientRequests: 1, succeeded: 1 });
    expect(JSON.stringify(ledger.list())).not.toContain("fake-key-1");
  });

  it("switches OpenCode embedding key once on pre-response 401", async () => {
    credentials = [
      { id: "cred-1", name: "One", apiKey: "fake-key-1", enabled: true, models: ["text-embedding-3-small"] },
      { id: "cred-2", name: "Two", apiKey: "fake-key-2", enabled: true, models: ["text-embedding-3-small"] },
    ];
    handler = (request) => request.headers.authorization === "Bearer fake-key-1"
      ? { status: 401, body: JSON.stringify({ error: { type: "AuthError", message: "bad key" } }) }
      : { status: 200, body: JSON.stringify({ object: "list", data: [], usage: { prompt_tokens: 1 } }) };
    const response = await app.request("/v1/embeddings", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ model: "ocgo:text-embedding-3-small", input: "hello" }),
    });
    expect(response.status).toBe(200);
    expect(seen.map((item) => item.headers.authorization)).toEqual(["Bearer fake-key-1", "Bearer fake-key-2"]);
    const summary = ledger.summary();
    expect(summary.clientRequests).toMatchObject({ total: 1, succeeded: 1 });
    expect(summary.upstreamAttempts).toMatchObject({ total: 2, succeeded: 1, failed: 1 });
    const record = ledger.list()[0];
    expect(record.upstreamAttempts.every((attempt) => attempt.credentialId?.startsWith("cred-"))).toBe(true);
    expect(JSON.stringify(record)).not.toContain("cred-1");
    expect(JSON.stringify(record)).not.toContain("fake-key");
  });

  it("preserves Retry-After on a final 429 without replaying after commit", async () => {
    credentials = [{ id: "cred-1", name: "One", apiKey: "fake-key-1", enabled: true, models: ["text-embedding-3-small"] }];
    handler = () => ({
      status: 429,
      headers: { "Retry-After": "7" },
      body: JSON.stringify({ error: { type: "RateLimitError", message: "slow down" } }),
    });
    const response = await app.request("/v1/embeddings", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ model: "opencode:text-embedding-3-small", input: "hello" }),
    });
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("7");
    expect(await response.json()).toMatchObject({ error: { code: "ocgo_rate_limited" } });
    expect(seen).toHaveLength(1);
  });

  it("rejects embeddings when no OpenCode credential exists and never falls back to Custom", async () => {
    credentials = [];
    const apiKeyPool = new ApiKeyPool({ load: () => [], save: () => {} });
    apiKeyPool.add({ provider: "openai", model: "text-embedding-3-small", apiKey: "custom-key", capabilities: ["embeddings"] });
    const router = new UpstreamRouter(new Map(), {}, "codex");
    router.enableOpenCodeNamespace();
    const accountPool = { validateProxyApiKey: (value: string) => value === master } as AccountPool;
    const isolated = createEmbeddingsRoutes(accountPool, apiKeyPool, undefined, undefined, router, bridge);
    const response = await isolated.request("/v1/embeddings", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ model: "opencode:text-embedding-3-small", input: "hello" }),
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: { code: "ocgo_no_credential" } });
    expect(seen).toEqual([]);
  });

  it("answers OpenCode count_tokens endpoints with zero upstream requests", async () => {
    const messages = await app.request("/v1/messages/count_tokens", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ model: "opencode:glm-5.3", messages: [{ role: "user", content: "Hello" }] }),
    });
    expect(messages.status).toBe(200);
    expect(await messages.json()).toMatchObject({ input_tokens: expect.any(Number) });

    const gemini = await app.request("/v1beta/models/opencode:gemini-3.5-flash:countTokens", {
      method: "POST",
      headers: headers(),
      body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "Hello" }] }] }),
    });
    expect(gemini.status).toBe(200);
    expect(await gemini.json()).toMatchObject({ totalTokens: expect.any(Number) });
    expect(seen).toEqual([]);
  });
});
