import type { AdapterToolProbe } from "../../../../platform/contracts/index.js";

/**
 * Future generative 3D sub-domain contract (`modeling-gen/`).
 *
 * Intentionally follows `adapt-before-pooling`: NO empty `modelGenProviders` pool is added
 * to `resources/registry/agentforge.resources.json` until a concrete, adapted text/image-to-3D
 * provider is wired behind Option B (`enabled: false` by default).
 */
export type ModelGenMode = "text_to_3d" | "image_to_3d" | "multiview_to_3d";
export type ModelGenStage = "draft" | "final";

export interface ModelGenRequest {
  projectId: string;
  jobId: string;
  mode: ModelGenMode;
  stage: ModelGenStage;
  prompt: string;
  referenceImagePaths?: string[];
  targetPolycount?: number;
  seed?: number;
  outputGlbPath: string;
  sourceDraftJobId?: string;
  signal?: AbortSignal;
}

export interface ModelGenResult {
  ok: boolean;
  providerJobId?: string;
  outputGlbPath?: string;
  texturePaths?: string[];
  logs?: string;
  error?: string;
  retryable?: boolean;
}

export interface ModelGenProviderModule {
  readonly providerId: string;
  readonly toolId?: string;
  readonly name: string;
  readonly description: string;
  readonly supportedModes: readonly ModelGenMode[];
  readonly supportsDraftToFinal: boolean;
  probeTools(ctx: { repoRoot: string }): AdapterToolProbe[];
  generate(req: ModelGenRequest): Promise<ModelGenResult>;
}
