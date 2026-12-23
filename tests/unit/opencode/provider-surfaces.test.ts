import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import {
  CODEX_FALLBACK_PROVIDER_ID,
  PROVIDER_SURFACES,
  createDefaultProviderRegistry,
  createOpenCodeProvider,
  descriptorForApiKeyEntry,
  isUnsupportedProviderSurface,
  providerDescriptorForRoute,
  providerSupportsSurface,
  type ProviderSurface,
} from "@src/opencode/providers.js";
import { resolveEntryForTier } from "@src/opencode/dispatch.js";
import { OpenCodeCatalog } from "@src/opencode/catalog.js";
import { entrySupportsSurface } from "@src/opencode/model.js";
import { modelSurfaces } from "@src/opencode/models-view.js";

const catalog = new OpenCodeCatalog();
catalog.loadSeed(resolve("config", "opencode-models.seed.json"));

/** Where each surface is locked by a success mock contract or a rejection assertion. */
const SURFACE_MATRIX: Record<Exclude<ProviderSurface, "google">, {
  status: "declared" | "unsupported";
  file: string;
  successMarker?: string;
  rejectionMarker?: string;
}> = {
  responses: {
    status: "declared",
    file: "tests/unit/routes/opencode-responses.test.ts",
    successMarker: "authorizes a client key without OAuth",
  },
  "responses.review": {
    status: "declared",
    file: "tests/unit/routes/opencode-responses.test.ts",
    successMarker: "serves /v1/responses/review for OpenCode",
  },
  "responses.compact": {
    status: "unsupported",
    file: "tests/unit/routes/opencode-responses.test.ts",
    rejectionMarker: '["/v1/responses/compact", "responses.compact"]',
  },
  "responses.alpha_search": {
    status: "unsupported",
    file: "tests/unit/routes/opencode-responses.test.ts",
    rejectionMarker: '["/v1/alpha/search", "responses.alpha_search"]',
  },
  chat: {
    status: "declared",
    file: "tests/unit/routes/opencode-chat-messages.test.ts",
    successMarker: "OpenCode chat and messages bridge",
  },
  messages: {
    status: "declared",
    file: "tests/unit/routes/opencode-chat-messages.test.ts",
    successMarker: "OpenCode chat and messages bridge",
  },
  "messages.count_tokens": {
    status: "declared",
    file: "tests/unit/routes/opencode-responses.test.ts",
    successMarker: "answers /v1/messages/count_tokens locally for OpenCode",
  },
  "google.generate": {
    status: "declared",
    file: "tests/unit/routes/opencode-capabilities.test.ts",
    successMarker: "routes Gemini generateContent on a google-wire model",
  },
  "google.count_tokens": {
    status: "declared",
    file: "tests/unit/routes/opencode-responses.test.ts",
    successMarker: "answers Gemini :countTokens locally for OpenCode",
  },
  images: {
    status: "declared",
    file: "tests/unit/routes/opencode-capabilities.test.ts",
    successMarker: "serves OpenCode images generations with catalog-selected wire and credentials",
  },
  embeddings: {
    status: "declared",
    file: "tests/unit/routes/opencode-capabilities.test.ts",
    successMarker: "serves OpenCode embeddings with passthrough fields through the OpenCode pool",
  },
  websocket: {
    status: "declared",
    file: "tests/integration/opencode-websocket.test.ts",
    successMarker: "streams OpenCode Responses SSE events back as WebSocket frames",
  },
};

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = resolve(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (name.endsWith(".test.ts") || name.endsWith(".test.tsx")) out.push(full);
  }
  return out;
}

