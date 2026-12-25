---
name: 3d-animation-clay-vs-render
description: Author animated 3D Blender scenes, synchronized Clay-vs-Render comparison sequences, gentle camera/wind choreography, and frame-accurate MP4/HTML showcase deliverables.
domain: modeling
kind: workflow
targetRoles: [director, worker:blender_scene_coder]
loadPolicy: on_demand
---

# 3D Animation & Clay-vs-Render Showcase Workflow

Read `references/clay-vs-cycles-wipe-pipeline.md` when designing paired Clay and Beauty passes for video or interactive curtain comparison.

## 1. When to Activate

Activate whenever `targetDelivery` is `blender_animation_video`, `clay_vs_render_video`, or `interactive_html_showcase`, or when the user brief / reference involves motion (camera dolly/orbit, character/prop loop, wind-swaying foliage, rippled water, or animated Clay-to-Render transitions).

## 2. Animation & Rigging Craft in Blender 5.x

- **Timeline Contract**: set `scene.frame_start`, `scene.frame_end`, and `scene.render.fps` explicitly from `animationPlan` (`durationSec * fps`). Use deterministic seeds so every render pass reproduces identical motion.
- **Three-Layer Living Motion**:
  1. **Primary Subject Action**: smooth keyframed arcs (`BEZIER` easing for organic motion, `LINEAR` for seamless 360° turntables) or armature/cloth playback.
  2. **Secondary Environment Life**: subtle procedural wind sway on grass/willow fronds, animated water wave phase offset, drifting bokeh/dust particles.
  3. **Restrained Camera Breath**: gentle micro-dolly, parallax arc, or focus pull that enhances depth without inducing motion sickness or breaking silhouette readability.
- **Blender 5.x Layered Action Safety**: iterate `action.layers -> strips -> channelbags -> fcurves` with `hasattr(action, "layers")` fallback whenever editing keyframe interpolation.

## 3. Paired Clay & Beauty Pass Discipline

- Drive `SCENE_RENDER_MODE=CLAY|BEAUTY` from a single deterministic scene script so camera transforms, framing, and animation curves remain **100% pixel-aligned** across both passes.
- Smoke-verify 3–5 representative frames (`start`, `mid`, `end`) at `640×360` before committing to full-frame sequence rendering behind `gpu_render`.
- Pair animated renders with FFmpeg H.264 MP4 output (`yuv420p`, `crf 16–18`) and optional lossless hero plates + UV-baked `.glb` for offline dual-mode HTML showcases.
