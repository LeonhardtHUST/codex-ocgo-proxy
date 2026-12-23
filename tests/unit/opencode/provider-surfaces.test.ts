import { describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import {
  PROVIDER_SURFACES,
  createDefaultProviderRegistry,
  createOpenCodeProvider,
  isUnsupportedProviderSurface,
  providerSupportsSurface,
  type ProviderSurface,
} from "@src/opencode/providers.js";
import { resolveEntryForTier } from "@src/opencode/dispatch.js";
import { OpenCodeCatalog } from "@src/opencode/catalog.js";
import { entrySupportsSurface } from "@src/opencode/model.js";
import { modelSurfaces } from "@src/opencode/models-view.js";

const catalog = new OpenCodeCatalog();
catalog.loadSeed(resolve("config", "opencode-models.seed.json"));

/** Where each declared surface is locked by a mock contract test. */
const SURFACE_CONTRACT_FILES: Record<Exclude<ProviderSurface, "google">, string> = {
  responses: "tests/unit/routes/opencode-responses.test.ts",
  "responses.review": "tests/unit/routes/opencode-responses.test.ts",
  "responses.compact": "tests/unit/routes/opencode-responses.test.ts",
  "responses.alpha_search": "tests/unit/routes/opencode-responses.test.ts",
  chat: "tests/unit/routes/opencode-chat-messages.test.ts",
  messages: "tests/unit/routes/opencode-chat-messages.test.ts",
  "messages.count_tokens": "tests/unit/routes/opencode-responses.test.ts",
  "google.generate": "tests/unit/routes/opencode-capabilities.test.ts",
  "google.count_tokens": "tests/unit/routes/opencode-responses.test.ts",
  images: "tests/unit/routes/opencode-capabilities.test.ts",
  embeddings: "tests/unit/routes/opencode-capabilities.test.ts",
  websocket: "tests/integration/opencode-websocket.test.ts",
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

  it("locks every declared surface with a mock contract test file", () => {
    for (const surface of declared) {
      const file = surface === "google"
        ? SURFACE_CONTRACT_FILES["google.generate"]
        : SURFACE_CONTRACT_FILES[surface as Exclude<ProviderSurface, "google">];
      expect(file, `missing evidence map for ${surface}`).toBeTruthy();
      const path = resolve(file);
      expect(existsSync(path), `missing contract test ${file}`).toBe(true);
      const contents = readFileSync(path, "utf8");
      expect(contents.length, `empty contract test ${file}`).toBeGreaterThan(100);
    }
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
