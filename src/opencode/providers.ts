/**
 * Provider descriptor registry — the single representation of "a provider".
 *
 * Before this module the code had three unrelated representations (adapter map tag,
 * `ApiKeyEntry.provider`, and the OpenCode boolean flag). Everything router-facing now
 * reads descriptors from here, so a new provider is added in exactly one place.
 *
 * See docs/OPENCODEX_ROUTER_DESIGN.md §2.
 */

import type { OpenCodeTier } from "./namespace.js";
import { tierToProviderId } from "./namespace.js";

/** `codex-oauth`: ChatGPT 账号池；`opencode`: opencode 三逻辑上游；`apikey`: 第三方 key。 */
export type ProviderKind = "codex-oauth" | "opencode" | "apikey";

/** Wire protocols a provider can speak upstream. */
export type ProviderWire = "responses" | "chat" | "messages" | "google";

/**
 * Client-facing surfaces a provider can serve through this router. Kept separate from
 * `endpoints` (which describes the upstream wire) because a provider may speak a wire
 * without exposing every inbound endpoint yet.
 */
export type ProviderSurface =
  | "responses"
  | "responses.review"
  | "responses.compact"
  | "responses.alpha_search"
  | "chat"
  | "messages"
  | "messages.count_tokens"
  /** Legacy aggregate for the Gemini generate surface; kept for API compatibility. */
  | "google"
  | "google.generate"
  | "google.count_tokens"
  | "images"
  | "embeddings"
  | "websocket";

/** Every surface the router can reason about, in stable display order. */
export const PROVIDER_SURFACES: readonly ProviderSurface[] = [
  "responses",
  "responses.review",
  "responses.compact",
  "responses.alpha_search",
  "chat",
  "messages",
  "messages.count_tokens",
  "google.generate",
  "google.count_tokens",
  "images",
  "embeddings",
  "websocket",
];

export interface ProviderCapabilities {
  tools: boolean;
  images: boolean;
  reasoning: boolean;
  streaming: boolean;
  /** Whether the upstream accepts a prompt-cache key / session header. */
  promptCacheKey: boolean;
  /**
   * Inbound surfaces implemented for this provider. Omitted on older descriptors;
   * `providerSupportsSurface` then falls back to the upstream wire map.
   */
  surfaces?: readonly ProviderSurface[];
}

export interface ProviderDescriptor {
  id: string;
  kind: ProviderKind;
  enabled: boolean;
  /** Lower runs first when several providers can serve the same model. */
  priority: number;
  endpoints: Partial<Record<ProviderWire, string>>;
  capabilities: ProviderCapabilities;
  modelSource: "catalog" | "pool" | "static";
  /** Human label for the dashboard. */
  label?: string;
}

export const CODEX_PROVIDER_ID = "codex-official";
export const CODEX_FALLBACK_PROVIDER_ID = "codex-fallback";

const NO_UPSTREAM_ENDPOINTS: Partial<Record<ProviderWire, string>> = {};

export const CODEX_OFFICIAL_PROVIDER: ProviderDescriptor = {
  id: CODEX_PROVIDER_ID,
  kind: "codex-oauth",
  enabled: true,
  priority: 10,
  endpoints: NO_UPSTREAM_ENDPOINTS,
  capabilities: { tools: true, images: true, reasoning: true, streaming: true, promptCacheKey: true },
  modelSource: "catalog",
  label: "Codex (ChatGPT account pool)",
};

/**
 * The former hidden "last resort" upstream. Promoted to a first-class provider:
 * it can be selected explicitly (`codex-fallback:<model>`), carries its own
 * priority, and may appear in the fallback graph.
 */
export const CODEX_FALLBACK_PROVIDER: ProviderDescriptor = {
  id: CODEX_FALLBACK_PROVIDER_ID,
  kind: "apikey",
  enabled: true,
  priority: 30,
  endpoints: NO_UPSTREAM_ENDPOINTS,
  capabilities: { tools: true, images: false, reasoning: true, streaming: true, promptCacheKey: true },
  modelSource: "static",
  label: "Codex fallback upstream",
};

