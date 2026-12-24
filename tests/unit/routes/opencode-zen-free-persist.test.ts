import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  local: {} as Record<string, unknown>,
  reloads: 0,
}));

vi.mock("@src/utils/yaml-mutate.js", () => ({
  mutateYaml: (_path: string, mutate: (data: Record<string, unknown>) => void) => {
    mutate(hoisted.local);
  },
}));

vi.mock("@src/config.js", () => ({
  getLocalConfigPath: () => "/tmp/local.yaml",
  reloadAllConfigs: () => { hoisted.reloads += 1; },
  getConfig: () => ({}),
}));

import { persistZenFreeSettings } from "@src/routes/admin/opencode-zen-free.js";

beforeEach(() => {
  hoisted.local = {
    opencode: {
      custom_setting: "keep",
      upstreams: {
        go: { enabled: true },
        zen_free: { enabled: false, pool_all_keys: false, extra: "keep" },
      },
    },
  };
  hoisted.reloads = 0;
});

describe("persistZenFreeSettings", () => {
  it("writes only the zen_free switches to local.yaml and reloads config", async () => {
    await persistZenFreeSettings({ enabled: true, pool_all_keys: true });
    expect(hoisted.local).toEqual({
      opencode: {
        custom_setting: "keep",
        upstreams: {
          go: { enabled: true },
          zen_free: { enabled: true, pool_all_keys: true, extra: "keep" },
        },
      },
    });
    expect(hoisted.reloads).toBe(1);
  });

  it("creates missing nested sections without dropping existing overrides", async () => {
    hoisted.local = { server: { port: 8080 } };
    await persistZenFreeSettings({ pool_all_keys: true });
    expect(hoisted.local).toEqual({
      server: { port: 8080 },
      opencode: { upstreams: { zen_free: { pool_all_keys: true } } },
    });
    expect(hoisted.reloads).toBe(1);
  });
});
