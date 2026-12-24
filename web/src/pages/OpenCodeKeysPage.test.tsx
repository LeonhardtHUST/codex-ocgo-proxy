/** @vitest-environment jsdom */
import { render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OpenCodeKeysPage } from "./OpenCodeKeysPage";

const token = { total: null, unknown: 0 };
const entry = {
  id: "fake-id-1", name: "Test Go Key", models: ["mock-model"], enabled: true, quotaGroup: "verified",
  invalid: false, deniedModels: [], busy: false, cooldownUntil: null,
  upstreamAttempts: { started: 0, succeeded: 0, failed: 0, cancelled: 0, inputTokens: token, outputTokens: token, cachedTokens: token },
};
let root: HTMLElement;
beforeEach(() => { root = document.createElement("div"); document.body.append(root); });
afterEach(() => { render(null, root); root.remove(); vi.unstubAllGlobals(); });

async function waitForText(text: string) {
  await vi.waitFor(() => expect(root.textContent).toContain(text));
}

function button(text: string) {
  return [...root.querySelectorAll("button")].find((item) => item.textContent === text);
}

function click(text: string) {
  const item = button(text);
  expect(item?.disabled).toBe(false);
  item!.click();
}

function submit(form: HTMLFormElement) {
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

it("loads and mutates only the OpenCode admin endpoint, never prefilling the Key", async () => {
  let entries = [entry];
  const fetchMock = vi.fn(async (_path: string, init: RequestInit) => {
    if (init.method === "DELETE") entries = [];
    return Response.json({ enabled: true, credentials: entries, clientRequests: { started: 0, succeeded: 0, failed: 0, cancelled: 0 } });
  });
  vi.stubGlobal("fetch", fetchMock);
  await act(async () => { render(<OpenCodeKeysPage masterApiKey="fake-app-master" />, root); });
  await waitForText("Official quota: unknown");
  expect(root.textContent).toContain("opencode:mock-model");
  await act(async () => { click("Edit / replace"); });
  const form = root.querySelector("form")!;
  const password = form.querySelector<HTMLInputElement>('input[type="password"]')!;
  expect(password.value).toBe("");
  password.value = "fake-replacement-key";
  await act(async () => { submit(form); });
  expect(password.value).toBe("");
  const patch = fetchMock.mock.calls.find(([, init]) => init.method === "PATCH")!;
  expect(patch[0]).toBe("/admin/opencode/keys/fake-id-1");
  expect(JSON.parse(String(patch[1].body))).toEqual({ name: entry.name, models: entry.models, apiKey: "fake-replacement-key" });
  expect(new Headers(patch[1].headers).get("Authorization")).toBe("Bearer fake-app-master");
  expect(root.textContent).not.toContain("fake-replacement-key");
  await vi.waitFor(() => expect(root.querySelector("form")).toBeNull());
  await vi.waitFor(() => expect(button("Verify")?.disabled).toBe(false));
  await act(async () => { click("Verify"); });
  expect(fetchMock.mock.calls.some(([url]) => url.endsWith("/verify"))).toBe(false);
  await act(async () => { click("Confirm"); });
  expect(fetchMock.mock.calls.find(([url]) => url.endsWith("/verify"))?.[1].body).toBe('{"model":"mock-model"}');
  await waitForText("Verification completed.");
  await vi.waitFor(() => expect(button("Remove")?.disabled).toBe(false));
  await act(async () => { click("Remove"); });
  await act(async () => { click("Confirm"); });
  await waitForText("No OpenCode credentials added.");
});

it("adds a Key and toggles the stored enabled state without resending the secret", async () => {
  let entries: (typeof entry)[] = [];
  const fetchMock = vi.fn(async (_path: string, init: RequestInit) => {
    if (init.method === "POST") entries = [entry];
    if (init.method === "PATCH") entries = [{ ...entry, enabled: false }];
    return Response.json({ enabled: true, credentials: entries });
  });
  vi.stubGlobal("fetch", fetchMock);
  await act(async () => { render(<OpenCodeKeysPage />, root); });
  await waitForText("No OpenCode credentials added.");
  await act(async () => { click("Add Go Key"); });
  const form = root.querySelector("form")!;
  form.querySelector<HTMLInputElement>('input[name="name"]')!.value = entry.name;
  form.querySelector<HTMLInputElement>('input[name="models"]')!.value = "mock-model, mock-model";
  form.querySelector<HTMLInputElement>('input[name="apiKey"]')!.value = "fake-new-key";
  await act(async () => { submit(form); });
  expect(fetchMock.mock.calls.find(([, init]) => init.method === "POST")?.[1].body)
    .toBe(JSON.stringify({ name: entry.name, models: entry.models, apiKey: "fake-new-key", quotaGroup: null }));
  await vi.waitFor(() => expect(button("Disable")?.disabled).toBe(false));
  await act(async () => { click("Disable"); });
  expect(fetchMock.mock.calls.find(([, init]) => init.method === "PATCH")?.[1].body).toBe('{"enabled":false}');
  await vi.waitFor(() => expect(button("Enable")?.disabled).toBe(false));
});

it("ignores a stale enabled:false from the backend", async () => {
  // The enable switch is retired; a backend that still reports false must not resurrect
  // the old "not enabled" banner or block outbound verification.
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ enabled: false, credentials: [entry] })));
  await act(async () => { render(<OpenCodeKeysPage />, root); });
  await waitForText("Edit / replace");
  expect(document.body.textContent ?? "").not.toContain("is disabled");
  expect(button("Verify")?.disabled).toBe(false);
  expect(button("Edit / replace")?.disabled).toBe(false);
});

