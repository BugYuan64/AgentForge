import {
  defaultToolDriverRegistry,
  type ToolDriverPlugin,
  type ToolProbeReport,
} from "../../../../platform/plugins/toolDriver.js";
import {
  type ImageMagickCompatProfile as SharedImageMagickCompatProfile,
  imagemagickToolDriver as sharedImageMagickToolDriver,
} from "../../../../resources/src/drivers/imagemagickDriver.js";

export interface ImageMagickCompatProfile extends SharedImageMagickCompatProfile {
  transport: "local_binary";
  capabilities: string[];
}

function buildImageMagickCompatProfile(
  probe: ToolProbeReport<SharedImageMagickCompatProfile>,
): ImageMagickCompatProfile {
  return {
    transport: "local_binary",
    version: probe.version,
    capabilities: probe.available ? ["crop_resize", "cli"] : [],
    isMagick7: probe.compat?.isMagick7 ?? /^7./.test(probe.version ?? ""),
  };
}

export const imagemagickToolDriver = {
  ...sharedImageMagickToolDriver,
  workerSkillRefs: [{ skillId: "image-precision-render" }],
  async probe(slot, ctx) {
    const probe = await sharedImageMagickToolDriver.probe(slot, ctx);
    return { ...probe, compat: buildImageMagickCompatProfile(probe) };
  },
  getCompatProfile: buildImageMagickCompatProfile,
} satisfies ToolDriverPlugin<ImageMagickCompatProfile>;

defaultToolDriverRegistry.register(imagemagickToolDriver, { replace: true });
