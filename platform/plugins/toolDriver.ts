import { isToolDisabled, ResourceDisabledError } from "../config/runtimeContext.js";
import { type ResourcePoolKey, registerAdaptedToolId } from "../contracts/pluginRegistry.js";

export type ToolDriverPoolKey = ResourcePoolKey | "computeBackends";

export interface ToolDriverSkillRef {
  skillId: string;
  referencePath?: string;
}

export interface ToolDriverSlotConfig {
  id: string;
  enabled?: boolean;
  command?: string;
  args?: string[];
  transport?: "stdio" | "http";
  url?: string;
  env?: Record<string, string>;
  passEnv?: string[];
  config?: Record<string, unknown>;
  probeArgs?: string[];
  timeoutSec?: number;
  notes?: string;
}

export interface ToolProbeContext {
  repoRoot: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export type ToolProbeStatus = "ready" | "degraded" | "blocked" | "disabled" | "unimplemented_slot";

export interface ToolProbeReport<TCompat = Record<string, unknown>> {
  toolId: string;
  available: boolean;
  status: ToolProbeStatus;
  resolvedPath?: string;
  version?: string;
  compat?: TCompat;
  detail: string;
  fallbackHint?: string;
}

export interface ToolInvokeRequest {
  action: string;
  args?: Record<string, unknown>;
  cwd?: string;
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  requiredTags?: readonly string[];
}

export interface ToolInvokeResult {
  ok: boolean;
  data?: Record<string, unknown>;
  stdout?: string;
  stderr?: string;
  exitCode?: number | null;
  outputPaths?: string[];
  error?: string;
}

export interface ToolVerifyInput {
  repoRoot?: string;
  filePath?: string;
  sourceCode?: string;
  artifactPaths?: string[];
  logs?: string;
  options?: Record<string, unknown>;
}

export interface ToolVerifyResult {
  ok: boolean;
  verifierEngine?: string;
  blockingIssues: string[];
  warnings: string[];
  metrics?: Record<string, unknown>;
  raw?: unknown;
}

export interface StructuredPluginError {
  code: string;
  message: string;
  hint?: string;
  providerId?: string;
  retryAfterSec?: number;
  statusCode?: number;
}

/**
 * Layer 2A 5-element self-contained resource tool driver contract:
 * 1) probe (path resolution, health check, version fingerprint)
 * 2) invoke (safe transport / subprocess / companion MCP execution)
 * 3) getCompatProfile (version-specific compatibility shims)
 * 4) verifyArtifact (deterministic static/output validator)
 * 5) workerSkillRefs (concise pitfall skill cards injected on demand into worker bundles)
 */
export interface ToolDriverPlugin<TCompat = Record<string, unknown>> {
  readonly id: string;
  readonly pool: ToolDriverPoolKey;
  readonly licenseBoundary?: "external_gpl_process" | "standard";
  readonly workerSkillRefs?: ReadonlyArray<ToolDriverSkillRef>;

  probe(
    slot: ToolDriverSlotConfig | undefined,
    ctx: ToolProbeContext,
  ): Promise<ToolProbeReport<TCompat>> | ToolProbeReport<TCompat>;

  invoke?(
    slot: ToolDriverSlotConfig | undefined,
    req: ToolInvokeRequest,
  ): Promise<ToolInvokeResult>;

  getCompatProfile?(probe: ToolProbeReport<TCompat>): TCompat;

  verifyArtifact?(input: ToolVerifyInput): Promise<ToolVerifyResult> | ToolVerifyResult;

  classifyError?(error: unknown): StructuredPluginError | null;
}

export class ToolDriverRegistry {
  private readonly drivers = new Map<string, ToolDriverPlugin>();

  register<TCompat = Record<string, unknown>>(
    driver: ToolDriverPlugin<TCompat>,
    options: { replace?: boolean } = {},
  ): ToolDriverPlugin<TCompat> {
    if (!options.replace && this.drivers.has(driver.id)) {
      throw new Error(`ToolDriverPlugin '${driver.id}' is already registered.`);
    }
    this.drivers.set(driver.id, driver as unknown as ToolDriverPlugin);
    registerAdaptedToolId(driver.id);
    return driver;
  }

  get<TCompat = Record<string, unknown>>(id: string): ToolDriverPlugin<TCompat> | undefined {
    return this.drivers.get(id) as ToolDriverPlugin<TCompat> | undefined;
  }

  has(id: string): boolean {
    return this.drivers.has(id);
  }

  list(): ToolDriverPlugin[] {
    return [...this.drivers.values()];
  }

  listByPool(pool: ToolDriverPoolKey): ToolDriverPlugin[] {
    return this.list().filter((driver) => driver.pool === pool);
  }

  async probe<TCompat = Record<string, unknown>>(
    id: string,
    slot: ToolDriverSlotConfig | undefined,
    ctx: ToolProbeContext,
  ): Promise<ToolProbeReport<TCompat>> {
    const driver = this.get<TCompat>(id);
    if (!driver) {
      return {
        toolId: id,
        available: false,
        status: "unimplemented_slot",
        detail: `No ToolDriverPlugin registered for '${id}'.`,
      };
    }
    if (slot?.enabled === false || isToolDisabled(id)) {
      return {
        toolId: id,
        available: false,
        status: "disabled",
        detail: `Tool '${id}' is disabled in the plugin registry (enabled: false).`,
      };
    }
    const report = await driver.probe(slot, ctx);
    if (report.compat === undefined && driver.getCompatProfile) {
      return { ...report, compat: driver.getCompatProfile(report) };
    }
    return report;
  }

  async invoke(
    id: string,
    slot: ToolDriverSlotConfig | undefined,
    req: ToolInvokeRequest,
  ): Promise<ToolInvokeResult> {
    const driver = this.get(id);
    if (!driver) {
      throw new Error(`No ToolDriverPlugin registered for '${id}'.`);
    }
    if (slot?.enabled === false || isToolDisabled(id)) {
      throw new ResourceDisabledError(driver.pool, id);
    }
    if (!driver.invoke) {
      throw new Error(`ToolDriverPlugin '${id}' does not expose invoke().`);
    }
    return driver.invoke(slot, req);
  }

  collectWorkerSkillRefs(toolIds: readonly string[]): {
    skillIds: string[];
    referenceHints: Array<{ toolId: string; skillId: string; referencePath?: string }>;
  } {
    const skillIds: string[] = [];
    const seenSkills = new Set<string>();
    const referenceHints: Array<{ toolId: string; skillId: string; referencePath?: string }> = [];
    const seenRefs = new Set<string>();
    for (const toolId of toolIds) {
      const driver = this.drivers.get(toolId);
      if (!driver?.workerSkillRefs?.length) continue;
      for (const ref of driver.workerSkillRefs) {
        if (!seenSkills.has(ref.skillId)) {
          seenSkills.add(ref.skillId);
          skillIds.push(ref.skillId);
        }
        const refKey = `${toolId}:${ref.skillId}:${ref.referencePath ?? ""}`;
        if (!seenRefs.has(refKey)) {
          seenRefs.add(refKey);
          referenceHints.push({
            toolId,
            skillId: ref.skillId,
            ...(ref.referencePath ? { referencePath: ref.referencePath } : {}),
          });
        }
      }
    }
    return { skillIds, referenceHints };
  }
}

export const defaultToolDriverRegistry = new ToolDriverRegistry();
