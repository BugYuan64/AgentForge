import { describe, expect, it } from "vitest";
import { gameResourceSets } from "../../adapters/game/gameProviders.js";
import {
  modelingGenerateProviderFromParameters,
  modelingGenerateResourceSet,
} from "../../adapters/modeling/modelingProviders.js";
import { videoResourceSets } from "../../adapters/video/videoProviders.js";

describe("domain capability resource sets", () => {
  it("publishes interchangeable providers for video and game capabilities", () => {
    expect(videoResourceSets().map((set) => set.id)).toEqual([
      "video.generate_clip",
      "video.render_output",
      "video.image",
      "video.compose",
    ]);
    expect(videoResourceSets().find((set) => set.id === "video.render_output")?.providers).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "remotion-render-final" })]),
    );
    expect(gameResourceSets().map((set) => set.id)).toEqual([
      "game.scaffold",
      "game.import_asset",
      "game.write_script",
      "game.logic_check",
      "game.visual_capture",
      "game.export",
    ]);
    expect(modelingGenerateResourceSet().capability).toBe("modeling.generate_glb");
    expect(modelingGenerateProviderFromParameters({ scultaScript: "box()" })).toBe(
      "sculta-parametric",
    );
    expect(modelingGenerateProviderFromParameters({ bpyScript: "cube()" })).toBe("blender-bpy");
    expect(modelingGenerateProviderFromParameters({ source: "procedural" })).toBe(
      "builtin-procedural",
    );
  });
});