it("shows the zen-free pool state and resets only through the admin endpoint", async () => {
  let scope: unknown = null;
  const zen = {
    enabled: true,
    pool_all_keys: true,
    snapshot: {
      poolAllKeys: true,
      channel: { open: true, retryAfterSeconds: 3600, consecutiveHits: 2 },
      keys: [{ id: "fake-id-1", score: 0.5, attempts: 2, successes: 1, inFlight: false, cooldownSeconds: 0, blockedModels: ["big-pickle"] }],
    },
  };
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    if (url === "/admin/opencode/zen-free/reset") {
      scope = JSON.parse(String(init.body)).scope;
      return Response.json({ ok: true, scope });
    }
    if (url === "/admin/opencode/zen-free") return Response.json(zen);
    return Response.json({ enabled: true, credentials: [entry], clientRequests: { started: 0, succeeded: 0, failed: 0, cancelled: 0 } });
  });
  vi.stubGlobal("fetch", fetchMock);
  await act(async () => { render(<OpenCodeKeysPage masterApiKey="fake-app-master" />, root); });
  await waitForText("Zen free pool");
  await waitForText("Channel breaker: Open");
  expect(root.textContent).toContain("Pool all keys: On");
  expect(root.textContent).toContain("big-pickle");
  await act(async () => { click("Reset breaker"); });
  expect(scope).toBe("breaker");
  expect(fetchMock.mock.calls.find(([url]) => url === "/admin/opencode/zen-free/reset")?.[1].body).toBe('{"scope":"breaker"}');
  await vi.waitFor(() => expect(button("Reset all")?.disabled).toBe(false));
  await act(async () => { click("Reset all"); });
  expect(scope).toBe("all");
});

it("shows persisted local usage and the capability matrix from admin endpoints", async () => {
  const usage = {
    clientRequests: { total: 3, succeeded: 2, failed: 1, cancelled: 0, successRate: 2 / 3 },
    upstreamAttempts: { total: 4, succeeded: 2, failed: 2, cancelled: 0 },
    tokens: {
      inputTokens: { total: 120, reported: 2, unknown: 1 },
      outputTokens: { total: 30, reported: 2, unknown: 1 },
      cachedTokens: { total: 20, reported: 1, unknown: 2 },
      reasoningTokens: { total: null, reported: 0, unknown: 3 },
    },
    officialQuota: null,
    byProvider: { "opencode-zen": { clientRequests: 3, succeeded: 2, failed: 1, cancelled: 0, upstreamAttempts: 4 } },
    byModel: { "mock-model": { clientRequests: 3, succeeded: 2, tokens: { inputTokens: { total: 120, reported: 2, unknown: 1 }, outputTokens: { total: 30, reported: 2, unknown: 1 } } } },
    bySurface: { responses: { clientRequests: 3, succeeded: 2, failed: 1, cancelled: 0 } },
  };
  const status = {
    capability_matrix: [
      { surface: "responses", opencode: true, evidence: "tests/unit/routes/opencode-responses.test.ts" },
      { surface: "responses.compact", opencode: false, evidence: null },
    ],
  };
  const fetchMock = vi.fn(async (url: string) => {
    if (url === "/admin/opencode/usage") return Response.json(usage);
    if (url === "/admin/opencode/status") return Response.json(status);
    if (url === "/admin/opencode/zen-free") return Response.json({ enabled: false, pool_all_keys: false, snapshot: null });
    return Response.json({ enabled: true, credentials: [entry], clientRequests: { started: 3, succeeded: 2, failed: 1, cancelled: 0 } });
  });
  vi.stubGlobal("fetch", fetchMock);
  await act(async () => { render(<OpenCodeKeysPage masterApiKey="fake-app-master" />, root); });
  await waitForText("Local usage (persisted)");
  await waitForText("Capability matrix");
  await vi.waitFor(() => {
    expect(root.textContent).toContain("Succeeded: 2");
    expect(root.textContent).toContain("mock-model (3)");
    expect(root.textContent).toContain("opencode-zen (3)");
    expect(root.textContent).toContain("responses: supported");
    expect(root.textContent).toContain("responses.compact: unsupported");
  });
});

