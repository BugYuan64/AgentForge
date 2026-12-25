import {
  type WorkerRoleSlotDescriptor,
  WorkerRoleSlotDescriptorSchema,
} from "../../contracts/expertSlots.js";

/**
 * The microkernel intentionally registers zero domain-specific worker slots.
 * Each domain (`image`, `video`, `modeling`, `game`) registers its own slots at boot
 * via `defaultWorkerPoolRolePort.registerSlot(...)` in `domains/<domain>/src/roleProfiles.ts`.
 */
export const BUILTIN_WORKER_ROLE_SLOTS: readonly WorkerRoleSlotDescriptor[] = [];

/**
 * Open, domain-registrable registry for parallel worker role slots.
 * Domains register their own worker slots (e.g. `game_script_coder`, `game_scene_coder`,
 * `image_template_coder`) at boot without modifying `platform/`.
 */
export class WorkerRoleSlotRegistry {
  private readonly slots = new Map<string, WorkerRoleSlotDescriptor>();

  constructor(initial: readonly WorkerRoleSlotDescriptor[] = []) {
    for (const desc of initial) {
      this.register(desc);
    }
  }

  register(
    descriptor: WorkerRoleSlotDescriptor,
    options: { replace?: boolean } = {},
  ): WorkerRoleSlotDescriptor {
    const parsed = WorkerRoleSlotDescriptorSchema.parse(descriptor);
    if (parsed.role === "director" || parsed.role === "visual_reviewer") {
      throw new Error(
        `Role '${parsed.role}' is a reserved single-instance platform expert role and cannot be registered as a parallel worker slot.`,
      );
    }
    if (!options.replace && this.slots.has(parsed.role)) {
      throw new Error(`Worker role slot '${parsed.role}' is already registered.`);
    }
    this.slots.set(parsed.role, parsed);
    return parsed;
  }

  get(role: string): WorkerRoleSlotDescriptor | undefined {
    const found = this.slots.get(role);
    return found ? structuredClone(found) : undefined;
  }

  has(role: string): boolean {
    return this.slots.has(role);
  }

  list(domain?: WorkerRoleSlotDescriptor["domain"]): WorkerRoleSlotDescriptor[] {
    return [...this.slots.values()]
      .filter((entry) => !domain || entry.domain === domain)
      .map((entry) => structuredClone(entry));
  }

  listRoleIds(domain?: WorkerRoleSlotDescriptor["domain"]): string[] {
    return this.list(domain).map((entry) => entry.role);
  }
}

export const defaultWorkerRoleSlotRegistry = new WorkerRoleSlotRegistry(BUILTIN_WORKER_ROLE_SLOTS);

export function collectWorkerSlotIds(
  configSlots?: Readonly<Record<string, unknown>>,
  legacySlots?: Readonly<Record<string, unknown>>,
  slotRegistry: WorkerRoleSlotRegistry = defaultWorkerRoleSlotRegistry,
): string[] {
  const ids = new Set<string>(slotRegistry.listRoleIds());
  for (const source of [configSlots, legacySlots]) {
    if (!source) continue;
    for (const key of Object.keys(source)) {
      if (key === "director" || key === "visual_reviewer") continue;
      if (source[key] !== undefined) ids.add(key);
    }
  }
  return [...ids];
}