const OPENCODE_CAPABILITIES: ProviderCapabilities = {
  tools: true,
  images: false,
  reasoning: true,
  streaming: true,
  promptCacheKey: true,
  // Implemented inbound surfaces. `responses.compact` and `responses.alpha_search`
  // remain explicitly unsupported: the catalog exposes no upstream contract for them.
  surfaces: [
    "responses",
    "responses.review",
    "chat",
    "messages",
    "messages.count_tokens",
    "google.generate",
    "google.count_tokens",
    "images",
    "embeddings",
    "websocket",
  ],
};

const OPENCODE_ENDPOINTS: Partial<Record<ProviderWire, string>> = {
  responses: "/openai/v1/responses",
  chat: "/openai/v1/chat/completions",
  messages: "/anthropic/v1/messages",
  google: "/google/v1beta/models",
};

const OPENCODE_LABELS: Record<OpenCodeTier, string> = {
  go: "OpenCode Go (subscription)",
  zen: "OpenCode Zen (pay as you go)",
  "zen-free": "OpenCode Zen free tier",
};

const OPENCODE_PRIORITIES: Record<OpenCodeTier, number> = { go: 20, zen: 20, "zen-free": 40 };

/** Build the descriptor for one logical opencode upstream. */
export function createOpenCodeProvider(
  tier: OpenCodeTier,
  options: { enabled?: boolean; baseUrl?: string; priority?: number } = {},
): ProviderDescriptor {
  const id = tierToProviderId(tier);
  const endpoints: Partial<Record<ProviderWire, string>> = { ...OPENCODE_ENDPOINTS };
  return {
    id,
    kind: "opencode",
    enabled: options.enabled ?? tier !== "zen-free",
    priority: options.priority ?? OPENCODE_PRIORITIES[tier],
    endpoints,
    capabilities: OPENCODE_CAPABILITIES,
    modelSource: "catalog",
    label: OPENCODE_LABELS[tier],
  };
}

/** Registry ordered by id; every lookup is by id, ordering only matters for listing. */
export class ProviderRegistry {
  private readonly providers = new Map<string, ProviderDescriptor>();

  constructor(initial: readonly ProviderDescriptor[] = []) {
    for (const provider of initial) this.register(provider);
  }

  register(provider: ProviderDescriptor): ProviderDescriptor {
    const existing = this.providers.get(provider.id);
    const merged: ProviderDescriptor = existing
      ? { ...existing, ...provider, endpoints: { ...existing.endpoints, ...provider.endpoints } }
      : { ...provider };
    this.providers.set(merged.id, merged);
    return merged;
  }

  get(id: string): ProviderDescriptor | undefined {
    return this.providers.get(id);
  }

  has(id: string): boolean {
    return this.providers.has(id);
  }

  list(): ProviderDescriptor[] {
    return [...this.providers.values()].sort((a, b) => a.priority - b.priority || a.id.localeCompare(b.id));
  }

  /** Enabled providers only, in routing order. */
  routable(): ProviderDescriptor[] {
    return this.list().filter((provider) => provider.enabled);
  }

  setPriority(id: string, priority: number): void {
    const provider = this.providers.get(id);
    if (!provider) throw new Error(`Unknown provider "${id}"`);
    provider.priority = priority;
  }

  setEnabled(id: string, enabled: boolean): void {
    const provider = this.providers.get(id);
    if (!provider) throw new Error(`Unknown provider "${id}"`);
    provider.enabled = enabled;
  }

  /** First enabled provider that can serve a model id, honouring priority. */
  resolveByModel(modelId: string): ProviderDescriptor | undefined {
    return this.routable().find((provider) => provider.kind !== "codex-oauth" || modelId.length > 0);
  }

  /** Enabled providers of one kind, in routing order. */
  byKind(kind: ProviderKind): ProviderDescriptor[] {
    return this.routable().filter((provider) => provider.kind === kind);
  }
}

/** Provider kind for a built-in provider id, when known. */
export function providerKindForId(id: string): ProviderKind | undefined {
  if (id === CODEX_PROVIDER_ID) return "codex-oauth";
  if (id === CODEX_FALLBACK_PROVIDER_ID) return "apikey";
  if (id === "opencode-go" || id === "opencode-zen" || id === "opencode-zen-free") return "opencode";
  return undefined;
}

