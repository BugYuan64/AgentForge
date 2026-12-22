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

export interface RuntimeAssetPackRef {
  id: string;
  name: string;
  enabled: boolean;
  source: "builtin_presets" | "builtin_library" | "external_pack";
  rootPath: string;
  categories: string[];
  priority: number;
  licenseNote?: string;
  notes: string;
}

export interface RuntimePromptPackRef {
  id: string;
  name: string;
  enabled: boolean;
  source: "builtin_prompt_pack" | "external_pack";
  rootPath: string;
  category: "style_pack" | "cinematic_motion" | "static_visual" | "directing_grammar" | "mixed";
  subdomain?: "video_code" | "video_diffusion" | "hybrid";
  priority: number;
  licenseNote?: string;
  tags: string[];
  notes: string;
}

export class ResourceDisabledError extends Error {
  readonly code = "RESOURCE_DISABLED" as const;

  constructor(
    readonly category: string,
    readonly resourceId: string,
    detail?: string,
  ) {
    super(
      detail ??
        `Resource '${category}.${resourceId}' is disabled (enabled=false) by user configuration. Ask the user for explicit approval before enabling it.`,
    );
    this.name = "ResourceDisabledError";
  }
}

export class PlatformConfigContext {
  private readonly activeTools = new Map<string, RuntimeToolSlot>();
  private readonly disabledTools = new Set<string>();
  private readonly disabledSkills = new Set<string>();
  private activeAssetPacks?: { repoRoot: string; packs: RuntimeAssetPackRef[] };
  private activePromptPacks?: { repoRoot: string; packs: RuntimePromptPackRef[] };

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
      packs: packs.map((pack) => ({ ...pack, categories: [...pack.categories] })),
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

  setActivePromptPacks(repoRoot: string, packs: readonly RuntimePromptPackRef[]): void {
    this.activePromptPacks = {
      repoRoot: path.resolve(repoRoot),
      packs: packs.map((pack) => ({ ...pack, tags: [...pack.tags] })),
    };
  }

  getActivePromptPacks(repoRoot?: string): RuntimePromptPackRef[] | undefined {
    if (repoRoot && path.resolve(repoRoot) !== this.activePromptPacks?.repoRoot) return undefined;
    return this.activePromptPacks?.packs;
  }

  resetActivePromptPacks(repoRoot?: string): void {
    if (!repoRoot || path.resolve(repoRoot) === this.activePromptPacks?.repoRoot) {
      this.activePromptPacks = undefined;
    }
  }

  reset(): void {
    this.activeTools.clear();
    this.disabledTools.clear();
    this.disabledSkills.clear();
    this.resetActiveAssetPacks();
    this.resetActivePromptPacks();
  }
}

export function createPlatformConfigContext(): PlatformConfigContext {
  return new PlatformConfigContext();
}

export const defaultPlatformConfigContext = createPlatformConfigContext();

export const isToolDisabled = defaultPlatformConfigContext.isToolDisabled.bind(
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
export const getActivePromptPacks = defaultPlatformConfigContext.getActivePromptPacks.bind(
  defaultPlatformConfigContext,
);
export const resetActivePromptPacks = defaultPlatformConfigContext.resetActivePromptPacks.bind(
  defaultPlatformConfigContext,
);