it("asks for confirmation before removing a credential or verifying", async () => {
  let entries = [entry];
  const fetchMock = vi.fn(async (_path: string, init: RequestInit) => {
    if (init.method === "DELETE") entries = [];
    if (init.method === "PATCH") entries = [{ ...entry, enabled: false }];
    return Response.json({ enabled: true, credentials: entries });
  });
  vi.stubGlobal("fetch", fetchMock);
  await act(async () => { render(<OpenCodeKeysPage masterApiKey="fake-app-master" />, root); });
  await waitForText("Edit / replace");

  await act(async () => { click("Remove"); });
  expect(fetchMock.mock.calls.some(([, init]) => init.method === "DELETE")).toBe(false);
  expect(root.textContent).toContain("This removes the key locally");
  await act(async () => { click("Confirm"); });
  await vi.waitFor(() => expect(fetchMock.mock.calls.some(([, init]) => init.method === "DELETE")).toBe(true));
  await waitForText("Key removed locally.");
});

it("saves Zen free pool switches in place and reflects the new state without config-file instructions", async () => {
  let zenState = { enabled: false, pool_all_keys: false, snapshot: null as null | object };
  const posted: object[] = [];
  const fetchMock = vi.fn(async (url: string, init: RequestInit) => {
    if (url === "/admin/opencode/zen-free" && init.method === "POST") {
      const patch = JSON.parse(String(init.body)) as { enabled?: boolean; pool_all_keys?: boolean };
      posted.push(patch);
      zenState = {
        ...zenState,
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.pool_all_keys !== undefined ? { pool_all_keys: patch.pool_all_keys } : {}),
        ...(patch.enabled || patch.pool_all_keys ? { snapshot: null } : {}),
      };
      return Response.json({ ok: true, ...zenState });
    }
    if (url === "/admin/opencode/zen-free") return Response.json(zenState);
    if (url === "/admin/opencode/usage") return Response.json({ clientRequests: { total: 0, succeeded: 0, failed: 0, cancelled: 0, successRate: null }, upstreamAttempts: { total: 0, succeeded: 0, failed: 0, cancelled: 0 }, tokens: { inputTokens: { total: null, reported: 0, unknown: 0 }, outputTokens: { total: null, reported: 0, unknown: 0 }, cachedTokens: { total: null, reported: 0, unknown: 0 }, reasoningTokens: { total: null, reported: 0, unknown: 0 } }, officialQuota: null, byProvider: {}, byModel: {}, bySurface: {} });
    if (url === "/admin/opencode/status") return Response.json({ capability_matrix: [] });
    return Response.json({ enabled: true, credentials: [], clientRequests: { started: 0, succeeded: 0, failed: 0, cancelled: 0 } });
  });
  vi.stubGlobal("fetch", fetchMock);
  await act(async () => { render(<OpenCodeKeysPage masterApiKey="fake-app-master" />, root); });
  await vi.waitFor(() => {
    const button = root.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Enable Zen free tier"]');
    expect(button).toBeTruthy();
    expect(button?.disabled).toBe(false);
  });
  await act(async () => {
    root.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Enable Zen free tier"]')!.click();
  });
  await vi.waitFor(() => expect(posted).toContainEqual({ enabled: true }));
  await waitForText("Zen free settings saved and applied.");
  await act(async () => {
    root.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Pool all keys"]')!.click();
  });
  await vi.waitFor(() => expect(posted).toContainEqual({ pool_all_keys: true }));
  await waitForText("Zen free settings saved and applied.");
  expect(root.textContent).not.toContain("upstreams.zen_free");
  expect(root.textContent).not.toContain("in config");
});