describe("provider surface declaration contract", () => {
  const provider = createDefaultProviderRegistry().get("opencode-zen")!;
  const declared = provider.capabilities.surfaces ?? [];

  it("declares every provider surface explicitly and matches providerSupportsSurface", () => {
    for (const surface of PROVIDER_SURFACES.filter((item) => item !== "google")) {
      expect(providerSupportsSurface(provider, surface)).toBe(declared.includes(surface));
      expect(isUnsupportedProviderSurface(provider, surface)).toBe(!declared.includes(surface));
    }
    expect(providerSupportsSurface(provider, "google")).toBe(
      declared.includes("google.generate") || declared.includes("google.count_tokens"),
    );
  });

  it("locks every declared surface with a success mock contract and every undeclared one with a rejection", () => {
    for (const surface of PROVIDER_SURFACES.filter((item) => item !== "google")) {
      const entry = SURFACE_MATRIX[surface];
      const supported = providerSupportsSurface(provider, surface);
      expect(entry, `missing matrix row for ${surface}`).toBeTruthy();
      expect(entry.status === "declared", `matrix status mismatch for ${surface}`).toBe(supported);
      const path = resolve(entry.file);
      expect(existsSync(path), `missing contract test ${entry.file}`).toBe(true);
      const contents = readFileSync(path, "utf8");
      if (supported) {
        expect(entry.successMarker, `missing success marker for ${surface}`).toBeTruthy();
        expect(contents, `no success mock contract for ${surface}`).toContain(entry.successMarker!);
      } else {
        expect(entry.rejectionMarker, `missing rejection marker for ${surface}`).toBeTruthy();
        expect(contents, `no rejection assertion for ${surface}`).toContain(entry.rejectionMarker!);
        expect(contents).toContain("provider_unsupported_surface");
      }
    }
  });

  it("keeps route handlers on descriptor capability helpers instead of provider-name branches", () => {
    const routeFiles = [
      "src/routes/chat.ts",
      "src/routes/messages.ts",
      "src/routes/gemini.ts",
      "src/routes/responses.ts",
      "src/routes/images.ts",
      "src/routes/embeddings.ts",
    ];
    for (const file of routeFiles) {
      const source = readFileSync(resolve(file), "utf8");
      expect(source, `${file} must use isUnsupportedProviderSurface`).toContain("isUnsupportedProviderSurface");
      expect(source, `${file} must not regress to family route special-cases`).not.toContain("isOpenCodeProviderRoute");
      expect(source, `${file} must not branch on literal provider ids`).not.toMatch(/providerId\s*===\s*["']opencode/);
    }
    const router = readFileSync(resolve("src/proxy/upstream-router.ts"), "utf8");
    expect(router).toContain("descriptorForApiKeyEntry");
    expect(router).toContain("descriptorForAdapterTag");
  });

  it("gives legacy adapter/api-key descriptors the same capability interface", () => {
    const adapter = providerDescriptorForRoute({ kind: "adapter", adapter: { tag: "anthropic" } });
    expect(adapter).toMatchObject({ id: "adapter:anthropic", kind: "apikey", endpoints: { messages: "/v1/messages" } });
    expect(providerSupportsSurface(adapter, "messages")).toBe(true);
    const apiKey = descriptorForApiKeyEntry({ id: "k1", provider: "openai", model: "gpt-4o" });
    expect(apiKey).toMatchObject({ id: "apikey:k1", kind: "apikey", modelSource: "pool" });
    expect(providerSupportsSurface(apiKey, "chat")).toBe(true);
    expect(providerSupportsSurface(apiKey, "embeddings")).toBe(false);
    const fallback = createDefaultProviderRegistry().get(CODEX_FALLBACK_PROVIDER_ID);
    expect(providerDescriptorForRoute({ kind: "provider", providerId: CODEX_FALLBACK_PROVIDER_ID })?.id)
      .toBe(fallback?.id);
  });

  it("keeps unsupported surfaces covered by an explicit rejection assertion", () => {
    const unsupported = PROVIDER_SURFACES.filter(
      (surface) => surface !== "google" && isUnsupportedProviderSurface(provider, surface),
    );
    expect(unsupported.sort()).toEqual(["responses.alpha_search", "responses.compact"]);
    const testText = walk(resolve("tests"))
      .filter((path) => !path.endsWith("provider-surfaces.test.ts"))
      .map((path) => readFileSync(path, "utf8"))
      .join("\n");
    for (const surface of unsupported) {
      expect(testText, `no explicit mock rejection for ${surface}`).toContain(`"${surface}"`);
    }
  });

  it("derives model-level surfaces from catalog protocols without advertising unsupported ones", () => {
    const googleEntry = resolveEntryForTier(catalog, undefined, "gemini-3.5-flash");
    expect(googleEntry).toBeDefined();
    expect(modelSurfaces(googleEntry!)).toEqual(["google.generate", "google.count_tokens"]);

    const imageEntry = resolveEntryForTier(catalog, undefined, "gpt-image-2.5-sunburst");
    expect(modelSurfaces(imageEntry!)).toContain("images");

    const embeddingEntry = resolveEntryForTier(catalog, undefined, "text-embedding-3-small");
    expect(modelSurfaces(embeddingEntry!)).toContain("embeddings");
    expect(entrySupportsSurface(embeddingEntry, "embeddings")).toBe(true);
    expect(entrySupportsSurface(googleEntry, "images")).toBe(false);
  });

  it("keeps capability declarations identical across all three OpenCode tiers", () => {
    for (const tier of ["go", "zen", "zen-free"] as const) {
      expect(createOpenCodeProvider(tier).capabilities.surfaces).toEqual(declared);
    }
  });

  it("every declared surface has an executable mock-contract reference in tests", () => {
    const tests = walk(resolve("tests")).map((path) => readFileSync(path, "utf8")).join("\n");
    for (const surface of declared) {
      const probe = surface === "google" ? "google.generate" : surface;
      expect(tests, `declared surface ${surface} has no mock contract reference`).toContain(probe);
    }
  });
});
