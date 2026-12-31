import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
  type ToolProbeReport,
} from "../../../../platform/plugins/toolDriver.js";
import {
  type MatteCutoutCompatProfile as SharedMatteCutoutCompatProfile,
  matteCutoutToolDriver as sharedMatteCutoutToolDriver,
} from "../../../../resources/src/drivers/matteCutoutDriver.js";

export { resolveMatteCutoutScriptPath } from "../../../../resources/src/drivers/matteCutoutDriver.js";

export interface MatteCutoutCompatProfile extends SharedMatteCutoutCompatProfile {
  transport: "local_binary";
  capabilities: string[];
}

function buildMatteCutoutCompatProfile(
  probe: ToolProbeReport<SharedMatteCutoutCompatProfile>,
): MatteCutoutCompatProfile {
  return {
    ...probe.compat,
    transport: "local_binary",
    version: probe.version,
    capabilities: probe.available ? ["extract_layers"] : [],
  };
}

export const matteCutoutToolDriver = {
  ...sharedMatteCutoutToolDriver,
  workerSkillRefs: [
    { skillId: "image-precision-render" },
    ...(sharedMatteCutoutToolDriver.workerSkillRefs ?? []),
  ],
  async probe(slot, ctx) {
    const probe = await sharedMatteCutoutToolDriver.probe(slot, ctx);
    return { ...probe, compat: buildMatteCutoutCompatProfile(probe) };
  },
  getCompatProfile: buildMatteCutoutCompatProfile,
} satisfies ToolDriverPlugin<MatteCutoutCompatProfile>;

defaultToolDriverRegistry.register(matteCutoutToolDriver, { replace: true });