/** Whether a provider descriptor belongs to the OpenCode provider family. */
export function isOpenCodeProviderDescriptor(
  provider: Pick<ProviderDescriptor, "id" | "kind"> | undefined,
): boolean {
  return Boolean(provider && (provider.kind === "opencode" || providerKindForId(provider.id) === "opencode"));
}

/** Whether a resolved provider route belongs to the OpenCode provider family. */
export function isOpenCodeProviderRoute(
  route: { providerId?: string; descriptor?: Pick<ProviderDescriptor, "id" | "kind"> } | undefined,
): boolean {
  return Boolean(
    route &&
    (isOpenCodeProviderDescriptor(route.descriptor) ||
      (route.providerId !== undefined && providerKindForId(route.providerId) === "opencode")),
  );
}

/** Expand the legacy aggregate surface into the concrete surfaces it covers. */
export function concreteSurfaces(surface: ProviderSurface): readonly ProviderSurface[] {
  if (surface === "google") return ["google.generate", "google.count_tokens"];
  return [surface];
}

/** Whether a provider descriptor advertises an inbound surface. */
export function providerSupportsSurface(provider: ProviderDescriptor | undefined, surface: ProviderSurface): boolean {
  if (!provider) return false;
  if (provider.capabilities.surfaces) {
    const declared = provider.capabilities.surfaces;
    if (surface === "google") {
      return declared.includes("google.generate") || declared.includes("google.count_tokens");
    }
    if (surface === "google.generate" || surface === "google.count_tokens") {
      return declared.includes(surface) || declared.includes("google");
    }
    return declared.includes(surface);
  }
  switch (surface) {
    case "responses":
    case "responses.review":
    case "responses.compact":
    case "responses.alpha_search":
      return Boolean(provider.endpoints.responses);
    case "chat":
      return Boolean(provider.endpoints.chat);
    case "messages":
    case "messages.count_tokens":
      return Boolean(provider.endpoints.messages);
    case "google":
    case "google.generate":
    case "google.count_tokens":
      return Boolean(provider.endpoints.google);
    case "images":
      return provider.capabilities.images;
    case "embeddings":
      return false;
    default:
      return false;
  }
}

/**
 * True only when a provider explicitly declares its inbound surfaces and omits this one.
 * Descriptors without a `surfaces` list keep their legacy routes untouched, while an
 * OpenCode descriptor that lists its implemented surfaces cannot silently fall through
 * to another provider for anything it did not declare.
 */
export function isUnsupportedProviderSurface(
  provider: ProviderDescriptor | undefined,
  surface: ProviderSurface,
): boolean {
  return Boolean(provider?.capabilities.surfaces && !providerSupportsSurface(provider, surface));
}

/** Minimal structural view of a runtime API-key entry (avoids an import cycle). */
export interface ApiKeyProviderLike {
  id?: string;
  provider?: string;
  model?: string;
  wire?: string;
  enabled?: boolean;
  capabilities?: readonly string[];
}

/** Minimal structural view of any resolved route match. */
export interface ProviderRouteLike {
  kind?: string;
  providerId?: string;
  descriptor?: ProviderDescriptor;
  adapter?: { tag?: string };
  entry?: ApiKeyProviderLike;
}

function runtimeDescriptor(
  id: string,
  options: {
    kind: ProviderKind;
    priority: number;
    endpoints: Partial<Record<ProviderWire, string>>;
    label: string;
    images?: boolean;
    modelSource: ProviderDescriptor["modelSource"];
    enabled?: boolean;
  },
): ProviderDescriptor {
  return {
    id,
    kind: options.kind,
    enabled: options.enabled ?? true,
    priority: options.priority,
    endpoints: options.endpoints,
    // Legacy runtime providers deliberately omit `surfaces`: their historical routes
    // stay untouched while capability checks still work through `endpoints`.
    capabilities: {
      tools: true,
      images: options.images ?? false,
      reasoning: true,
      streaming: true,
      promptCacheKey: true,
    },
    modelSource: options.modelSource,
    label: options.label,
  };
}

