import { resolveDomainOutputRoot } from "../../../../../../platform/core/projectRoots.js";
import type { PlatformStore } from "../../../../../../platform/core/store.js";
import type { PluginRegistryConfig } from "../../../shared/contracts/index.js";
import type { VideoWorkspace } from "../../../shared/workspace.js";
import type { VideoDomainAdapter } from "../../../video-code/videoAdapter.js";
import type { VideoDiffusionDomainAdapter } from "../../../video-diffusion/videoDiffusionAdapter.js";
import type { VideoGenProviderRegistry } from "../../../video-diffusion/videoGenRegistry.js";

export interface MediaProduceHandlerContext {
  repoRoot: string;
  dataRoot: string;
  workspace: VideoWorkspace;
  store: PlatformStore;
  videoAdapter: VideoDomainAdapter;
  diffusionAdapter: VideoDiffusionDomainAdapter;
  providerRegistry?: VideoGenProviderRegistry;
  readLegacyConfig: () => PluginRegistryConfig;
  activeDiffusionControllers: Map<string, AbortController>;
}

export function resolveDiffusionOutDir(
  ctx: MediaProduceHandlerContext,
  projectId: string,
  args: Record<string, unknown>,
  toolName: string,
): string {
  const registeredProjectDir =
    projectId && ctx.workspace.projectExists(projectId)
      ? ctx.workspace.getProjectPaths(projectId).projectDir
      : undefined;
  return resolveDomainOutputRoot({
    dataRoot: ctx.dataRoot,
    repoRoot: ctx.repoRoot,
    toolName,
    projectDir: typeof args.projectDir === "string" ? args.projectDir : undefined,
    outputDir: typeof args.outputDir === "string" ? args.outputDir : undefined,
    registeredProjectDir,
    subDir: "diffusion",
  }).rootDir;
}
