import { describe, expect, it } from "vitest";
import { gameResourceSets } from "../../domains/game/src/gameProviders.js";
import {
  modelingGenerateProviderFromParameters,
  modelingGenerateResourceSet,
  modelingResourceSets,
} from "../../domains/modeling/src/modelingProviders.js";
import { videoResourceSets } from "../../domains/video/src/video-code/videoProviders.js";

describe("domain capability resource sets", () => {
  it("publishes interchangeable providers for video, modeling, and game capabilities", () => {
    expect(videoResourceSets().map((set) => set.id)).toEqual([
      "video.generate_clip",
      "video.render_output",
      "video.image",
      "video.compose",
      "video.audio_analysis",
      "video.manim",
    ]);
    expect(videoResourceSets().find((set) => set.id === "video.render_output")?.providers).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: "remotion-render-final" })]),
    );
    expect(modelingResourceSets().map((set) => set.id)).toEqual([
      "modeling.generate_model",
      "modeling.apply_material",
      "modeling.render_still",
      "modeling.render_scene",
      "modeling.turntable",
      "modeling.convert",
      "modeling.qc",
    ]);
    expect(gameResourceSets().map((set) => set.id)).toEqual([
      "game.godot.scaffold",
      "game.godot.import_asset",
      "game.godot.write_script",
      "game.godot.author_scene",
      "game.godot.logic_check",
      "game.godot.visual_capture",
      "game.godot.capture_sheet",
      "game.godot.batch_check",
      "game.godot.visual_review",
      "game.godot.export",
      "game.godot.report",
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
