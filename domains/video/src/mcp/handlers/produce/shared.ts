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
