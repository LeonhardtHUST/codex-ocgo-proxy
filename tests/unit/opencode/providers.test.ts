import { describe, expect, it } from "vitest";
import {
  CODEX_FALLBACK_PROVIDER_ID,
  CODEX_PROVIDER_ID,
  ProviderRegistry,
  createDefaultProviderRegistry,
  createOpenCodeProvider,
  isOpenCodeProviderDescriptor,
  isOpenCodeProviderRoute,
  isUnsupportedProviderSurface,
  providerSupportsSurface,
} from "@src/opencode/providers.js";

describe("provider descriptors", () => {
  it("preloads the five first-class providers in priority order", () => {
    const registry = createDefaultProviderRegistry();
    expect(registry.list().map((provider) => provider.id)).toEqual([
      CODEX_PROVIDER_ID,
      "opencode-go",
      "opencode-zen",
      CODEX_FALLBACK_PROVIDER_ID,
      "opencode-zen-free",
    ]);
  });

  it("treats the codex fallback upstream as a first-class provider", () => {
    const registry = createDefaultProviderRegistry();
    const fallback = registry.get(CODEX_FALLBACK_PROVIDER_ID);
    expect(fallback).toBeDefined();
    expect(fallback?.enabled).toBe(true);
    expect(fallback?.kind).toBe("apikey");
    expect(registry.list().some((provider) => provider.id === CODEX_FALLBACK_PROVIDER_ID)).toBe(true);
  });

  it("keeps the free tier disabled until it is switched on", () => {
    const registry = createDefaultProviderRegistry();
    expect(registry.get("opencode-zen-free")?.enabled).toBe(false);
    expect(registry.routable().map((provider) => provider.id)).not.toContain("opencode-zen-free");
    registry.setEnabled("opencode-zen-free", true);
    expect(registry.routable().map((provider) => provider.id)).toContain("opencode-zen-free");
  });

  it("describes the endpoints each opencode upstream speaks", () => {
    const descriptor = createOpenCodeProvider("go");
    expect(descriptor.kind).toBe("opencode");
    expect(descriptor.endpoints).toMatchObject({
      responses: "/openai/v1/responses",
      chat: "/openai/v1/chat/completions",
      messages: "/anthropic/v1/messages",
      google: "/google/v1beta/models",
    });
    expect(descriptor.capabilities.promptCacheKey).toBe(true);
  });

  it("reorders routing when a priority changes", () => {
    const registry = createDefaultProviderRegistry();
    registry.setEnabled("opencode-zen-free", true);
    registry.setPriority("opencode-zen-free", 1);
    expect(registry.list()[0]?.id).toBe("opencode-zen-free");
    expect(registry.routable()[0]?.id).toBe("opencode-zen-free");
  });

  it("merges endpoint and capability overrides on re-register", () => {
    const registry = new ProviderRegistry([createOpenCodeProvider("zen")]);
    registry.register({ ...createOpenCodeProvider("zen"), priority: 5, capabilities: { ...createOpenCodeProvider("zen").capabilities, images: true } });
    const provider = registry.get("opencode-zen");
    expect(provider?.priority).toBe(5);
    expect(provider?.capabilities.images).toBe(true);
    expect(provider?.endpoints.messages).toBe("/anthropic/v1/messages");
  });

  it("groups providers by kind", () => {
    const registry = createDefaultProviderRegistry();
    expect(registry.byKind("opencode").map((provider) => provider.id)).toEqual([
      "opencode-go",
      "opencode-zen",
    ]);
    expect(registry.byKind("codex-oauth").map((provider) => provider.id)).toEqual([CODEX_PROVIDER_ID]);
  });

  it("throws on unknown provider ids instead of silently ignoring them", () => {
    const registry = createDefaultProviderRegistry();
    expect(() => registry.setPriority("nope", 1)).toThrow(/Unknown provider/);
    expect(() => registry.setEnabled("nope", true)).toThrow(/Unknown provider/);
  });
});

describe("provider surface capabilities", () => {
  it("declares the implemented OpenCode inbound surfaces and rejects the rest", () => {
    const zen = createDefaultProviderRegistry().get("opencode-zen");
    for (const surface of [
      "responses",
      "responses.review",
      "chat",
      "messages",
      "messages.count_tokens",
      "google",
      "google.generate",
      "google.count_tokens",
      "images",
      "embeddings",
      "websocket",
    ] as const) {
      expect(providerSupportsSurface(zen, surface)).toBe(true);
      expect(isUnsupportedProviderSurface(zen, surface)).toBe(false);
    }
    for (const surface of ["responses.compact", "responses.alpha_search"] as const) {
      expect(isUnsupportedProviderSurface(zen, surface)).toBe(true);
    }
  });

  it("keeps legacy descriptors without a surface list unaffected", () => {
    const fallback = createDefaultProviderRegistry().get(CODEX_FALLBACK_PROVIDER_ID);
    expect(fallback?.capabilities.surfaces).toBeUndefined();
    expect(isUnsupportedProviderSurface(fallback, "websocket")).toBe(false);
    expect(isUnsupportedProviderSurface(fallback, "responses.compact")).toBe(false);
  });

  it("identifies OpenCode provider descriptors and routes by kind or id", () => {
    const registry = createDefaultProviderRegistry();
    expect(isOpenCodeProviderDescriptor(registry.get("opencode-go"))).toBe(true);
    expect(isOpenCodeProviderDescriptor(registry.get("opencode-zen-free"))).toBe(true);
    expect(isOpenCodeProviderDescriptor(registry.get(CODEX_FALLBACK_PROVIDER_ID))).toBe(false);
    expect(isOpenCodeProviderRoute({ providerId: "opencode-zen" })).toBe(true);
    expect(isOpenCodeProviderRoute({ providerId: "codex-fallback" })).toBe(false);
    expect(isOpenCodeProviderRoute(undefined)).toBe(false);
  });
});
