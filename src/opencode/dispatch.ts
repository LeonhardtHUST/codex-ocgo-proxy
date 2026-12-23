/**
 * Decide where an OpenCode model is actually forwarded.
 *
 * Two backends, chosen by configuration:
 *   - `rust_routing.enabled` → the loopback `ocx-router` sidecar (legacy OpenCode path);
 *   - otherwise              → opencode.ai directly, on the protocol the catalog
 *                              declares for that (upstream, model) pair.
 */

import type { UpstreamAdapter } from "../proxy/upstream-adapter.js";
import { OpenCodeUpstream } from "../proxy/opencode-sidecar-upstream.js";
import { translateCodexToOpenAIRequest } from "../translation/codex-request-to-openai.js";
import { translateCodexToAnthropicRequest } from "../translation/codex-request-to-anthropic.js";
import type { OpenCodeConfig } from "./config.js";
import type { OpenCodeCatalog } from "./catalog.js";
import { getOpenCodeCatalog, getProtocolMatrix } from "./catalog-runtime.js";
import type { OpenCodeTier } from "./namespace.js";
import { OpenCodeAdapter, resolveWireProtocol } from "./adapter.js";
import { RustRouterAdapter } from "./rust-adapter.js";
import { buildProjectId } from "./cache-identity.js";
import { getActiveRustRouter } from "./rust-router.js";
import type { OpenCodeModelEntry, OpenCodeUpstreamId, OpenCodeWire } from "./model.js";
import { resolveUpstreamRoot } from "./upstreams.js";

/** Wires the in-repo Rust router can execute. Everything else stays on the TS adapter. */
export const RUST_SUPPORTED_WIRES = ["responses", "chat-completions", "messages"] as const;
export type RustSupportedWire = typeof RUST_SUPPORTED_WIRES[number];

export function rustProtocolForWire(wire: OpenCodeWire | undefined): RustSupportedWire | undefined {
  return wire && (RUST_SUPPORTED_WIRES as readonly string[]).includes(wire)
    ? wire as RustSupportedWire
    : undefined;
}

/** Catalog entry for a tier-qualified or bare model id. */
export function resolveEntryForTier(
  catalog: Pick<OpenCodeCatalog, "find" | "findAny">,
  tier: OpenCodeTier | undefined,
  modelId: string,
) {
  if (tier) return catalog.find(tier, modelId);
  // No tier: prefer the paid go entry, then zen, then anything.
  return catalog.find("go", modelId) ?? catalog.find("zen", modelId) ?? catalog.findAny(modelId);
}

/** Effective logical upstream for a request. */
export function resolveUpstreamForRequest(
  catalog: Pick<OpenCodeCatalog, "find" | "findAny">,
  tier: OpenCodeTier | undefined,
  modelId: string,
): OpenCodeUpstreamId {
  return resolveEntryForTier(catalog, tier, modelId)?.upstream ?? tier ?? "zen";
}

export interface CreateOpenCodeUpstreamOptions {
  config: OpenCodeConfig;
  modelId: string;
  tier?: OpenCodeTier;
  apiKey: string;
  /** Stable cache identity forwarded to the Rust router as x-ocx-session. */
  sessionId?: string;
  /** Injectable for tests. */
  catalog?: Pick<OpenCodeCatalog, "find" | "findAny">;
  matrix?: ReturnType<typeof getProtocolMatrix>;
  /** Force a wire; mostly used by tests and explicit callers. */
  wire?: OpenCodeWire;
}

/**
 * Build the adapter for one attempt. Returns the Rust sidecar adapter when
 * `rust_routing` is on, otherwise a direct opencode.ai adapter.
 */
export function createOpenCodeUpstream(options: CreateOpenCodeUpstreamOptions): UpstreamAdapter {
  const { config, modelId, tier, apiKey } = options;
  const catalog = options.catalog ?? getOpenCodeCatalog();
  const entry = resolveEntryForTier(catalog, tier, modelId);
  const upstream = entry?.upstream ?? tier ?? "zen";

  if (config.rust_routing.enabled) {
    const router = getActiveRustRouter();
    if (router?.isReady) {
      // In-repo Rust service: Node already decided upstream + protocol + credential.
      // The wire comes from the catalog (plus live corrections), never a fixed default.
      const matrix = options.matrix ?? getProtocolMatrix();
      const wire = resolveWireProtocol(entry, { requested: options.wire, matrix });
      const protocol = rustProtocolForWire(wire);
      if (protocol) {
        return new RustRouterAdapter({
          baseUrl: config.rust_routing.base_url,
          upstream,
          protocol,
          modelId,
          apiKey,
          ...(options.sessionId ? { sessionId: options.sessionId } : {}),
          ...(config.project_seed ? { projectId: buildProjectId(config.project_seed) } : {}),
          timeoutSeconds: config.http_timeout_seconds,
          ...(protocol === "chat-completions"
            ? { transform: (req) => translateCodexToOpenAIRequest(req, modelId, true) as unknown as Record<string, unknown> }
            : protocol === "messages"
              ? { transform: (req) => translateCodexToAnthropicRequest(req, modelId) as unknown as Record<string, unknown> }
              : {}),
        });
      }
      // google / images / embeddings / systemone / live have no Rust wire contract:
      // degrade explicitly to the TypeScript adapter instead of sending the wrong protocol.
      console.warn(`[OpenCode] Rust router cannot execute wire "${wire ?? "unknown"}" for ${modelId}; using TypeScript adapter (rust_unsupported_wire)`);
    }
    if (config.rust_routing.legacy_sidecar) {
      // Pre-rename installations point at the external ocgo2api-rs binary.
      return new OpenCodeUpstream(config.rust_routing.base_url, apiKey, config.http_timeout_seconds);
    }
    // Router requested but not healthy: degrade to the TypeScript adapter, explicitly.
  }

  return new OpenCodeAdapter({
    upstream,
    apiKey,
    root: resolveUpstreamRoot(config, upstream),
    ...(entry ? { entry } : {}),
    matrix: options.matrix ?? getProtocolMatrix(),
    cache: { aggregation: config.cache_header_aggregation, ...(config.project_seed ? { projectSeed: config.project_seed } : {}) },
  });
}

/** Resolve the upstream root + catalog entry for a surface request. */
export function resolveOpenCodeModelTarget(
  config: OpenCodeConfig,
  modelId: string,
  tier?: OpenCodeTier,
  catalogOverride?: Pick<OpenCodeCatalog, "find" | "findAny">,
) {
  const catalog = catalogOverride ?? getOpenCodeCatalog();
  const entry = resolveEntryForTier(catalog, tier, modelId);
  const upstream = entry?.upstream ?? tier ?? "zen";
  return { entry, upstream, root: resolveUpstreamRoot(config, upstream) };
}

/** Timeout that applies to an OpenCode request. */
export function resolveTimeoutSeconds(options: {
  opencode?: OpenCodeConfig;
  legacyTimeoutSeconds: number;
}): number {
  if (options.opencode?.enabled) return options.opencode.http_timeout_seconds;
  return options.legacyTimeoutSeconds;
}

/**
 * Whether the OpenCode provider family should serve requests at all.
 *
 * `opencode.enabled` is deprecated and normalized to true at config load, so this now only
 * distinguishes "opencode section present" from "legacy `ocgo` section only". Kept because
 * the legacy sidecar path still routes through it.
 */
export function isOpenCodeServing(options: {
  legacyEnabled: boolean;
  opencode?: Pick<OpenCodeConfig, "enabled">;
}): boolean {
  return options.legacyEnabled || (options.opencode?.enabled ?? false);
}
