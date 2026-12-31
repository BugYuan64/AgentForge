import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { IMAGE_DOMAIN_RESOURCES } from "../../domains/image/src/resourceSubscription.js";
import { VIDEO_DOMAIN_RESOURCES } from "../../domains/video/src/resourceSubscription.js";
import { loadDomainSliceRegistry } from "../../platform/config/registryKernel.js";
import {
  defaultPlatformConfigContext,
  ResourceDisabledError,
} from "../../platform/config/runtimeContext.js";
import { ResourceEnableApprovalError } from "../../platform/contracts/pluginRegistry.js";
import {
  defaultResourcePluginRegistry,
  detectUnifiedResourceEnableChanges,
  mergeUnifiedResourceRegistries,
  pluginRegistryToUnifiedResources,
  projectLegacyResourcePools,
  RESOURCE_CATEGORY_TAGS,
  type ResourcePoolEntry,
  ResourcePoolEntrySchema,
  saveUnifiedResourceRegistry,
  type UnifiedResourceRegistryFile,
  unifiedResourcesToPluginRegistryConfig,
  updateUnifiedResourceRegistryFromProjection,
} from "../../platform/resources/index.js";
import { runPreflightCheck } from "../../platform/resources/preflight.js";
import { registerBuiltinResourceAdapters } from "../../resources/src/index.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tmpDirs: string[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function makeGoogleFlowEntry(overrides: Partial<ResourcePoolEntry> = {}): ResourcePoolEntry {
  return ResourcePoolEntrySchema.parse({
    id: "google-flow",
    name: "Google Flow (Flow2API)",
    adapterId: "google_flow_http_api",
    enabled: true,
    isDefault: false,
    tags: [
      "category:image_provider",
      "category:video_provider",
      "domain:image",
      "domain:video",
      "transport:http_api",
      "capability:t2i",
      "capability:t2v",
      "capability:i2v",
      "capability:full_ref",
    ],
    binding: {
      kind: "http_api",
      baseUrlEnv: "FLOW2API_BASE_URL",
      apiKeyEnv: "FLOW2API_API_KEY",
      env: {},
    },
    config: {
      protocol: "gemini_v1beta_flow2api",
      maxConcurrency: 5,
      image: {
        kind: "http_protocol",
        modelEnv: "FLOW2API_IMAGE_MODEL",
        defaultModel: "gemini-3.1-flash-image",
      },
      video: {
        kind: "http_api",
        modelEnv: "FLOW2API_VIDEO_MODEL",
        defaultModel: "omni-1.2-flash",
        modes: ["t2v", "i2v", "full_ref"],
      },
    },
    notes: "",
    ...overrides,
  });
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Resource-wide disabledTags governance", () => {
  it("accepts category, domain, and capability tags and rejects transport and governance tags", () => {
    const valid = makeGoogleFlowEntry({
      disabledTags: ["category:video_provider", "domain:image", "capability:full_ref"],
    });
    expect(valid.disabledTags).toEqual([
      "category:video_provider",
      "domain:image",
      "capability:full_ref",
    ]);

    expect(() =>
      makeGoogleFlowEntry({
        disabledTags: ["transport:http_api" as never],
      }),
    ).toThrow(/disabledTags/i);

    expect(() =>
      makeGoogleFlowEntry({
        disabledTags: ["governance:requires_oauth" as never],
      }),
    ).toThrow(/disabledTags/i);

    // Omitting disabledTags keeps serialized schema compact (no default empty array).
    const plain = makeGoogleFlowEntry();
    expect(plain.disabledTags).toBeUndefined();
  });

  it("supports dual-category partial disable and lossless round-trip preserving unrelated disabledTags", () => {
    registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
    const entry = makeGoogleFlowEntry({
      disabledTags: ["category:video_provider"],
    });

    const pools = projectLegacyResourcePools([entry], defaultResourcePluginRegistry);
    expect(pools.imageProviders).toHaveLength(1);
    expect(pools.videoProviders).toHaveLength(1);
    expect(pools.imageProviders[0]?.enabled).toBe(true);
    expect(pools.videoProviders[0]?.enabled).toBe(false);

    const v4 = unifiedResourcesToPluginRegistryConfig({
      schemaVersion: 5,
      mode: "headless_pluggable",
      resources: [entry],
    });
    const roundTripped = pluginRegistryToUnifiedResources(v4);
    expect(roundTripped.resources).toHaveLength(1);
    expect(roundTripped.resources[0]?.enabled).toBe(true);
    expect(roundTripped.resources[0]?.disabledTags).toEqual(["category:video_provider"]);

    // updateUnifiedResourceRegistryFromProjection toggles video back on while keeping domain/capability entries
    const native: UnifiedResourceRegistryFile = {
      schemaVersion: 5,
      mode: "headless_pluggable",
      resources: [
        makeGoogleFlowEntry({
          disabledTags: ["category:video_provider", "capability:full_ref"],
        }),
      ],
    };
    const before = unifiedResourcesToPluginRegistryConfig(native);
    const after = structuredClone(before);
    after.videoProviders[0]!.enabled = true;
    const updated = updateUnifiedResourceRegistryFromProjection(native, before, after);
    expect(updated.resources[0]?.disabledTags).toEqual(["capability:full_ref"]);
  });

  it("filters disabled video modes and disables the video provider when all modes are disabled", () => {
    const partialModes = makeGoogleFlowEntry({
      disabledTags: ["capability:full_ref"],
    });
    const partialPools = projectLegacyResourcePools([partialModes], defaultResourcePluginRegistry);
    expect(partialPools.videoProviders[0]?.enabled).toBe(true);
    expect(partialPools.videoProviders[0]?.modes).toEqual(["t2v", "i2v"]);

    const allModesOff = makeGoogleFlowEntry({
      disabledTags: ["capability:t2v", "capability:i2v", "capability:full_ref"],
    });
    const allOffPools = projectLegacyResourcePools([allModesOff], defaultResourcePluginRegistry);
    expect(allOffPools.videoProviders[0]?.enabled).toBe(false);
    expect(allOffPools.videoProviders[0]?.modes).toEqual(["t2v", "i2v", "full_ref"]);
  });

  it("scopes domain-level disablement without disabling other domains and checks compute tags", () => {
    registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
    const entry = makeGoogleFlowEntry({
      disabledTags: ["domain:image"],
    });

    const imageAll = defaultResourcePluginRegistry.resolveDomainResources(
      [entry],
      IMAGE_DOMAIN_RESOURCES,
    );
    expect(imageAll).toHaveLength(1);
    expect(imageAll[0]?.effectivelyEnabled).toBe(false);
    expect(imageAll[0]?.disabledReason).toContain("domain:image");
    expect(imageAll[0]?.activeTags).not.toContain("domain:image");

    const imageOnlyEnabled = defaultResourcePluginRegistry.resolveDomainResources(
      [entry],
      IMAGE_DOMAIN_RESOURCES,
      { onlyEnabled: true },
    );
    expect(imageOnlyEnabled).toHaveLength(0);

    const videoAll = defaultResourcePluginRegistry.resolveDomainResources(
      [entry],
      VIDEO_DOMAIN_RESOURCES,
    );
    expect(videoAll).toHaveLength(1);
    expect(videoAll[0]?.effectivelyEnabled).toBe(true);

    // loadDomainSliceRegistry propagates domain-level disabledTags into slice pool items
    const tmp = makeTmpDir("af-disabled-slice-");
    const cfgPath = path.join(tmp, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 5,
        mode: "headless_pluggable",
        resources: [entry],
      }),
      "utf8",
    );
    const imgSlice = loadDomainSliceRegistry({
      repoRoot: tmp,
      domain: "image",
      rootConfigPath: cfgPath,
      hydrateContext: false,
    });
    expect(imgSlice.config.pools.imageProviders?.[0]?.enabled).toBe(false);
    const vidSlice = loadDomainSliceRegistry({
      repoRoot: tmp,
      domain: "video",
      rootConfigPath: cfgPath,
      hydrateContext: false,
    });
    expect(vidSlice.config.pools.videoProviders?.[0]?.enabled).toBe(true);

    // evaluateTagEnabledState blocks colab-gpu-t4 when domain:modeling is disabled
    const colab = ResourcePoolEntrySchema.parse({
      id: "colab-gpu-t4",
      name: "Colab T4",
      adapterId: "colab_http_api",
      enabled: true,
      tags: ["domain:modeling", "domain:video", "capability:blender_render"],
      disabledTags: ["domain:modeling"],
      binding: {
        kind: "http_api",
        baseUrlEnv: "COLAB_API_BASE_URL",
        apiKeyEnv: "COLAB_ACCESS_TOKEN",
      },
    });
    const modState = defaultResourcePluginRegistry.evaluateTagEnabledState(
      colab,
      [colab],
      [RESOURCE_CATEGORY_TAGS.compute_backend, "domain:modeling", "capability:blender_render"],
    );
    expect(modState.enabled).toBe(false);
    expect(modState.reason).toContain("domain:modeling");
  });

  it("filters matchesTagQuery(onlyEnabled: true) by activeTags while keeping noneTags on effectiveTags", () => {
    registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
    const entry = makeGoogleFlowEntry({
      disabledTags: ["category:video_provider", "capability:full_ref"],
    });

    expect(
      defaultResourcePluginRegistry.matchesTagQuery(entry, {
        allTags: ["category:image_provider"],
        onlyEnabled: true,
      }),
    ).toBe(true);
    expect(
      defaultResourcePluginRegistry.matchesTagQuery(entry, {
        allTags: ["category:video_provider"],
        onlyEnabled: true,
      }),
    ).toBe(false);
    expect(
      defaultResourcePluginRegistry.matchesTagQuery(entry, {
        allTags: ["capability:full_ref"],
        onlyEnabled: true,
      }),
    ).toBe(false);
    expect(
      defaultResourcePluginRegistry.matchesTagQuery(entry, {
        allTags: ["category:video_provider"],
        onlyEnabled: false,
      }),
    ).toBe(true);
    expect(
      defaultResourcePluginRegistry.matchesTagQuery(entry, {
        noneTags: ["category:video_provider"],
        onlyEnabled: true,
      }),
    ).toBe(false);
  });

  it("throws ResourceDisabledError in invokeEntry when requiredTags includes a disabled tag", async () => {
    registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
    const entry = makeGoogleFlowEntry({
      disabledTags: ["category:video_provider"],
    });

    await expect(
      defaultResourcePluginRegistry.invokeEntry(entry, [entry], {
        action: "generate_video",
        requiredTags: ["category:video_provider"],
      }),
    ).rejects.toThrow(ResourceDisabledError);
  });

  it("enforces Option B id#tag approval diffs and emits zero spurious diffs when master enabled is false", () => {
    registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
    const baseEnabled: UnifiedResourceRegistryFile = {
      schemaVersion: 5,
      mode: "headless_pluggable",
      resources: [makeGoogleFlowEntry({ enabled: true })],
    };
    const disableVideo: UnifiedResourceRegistryFile = {
      schemaVersion: 5,
      mode: "headless_pluggable",
      resources: [
        makeGoogleFlowEntry({ enabled: true, disabledTags: ["category:video_provider"] }),
      ],
    };

    const disableDiff = detectUnifiedResourceEnableChanges(baseEnabled, disableVideo);
    expect(disableDiff).toEqual([
      {
        category: "video_provider",
        id: "google-flow#category:video_provider",
        action: "toggled",
        previousEnabled: true,
        requestedEnabled: false,
      },
    ]);

    const reenableDiff = detectUnifiedResourceEnableChanges(disableVideo, baseEnabled);
    expect(reenableDiff).toEqual([
      {
        category: "video_provider",
        id: "google-flow#category:video_provider",
        action: "toggled",
        previousEnabled: false,
        requestedEnabled: true,
      },
    ]);

    // Master switch off: changing disabledTags causes no spurious diffs
    const baseOff: UnifiedResourceRegistryFile = {
      schemaVersion: 5,
      mode: "headless_pluggable",
      resources: [makeGoogleFlowEntry({ enabled: false })],
    };
    const offWithDisabledTag: UnifiedResourceRegistryFile = {
      schemaVersion: 5,
      mode: "headless_pluggable",
      resources: [
        makeGoogleFlowEntry({ enabled: false, disabledTags: ["category:video_provider"] }),
      ],
    };
    expect(detectUnifiedResourceEnableChanges(baseOff, offWithDisabledTag)).toEqual([]);

    // saveUnifiedResourceRegistry blocks unapproved tag toggle and audits approved one
    const tmp = makeTmpDir("af-disabled-audit-");
    const cfgPath = path.join(tmp, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
    fs.writeFileSync(cfgPath, JSON.stringify(baseEnabled, null, 2), "utf8");

    expect(() =>
      saveUnifiedResourceRegistry({
        repoRoot: tmp,
        configPath: cfgPath,
        nextUnified: disableVideo,
        auditDir: tmp,
      }),
    ).toThrow(ResourceEnableApprovalError);

    saveUnifiedResourceRegistry({
      repoRoot: tmp,
      configPath: cfgPath,
      nextUnified: disableVideo,
      userApprovedEnableToggle: true,
      approvalNote: "Disable video tag on google-flow",
      auditDir: tmp,
    });
    const audit = fs.readFileSync(path.join(tmp, "registry-audit.jsonl"), "utf8");
    expect(audit).toContain("google-flow#category:video_provider");
  });

  it("merges local disabledTags overrides and allows [] to clear base disabledTags", () => {
    const base: UnifiedResourceRegistryFile = {
      schemaVersion: 5,
      mode: "headless_pluggable",
      resources: [makeGoogleFlowEntry({ disabledTags: ["category:video_provider"] })],
    };
    const overrideClear = mergeUnifiedResourceRegistries(base, {
      resources: [{ id: "google-flow", disabledTags: [] }],
    });
    expect(overrideClear.resources[0]?.disabledTags).toBeUndefined();

    const overrideReplace = mergeUnifiedResourceRegistries(base, {
      resources: [{ id: "google-flow", disabledTags: ["capability:full_ref"] }],
    });
    expect(overrideReplace.resources[0]?.disabledTags).toEqual(["capability:full_ref"]);

    const overridePreserve = mergeUnifiedResourceRegistries(base, {
      resources: [{ id: "google-flow", notes: "updated note" }],
    });
    expect(overridePreserve.resources[0]?.disabledTags).toEqual(["category:video_provider"]);
  });

  it("reports partial and full disabledTags accurately in runPreflightCheck", async () => {
    registerBuiltinResourceAdapters(defaultResourcePluginRegistry);
    const prevBase = process.env.FLOW2API_BASE_URL;
    const prevKey = process.env.FLOW2API_API_KEY;
    process.env.FLOW2API_BASE_URL = "http://127.0.0.1:9999/v1beta";
    process.env.FLOW2API_API_KEY = "sk-test-preflight-placeholder";
    try {
      const tmp = makeTmpDir("af-disabled-preflight-");
      const cfgPath = path.join(tmp, "resources/registry/agentforge.resources.json");
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });

      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          schemaVersion: 5,
          mode: "headless_pluggable",
          resources: [makeGoogleFlowEntry({ disabledTags: ["category:video_provider"] })],
        }),
        "utf8",
      );
      const partial = await runPreflightCheck({
        repoRoot: repoRoot,
        pluginsConfigPath: cfgPath,
        targets: ["google-flow"],
      });
      const partialResult = partial.results.find((r) => r.target === "google-flow");
      expect(partialResult?.status).toBe("ready");
      expect(partialResult?.detail).toContain("disabledTags: category:video_provider");

      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          schemaVersion: 5,
          mode: "headless_pluggable",
          resources: [
            makeGoogleFlowEntry({
              disabledTags: ["category:image_provider", "category:video_provider"],
            }),
          ],
        }),
        "utf8",
      );
      const bothOff = await runPreflightCheck({
        repoRoot: repoRoot,
        pluginsConfigPath: cfgPath,
        targets: ["google-flow"],
      });
      const bothOffResult = bothOff.results.find((r) => r.target === "google-flow");
      expect(bothOffResult?.status).toBe("disabled");
      expect(bothOffResult?.detail).toContain("disabledTags");
    } finally {
      if (prevBase === undefined) delete process.env.FLOW2API_BASE_URL;
      else process.env.FLOW2API_BASE_URL = prevBase;
      if (prevKey === undefined) delete process.env.FLOW2API_API_KEY;
      else process.env.FLOW2API_API_KEY = prevKey;
    }
  });
});
