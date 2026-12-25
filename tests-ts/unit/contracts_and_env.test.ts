import { describe, expect, it } from "vitest";
import {
  AgentsConfigSchema,
  COMPONENT_CATALOG,
  StoryboardSchema,
  TEMPLATE_PRESETS,
  totalStoryboardFrames,
} from "../../domains/video/src/shared/contracts/index.js";
import { canonicalJson, sha256Json } from "../../domains/video/src/shared/hash.js";
import {
  assertShotCodePath,
  normalizeSafeRelativePath,
  PathSecurityError,
} from "../../domains/video/src/shared/paths.js";
import { runEnvDoctor } from "../../platform/config/envCheck.js";

describe("V0/V1 contracts, paths, hashing & environment doctor", () => {
  it("provides all 10 video categories across templates and component catalog", () => {
    const categories = new Set(TEMPLATE_PRESETS.map((t) => t.category));
    expect(categories).toEqual(
      new Set([
        "product_promo",
        "ui_demo",
        "tech_explainer",
        "data_viz",
        "motion_poster",
        "marketing_batch",
        "narrative_story",
        "cultural_explainer",
        "cinematic_short",
        "music_video",
      ]),
    );
    expect(COMPONENT_CATALOG.length).toBe(8);
    expect(COMPONENT_CATALOG.some((c) => c.id === "model_3d_showcase")).toBe(true);
    expect(COMPONENT_CATALOG.some((c) => c.id === "video_clip")).toBe(true);
  });

  it("validates sample storyboards from every preset and rejects invalid shot props", () => {
    for (const preset of TEMPLATE_PRESETS) {
      const parsed = StoryboardSchema.safeParse({
        schemaVersion: 1,
        title: preset.name,
        category: preset.category,
        theme: preset.theme,
        fps: preset.fps,
        width: preset.aspect === "9:16" ? 1080 : 1920,
        height: preset.aspect === "9:16" ? 1920 : 1080,
        shots: preset.sampleShots.map((s) => ({
          kind: "template",
          id: s.id,
          title: s.title,
          componentId: s.componentId,
          durationInFrames: s.durationInFrames,
          props: s.props,
          subtitle: s.subtitle,
          transition: "fade",
        })),
      });
      expect(parsed.success, `preset ${preset.id} failed`).toBe(true);
      if (parsed.success) {
        expect(totalStoryboardFrames(parsed.data)).toBeGreaterThan(0);
      }
    }

    const bad = StoryboardSchema.safeParse({
      schemaVersion: 1,
      title: "Bad Storyboard",
      category: "data_viz",
      shots: [
        {
          kind: "template",
          id: "s1",
          title: "Missing series",
          componentId: "data_viz",
          durationInFrames: 60,
          props: { title: "Incomplete" },
        },
      ],
    });
    expect(bad.success).toBe(false);
  });

  it("enforces external-only brains & optional workers schema with zero built-in brain", () => {
    const parsed = AgentsConfigSchema.parse({
      executors: {
        "codex-cli": { kind: "codex_cli", binary: "codex" },
        "claude-cli": { kind: "claude_cli", binary: "claude" },
        "deterministic-local": { kind: "deterministic_local" },
      },
      workers: {
        director: { primary: "claude-cli", fallback: "deterministic-local" },
        template_filler: { primary: "deterministic-local", fallback: "deterministic-local" },
        shot_coder: { primary: "codex-cli", fallback: "claude-cli" },
        visual_reviewer: { primary: "claude-cli", fallback: "deterministic-local" },
      },
    });
    expect(parsed.brains.mode).toBe("external_only");
    expect(parsed.brains.recommended).toBe("external");
    expect("builtin" in parsed.brains).toBe(false);
  });

  it("enforces strict path containment and WritePolicy", () => {
    expect(normalizeSafeRelativePath("shots/intro.tsx")).toBe("shots/intro.tsx");
    expect(() => normalizeSafeRelativePath("../escape.ts")).toThrow(PathSecurityError);
    expect(() => normalizeSafeRelativePath("C:/Windows/win.ini")).toThrow(PathSecurityError);
    expect(assertShotCodePath("hero", "shots/hero.tsx")).toBe("shots/hero.tsx");
    expect(() => assertShotCodePath("hero", "shots/other.tsx")).toThrow(PathSecurityError);
    expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
    expect(sha256Json({ b: 2, a: 1 })).toBe(sha256Json({ a: 1, b: 2 }));
  });

  it("runs environment doctor and detects Node, FFmpeg, ffprobe, and Chromium", () => {
    const report = runEnvDoctor();
    expect(report.ok).toBe(true);
    expect(report.checks.find((c) => c.name === "ffmpeg")?.ok).toBe(true);
    expect(report.checks.find((c) => c.name === "ffprobe")?.ok).toBe(true);
    expect(report.checks.find((c) => c.name === "browser")?.ok).toBe(true);
  });
});
