import fs from "node:fs";
import path from "node:path";
import { findBrowserExecutable, resolveCommandOnPath } from "./envCheck.js";

export interface RuntimeToolSlot {
  id: string;
  enabled: boolean;
  category?: string;
  command?: string;
  args?: string[];
  defaultVoice?: string;
  voices?: string[];
  baseUrlEnv?: string;
  apiKeyEnv?: string;
  modelEnv?: string;
  voiceEnv?: string;
  responseFormat?: string;
  supportsInstructions?: boolean;
}

export type RuntimeComputeSlot = {
  id: string;
  enabled: boolean;
  adapterId?: string;
  supportedModes?: string[];
  supportedMountKinds?: string[];
};

export interface RuntimeAssetPackRef {
  id: string;
  name: string;
  enabled: boolean;
  source: "builtin_presets" | "builtin_library" | "external_pack";
  rootPath: string;
  categories: string[];
  priority: number;
  tags?: string[];
  licenseNote?: string;
  notes: string;
}

export interface ApprovalCandidate {
  category: string;
  id: string;
  reason?: string;
}

export interface AttemptedEnabledResource {
  id: string;
  error: string;
}

export function buildApprovalRequiredHint(
  category: string,
  approvalCandidates: readonly ApprovalCandidate[] = [],
): string {
  if (approvalCandidates.length === 0) {
    return `No enabled '${category}' resource is available and no disabled candidate was found. Do not invoke disabled resources automatically; ask the user how to proceed or configure an enabled resource.`;
  }
  const ids = approvalCandidates.map((item) => `${item.category}.${item.id}`).join(", ");
  return `Never use disabled resources automatically. Ask the user for explicit permission to enable one of [${ids}] before retrying with configure(userApprovedEnableToggle=true, approvalNote=...).`;
}

export class ResourceDisabledError extends Error {
  readonly code = "RESOURCE_DISABLED" as const;

  constructor(
    readonly category: string,
    readonly resourceId: string,
    detail?: string,
    readonly approvalCandidates?: ApprovalCandidate[],
  ) {
    super(
      detail ??
        `Resource '${category}.${resourceId}' is disabled (enabled=false) by user configuration. Ask the user for explicit approval before enabling it.`,
    );
    this.name = "ResourceDisabledError";
  }
}

export class ResourceFallbackExhaustedError extends Error {
  readonly code = "ENABLED_RESOURCE_EXHAUSTED" as const;

  constructor(
    readonly category: string,
    readonly attemptedEnabled: AttemptedEnabledResource[],
    readonly approvalCandidates: ApprovalCandidate[] = [],
    detail?: string,
  ) {
    const attemptedSummary = attemptedEnabled.length
      ? attemptedEnabled.map((a) => `${a.id}: ${a.error}`).join("; ")
      : "none enabled";
    const candidateHint = buildApprovalRequiredHint(category, approvalCandidates);
    super(
      detail ??
        `All enabled '${category}' resources failed or were unavailable (${attemptedSummary}). ${candidateHint}`,
    );
    this.name = "ResourceFallbackExhaustedError";
  }
}

export class PlatformConfigContext {
  private readonly activeTools = new Map<string, RuntimeToolSlot>();
  private readonly disabledTools = new Set<string>();
  private readonly activeCompute = new Map<string, RuntimeComputeSlot>();
  private readonly disabledCompute = new Set<string>();
  private readonly disabledSkills = new Set<string>();
  private activeAssetPacks?: { repoRoot: string; packs: RuntimeAssetPackRef[] };

  setConfiguredTools(tools: readonly RuntimeToolSlot[]): void {
    this.activeTools.clear();
    this.disabledTools.clear();
    for (const tool of tools) {
      if (tool.enabled) {
        this.activeTools.set(tool.id, structuredClone(tool));
      } else {
        this.disabledTools.add(tool.id);
      }
    }
  }

  setActiveTools(tools: readonly RuntimeToolSlot[]): void {
    this.setConfiguredTools(tools);
  }

  isToolDisabled(id: string): boolean {
    return this.disabledTools.has(id);
  }

  setConfiguredCompute(items: readonly RuntimeComputeSlot[]): void {
    this.activeCompute.clear();
    this.disabledCompute.clear();
    for (const item of items) {
      if (item.enabled) {
        this.activeCompute.set(item.id, structuredClone(item));
      } else {
        this.disabledCompute.add(item.id);
      }
    }
  }