/** Internal descriptor for a configured static/Custom adapter. */
export function descriptorForAdapterTag(tag: string): ProviderDescriptor {
  if (tag === "codex" || tag === CODEX_PROVIDER_ID) return CODEX_OFFICIAL_PROVIDER;
  const endpoints: Partial<Record<ProviderWire, string>> =
    tag === "anthropic" ? { messages: "/v1/messages" }
      : tag === "gemini" ? { google: "/v1beta/models" }
        : { responses: "/v1/responses", chat: "/v1/chat/completions", messages: "/v1/messages" };
  return runtimeDescriptor(`adapter:${tag}`, {
    kind: "apikey",
    priority: 50,
    endpoints,
    label: `Custom adapter (${tag})`,
    images: tag === "openai" || tag === "custom",
    modelSource: "static",
  });
}

/** Internal descriptor for a runtime API-key pool entry. */
export function descriptorForApiKeyEntry(entry: ApiKeyProviderLike): ProviderDescriptor {
  const provider = entry.provider ?? "custom";
  const wire = entry.wire ?? "";
  const endpoints: Partial<Record<ProviderWire, string>> = {};
  if (provider === "anthropic" || wire === "anthropic") endpoints.messages = "/anthropic/v1/messages";
  else if (provider === "gemini" || wire === "gemini") endpoints.google = "/v1beta/models";
  else {
    endpoints.responses = "/openai/v1/responses";
    endpoints.chat = "/openai/v1/chat/completions";
  }
  const id = `apikey:${entry.id ?? `${provider}:${entry.model ?? "model"}`}`;
  return runtimeDescriptor(id, {
    kind: "apikey",
    priority: 25,
    endpoints,
    label: `API key (${provider}${entry.model ? `: ${entry.model}` : ""})`,
    images: provider === "openai" || provider === "openrouter" || provider === "custom",
    modelSource: "pool",
    enabled: entry.enabled ?? true,
  });
}

/** Descriptor for a built-in provider id, used when a route only carries providerId. */
export function descriptorForProviderId(id: string | undefined): ProviderDescriptor | undefined {
  if (!id) return undefined;
  if (id === CODEX_PROVIDER_ID) return CODEX_OFFICIAL_PROVIDER;
  if (id === CODEX_FALLBACK_PROVIDER_ID) return CODEX_FALLBACK_PROVIDER;
  if (id === "opencode-go") return createOpenCodeProvider("go");
  if (id === "opencode-zen") return createOpenCodeProvider("zen");
  if (id === "opencode-zen-free") return createOpenCodeProvider("zen-free");
  return undefined;
}

/**
 * Resolve the single descriptor for any route shape (new `provider` matches or legacy
 * `codex` / `adapter` / `api-key` matches). Every route handler can therefore ask the
 * same capability helpers regardless of the match's historic `kind`.
 */
export function providerDescriptorForRoute(route: ProviderRouteLike | undefined): ProviderDescriptor | undefined {
  if (!route) return undefined;
  if (route.descriptor) return route.descriptor;
  if (route.providerId) {
    const byId = descriptorForProviderId(route.providerId);
    if (byId) return byId;
  }
  if (route.kind === "provider") return descriptorForProviderId(route.providerId);
  if (route.kind === "codex") return CODEX_OFFICIAL_PROVIDER;
  if (route.kind === "adapter") return descriptorForAdapterTag(route.adapter?.tag ?? "custom");
  if (route.kind === "api-key" && route.entry) return descriptorForApiKeyEntry(route.entry);
  return undefined;
}

/** Stable provider id for responses/logs, including legacy route shapes. */
export function providerIdForRoute(route: ProviderRouteLike | undefined): string | undefined {
  return route?.providerId ?? providerDescriptorForRoute(route)?.id;
}

/** Whether a matched route belongs to one provider kind (descriptor-driven). */
export function routeHasProviderKind(
  route: ProviderRouteLike | undefined,
  kind: ProviderKind,
): boolean {
  return providerDescriptorForRoute(route)?.kind === kind;
}

/** Registry preloaded with the five built-in providers. */
export function createDefaultProviderRegistry(): ProviderRegistry {
  return new ProviderRegistry([
    CODEX_OFFICIAL_PROVIDER,
    CODEX_FALLBACK_PROVIDER,
    createOpenCodeProvider("go"),
    createOpenCodeProvider("zen"),
    createOpenCodeProvider("zen-free"),
  ]);
}
