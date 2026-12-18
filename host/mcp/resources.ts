import { COMPONENT_CATALOG, TEMPLATE_PRESETS } from "../../video/contracts/index.js";
import { listAvailableTtsVoices } from "../../video/core/audio.js";
import { loadPresets, presetInventory, presetSources } from "../../video/core/presetCatalog.js";
import { readResourceLibraryCatalog } from "../../video/core/resourceLibrary.js";
import { getAllowedToolsForSession } from "../../video/mcp/policy.js";
import { ANIMATION_PRIMITIVES_CATALOG } from "../../video/remotion/primitives/index.js";
import { type HostMcpContext, jsonText } from "./context.js";

export function registerHostResources(host: HostMcpContext): void {
  const {
    server,
    role,
    effectiveToolset,
    boundProjectId,
    boundShotId,
    repoRoot,
    getRegistry,
    getRegistryConfig,
  } = host;

  const resourceLoaders: Record<string, () => unknown> = {
    templates: () => TEMPLATE_PRESETS,
    components: () => COMPONENT_CATALOG,
    primitives: () => ANIMATION_PRIMITIVES_CATALOG,
    skills: () => {
      const snapshot = getRegistry();
      const probeById = new Map(
        snapshot.probes.filter((p) => p.category === "skills").map((p) => [p.id, p]),
      );
      return {
        schemaVersion: 1,
        skills: snapshot.config.skills.map((skill) => ({
          id: skill.id,
          name: skill.name,
          enabled: skill.enabled,
          available: probeById.get(skill.id)?.available ?? false,
          source: skill.source,
          tags: skill.tags,
          description: skill.description,
        })),
      };
    },
    "asset-packs": () => {
      const snapshot = getRegistry();
      const probeById = new Map(
        snapshot.probes.filter((p) => p.category === "assetPacks").map((p) => [p.id, p]),
      );
      return {
        schemaVersion: 1,
        assetPacks: snapshot.config.assetPacks.map((pack) => ({
          ...pack,
          probe: probeById.get(pack.id),
        })),
        inventory: presetInventory(repoRoot, { assetPacks: snapshot.config.assetPacks }),
      };
    },
    "production-presets": () =>
      presetInventory(repoRoot, { assetPacks: getRegistryConfig().config.assetPacks }),
    ...Object.fromEntries(
      presetSources.map((source) => [
        `${source}-presets`,
        () => ({
          schemaVersion: 1,
          source,
          assets: loadPresets(repoRoot, source, {
            assetPacks: getRegistryConfig().config.assetPacks,
          }),
        }),
      ]),
    ),
    "resource-library": () =>
      readResourceLibraryCatalog(repoRoot, getRegistryConfig().config.assetPacks),
    "tts-voices": () => listAvailableTtsVoices(getRegistryConfig().config),
    policy: () => ({
      role,
      toolset: effectiveToolset,
      allowedTools: getAllowedToolsForSession(role, effectiveToolset),
      boundProjectId,
      boundShotId,
    }),
  };

  for (const [name, loadData] of Object.entries(resourceLoaders)) {
    const uri = `videocreator://${name}`;
    const mimeType = "application/json";
    server.registerResource(name, uri, { mimeType }, (requestedUri) => ({
      contents: [{ uri: requestedUri.href, mimeType, text: jsonText(loadData()) }],
    }));
  }
}