  isComputeDisabled(id: string): boolean {
    return this.disabledCompute.has(id);
  }

  getActiveComputeConfig(id: string): RuntimeComputeSlot | undefined {
    if (this.disabledCompute.has(id)) return undefined;
    return this.activeCompute.get(id);
  }

  setDisabledSkills(skillIds: readonly string[]): void {
    this.disabledSkills.clear();
    for (const id of skillIds) {
      const trimmed = id.trim();
      if (trimmed) this.disabledSkills.add(trimmed);
    }
  }

  isSkillDisabled(id: string): boolean {
    return this.disabledSkills.has(id.trim());
  }

  listDisabledSkills(): string[] {
    return [...this.disabledSkills];
  }

  getActiveToolConfig(id: string): RuntimeToolSlot | undefined {
    if (this.disabledTools.has(id)) return undefined;
    return this.activeTools.get(id);
  }

  resolveRuntimeToolCommand(id: string, fallbackCommand: string): string {
    if (this.disabledTools.has(id)) {
      throw new ResourceDisabledError("tools", id);
    }
    const configured = this.activeTools.get(id)?.command?.trim();
    if (!configured) return fallbackCommand;

    const available = path.isAbsolute(configured)
      ? fs.statSync(configured, { throwIfNoEntry: false })?.isFile()
      : resolveCommandOnPath(configured);
    return available ? configured : fallbackCommand;
  }

  resolveConfiguredBrowserExecutable(): string | undefined {
    if (this.disabledTools.has("chromium")) {
      throw new ResourceDisabledError("browserCapture", "chromium");
    }
    return this.resolveRuntimeToolCommand("chromium", "") || findBrowserExecutable();
  }

  setActiveAssetPacks(repoRoot: string, packs: readonly RuntimeAssetPackRef[]): void {
    this.activeAssetPacks = {
      repoRoot: path.resolve(repoRoot),
      packs: packs.map((pack) => ({
        ...pack,
        categories: [...pack.categories],
        ...(pack.tags ? { tags: [...pack.tags] } : {}),
      })),
    };
  }

  getActiveAssetPacks(repoRoot?: string): RuntimeAssetPackRef[] | undefined {
    if (repoRoot && path.resolve(repoRoot) !== this.activeAssetPacks?.repoRoot) return undefined;
    return this.activeAssetPacks?.packs;
  }

  resetActiveAssetPacks(repoRoot?: string): void {
    if (!repoRoot || path.resolve(repoRoot) === this.activeAssetPacks?.repoRoot) {
      this.activeAssetPacks = undefined;
    }
  }

  reset(): void {
    this.activeTools.clear();
    this.disabledTools.clear();
    this.activeCompute.clear();
    this.disabledCompute.clear();
    this.disabledSkills.clear();
    this.resetActiveAssetPacks();
  }
}

export function createPlatformConfigContext(): PlatformConfigContext {
  return new PlatformConfigContext();
}

export const defaultPlatformConfigContext = createPlatformConfigContext();

export const isToolDisabled = defaultPlatformConfigContext.isToolDisabled.bind(
  defaultPlatformConfigContext,
);
export const isComputeDisabled = defaultPlatformConfigContext.isComputeDisabled.bind(
  defaultPlatformConfigContext,
);
export const isSkillDisabled = defaultPlatformConfigContext.isSkillDisabled.bind(
  defaultPlatformConfigContext,
);
export const listDisabledSkills = defaultPlatformConfigContext.listDisabledSkills.bind(
  defaultPlatformConfigContext,
);

export const getActiveToolConfig = defaultPlatformConfigContext.getActiveToolConfig.bind(
  defaultPlatformConfigContext,
);
export const resolveRuntimeToolCommand =
  defaultPlatformConfigContext.resolveRuntimeToolCommand.bind(defaultPlatformConfigContext);
export const resolveConfiguredBrowserExecutable =
  defaultPlatformConfigContext.resolveConfiguredBrowserExecutable.bind(
    defaultPlatformConfigContext,
  );
export const getActiveAssetPacks = defaultPlatformConfigContext.getActiveAssetPacks.bind(
  defaultPlatformConfigContext,
);
export const resetActiveAssetPacks = defaultPlatformConfigContext.resetActiveAssetPacks.bind(
  defaultPlatformConfigContext,
);
