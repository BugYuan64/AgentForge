import fs from "node:fs";
import path from "node:path";
import {
  ASPECT_DIMENSIONS,
  type AspectPreset,
  type ReferenceBreakdown,
  type ReferenceDiffusionShotPlan,
  type ReferenceReplicationDraft,
  ReferenceReplicationDraftSchema,
  type ReferenceReplicationSegmentAnnotation,
  type ReplicationTrackMode,
  type Shot,
  StoryboardSchema,
} from "./contracts/index.js";
import { shortId } from "./hash.js";
import type { IVideoWorkspace } from "./interfaces.js";
import { trimVideoAsset } from "./mediaEdit.js";
import { resolveContainedPath } from "./paths.js";
import { importReference } from "./reference.js";

export interface BuildReplicationDraftOptions {
  breakdownId?: string;
  mode: ReplicationTrackMode;
  title?: string;
  aspectPreset?: AspectPreset;
  targetFps?: number;
  targetDurationScale?: number;
  snapToBeats?: boolean;
  autoSlicePacingVideos?: boolean;
  registerReferences?: boolean;
  providerId?: string;
  segmentAnnotations?: ReferenceReplicationSegmentAnnotation[];
  applyToStoryboard?: boolean;
}

function inferAspectPreset(width: number, height: number): AspectPreset {
  const ratio = width / Math.max(1, height);
  if (ratio < 0.8) return "9:16";
  if (Math.abs(ratio - 1) < 0.15) return "1:1";
  return "16:9";
}

function atomicWrite(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content, "utf8");
  fs.renameSync(tmp, filePath);
}

function computeShotFrames(
  breakdown: ReferenceBreakdown,
  fps: number,
  scale: number,
  snapToBeats: boolean,
): number[] {
  const beats =
    snapToBeats && breakdown.audioSummary?.beatFrames?.length
      ? breakdown.audioSummary.beatFrames.map((f) =>
          Math.round((f / Math.max(1, breakdown.probe.fps)) * scale * fps),
        )
      : [];
  const snapTolerance = Math.round(fps * 0.25);

  const boundaries: number[] = [0];
  for (let i = 0; i < breakdown.segments.length; i++) {
    const seg = breakdown.segments[i]!;
    let boundary = Math.round(seg.endSec * scale * fps);
    if (i < breakdown.segments.length - 1 && beats.length > 0) {
      let nearest = boundary;
      let bestDelta = snapTolerance + 1;
      for (const b of beats) {
        const d = Math.abs(b - boundary);
        if (d < bestDelta) {
          bestDelta = d;
          nearest = b;
        }
      }
      if (bestDelta <= snapTolerance) boundary = nearest;
    }
    const minBoundary = boundaries[boundaries.length - 1]! + 15;
    boundaries.push(
      Math.max(minBoundary, Math.min(boundaries[boundaries.length - 1]! + 3600, boundary)),
    );
  }

  return breakdown.segments.map((_, i) =>
    Math.max(15, Math.min(3600, boundaries[i + 1]! - boundaries[i]!)),
  );
}

export async function buildReplicationDraft(
  workspace: IVideoWorkspace,
  projectId: string,
  breakdown: ReferenceBreakdown,
  options: BuildReplicationDraftOptions,
): Promise<ReferenceReplicationDraft> {
  const projectPaths = workspace.getProjectPaths(projectId);
  const targetFps = Math.round(
    options.targetFps ?? Math.min(60, Math.max(15, breakdown.probe.fps || 30)),
  );
  const scale =
    options.targetDurationScale && options.targetDurationScale > 0
      ? options.targetDurationScale
      : 1;
  const aspectPreset =
    options.aspectPreset ?? inferAspectPreset(breakdown.probe.width, breakdown.probe.height);
  const dims = ASPECT_DIMENSIONS[aspectPreset];
  const snapToBeats =
    options.snapToBeats === true && Boolean(breakdown.audioSummary?.beatFrames?.length);

  const annotations = new Map<string, ReferenceReplicationSegmentAnnotation>();
  for (const ann of options.segmentAnnotations ?? []) {
    annotations.set(ann.segmentId, ann);
  }

  const durations = computeShotFrames(breakdown, targetFps, scale, snapToBeats);
  const registeredReferenceIds: string[] = [];
  const diffusionPlan: ReferenceDiffusionShotPlan[] = [];
  const warnings: string[] = [];
  const shots: Shot[] = [];
  const revealPlanRows: string[] = [];

  for (let i = 0; i < breakdown.segments.length; i++) {
    const seg = breakdown.segments[i]!;
    const ann = annotations.get(seg.segmentId);
    const hints = ann?.semanticHints ?? seg.semanticHints;
    const structureGrammar = hints?.structureGrammar ?? seg.detectedStructureGrammar;
    const revealEvents = hints?.intraShotRevealEvents ?? seg.intraShotRevealEvents;
    const revealSteps = revealEvents?.length;
    const edgeSharpness = seg.revealEdgeSharpness?.toFixed(2);
    const hasStructuredReveal = structureGrammar !== undefined || (revealSteps ?? 0) >= 2;
    const durationInFrames = durations[i]!;
    const durationSec = Math.round((durationInFrames / targetFps) * 1000) / 1000;

    let visualDriver: NonNullable<Shot["visualDriver"]>;
    if (ann?.visualDriver) {
      visualDriver = ann.visualDriver;
    } else if (options.mode === "code") {
      visualDriver = "reference_guided_code";
    } else if (options.mode === "diffusion") {
      visualDriver = seg.suggestedDriver.startsWith("diffusion_")
        ? seg.suggestedDriver
        : "diffusion_first_last";
    } else {
      visualDriver = seg.suggestedDriver;
    }

    const paletteText = seg.visualTokens.dominantColors.slice(0, 4).join(", ");
    const basePrompt = [
      ann?.prompt?.trim() ||
        hints?.subjectSummary ||
        `Segment ${seg.index + 1} replicating reference rhythm (${seg.motion.pacingHint}) and composition`,
      `polarity=${seg.visualTokens.polarity}`,
      `palette=[${paletteText}]`,
      `focal=${seg.visualTokens.focalRegion}`,
      `avgMotion=${seg.motion.avgEnergy}`,
      hints?.shotScale ? `scale=${hints.shotScale}` : undefined,
      hints?.cameraMove ? `camera=${hints.cameraMove}` : undefined,
      hints?.layoutNotes ? `layout=${hints.layoutNotes}` : undefined,
      hints?.typographyNotes ? `typography=${hints.typographyNotes}` : undefined,
      hints?.moodNotes ? `mood=${hints.moodNotes}` : undefined,
      structureGrammar ? `structureGrammar=${structureGrammar}` : undefined,
      revealSteps !== undefined ? `revealSteps=${revealSteps}` : undefined,
      edgeSharpness !== undefined ? `edgeSharpness=${edgeSharpness}` : undefined,
    ]
      .filter(Boolean)
      .join("; ");

    const peakFrame = Math.max(
      0,
      Math.min(
        durationInFrames - 1,
        Math.round(Math.max(0, seg.motion.peakTimeSec - seg.startSec) * scale * targetFps),
      ),
    );
    const transition = hints?.transitionIn ?? (seg.boundarySource === "scdet" ? "cut" : "fade");
    const shotTitle = ann?.title?.trim() || `Reference Segment ${seg.index + 1}`;
    const commonShotMeta = {
      id: seg.segmentId,
      title: shotTitle,
      durationInFrames,
      transition,
      visualDriver,
      ...(hints?.shotScale ? { shotScale: hints.shotScale } : {}),
      ...(hints?.cameraMove ? { cameraMove: hints.cameraMove } : {}),
      ...(hints?.cameraAngle ? { cameraAngle: hints.cameraAngle } : {}),
      impactProfile: {
        energy: Math.max(1, Math.min(5, Math.round(seg.motion.avgEnergy / 12) + 1)),
        peakFrame,
      },
      metaPrompt: basePrompt,
      ...(hasStructuredReveal
        ? {
            notes: `Intra-shot reveal grammar: ${structureGrammar ?? "multi-step"}${revealSteps === undefined ? "" : ` (${revealSteps} steps)`}; use staged masks to preserve the reveal sequence.`,
          }
        : {}),
    };

    if (structureGrammar || revealSteps || seg.intraShotStripPath) {
      const strip = seg.intraShotStripPath ? `\`${seg.intraShotStripPath}\`` : "—";
      revealPlanRows.push(
        `| \`${seg.segmentId}\` | ${structureGrammar ?? "—"} | ${revealSteps ?? "—"} | ${edgeSharpness ?? "—"} | ${strip} |`,
      );
    }
    if (
      hasStructuredReveal &&
      options.mode !== "diffusion" &&
      !visualDriver.startsWith("diffusion_") &&
      seg.intraShotStripPath
    ) {
      warnings.push(
        `Author revealChoreography for shot ${seg.segmentId} with LayeredRevealStage and verify it with intra-shot-${seg.segmentId}.png.`,
      );
    }

    if (options.mode === "code") {
      shots.push({
        ...commonShotMeta,
        kind: "custom",
        customFile: `shots/${seg.segmentId}.tsx`,
        props: {
          accentColor: seg.visualTokens.suggestedAccentHex,
          pacingHint: seg.motion.pacingHint,
        },
      });
    } else {
      shots.push({
        ...commonShotMeta,
        kind: "template",
        componentId: "title_card",
        props: {
          kicker: `REF ${seg.segmentId.toUpperCase()}`,
          headline: shotTitle,
          subtitle:
            hints?.subjectSummary || `${seg.motion.pacingHint} · ${durationSec.toFixed(2)}s`,
          accentColor: seg.visualTokens.suggestedAccentHex,
        },
      });
    }

    if (visualDriver.startsWith("diffusion_") || options.mode === "diffusion") {
      let pacingVideoAssetId: string | undefined;
      let pacingVideoPath: string | undefined;
      const segWarnings: string[] = [];

      if (
        options.autoSlicePacingVideos !== false &&
        breakdown.sourceAssetId &&
        options.mode !== "code"
      ) {
        try {
          const trimmed = await trimVideoAsset(workspace, projectId, {
            sourceAssetId: breakdown.sourceAssetId,
            startSec: seg.startSec,
            endSec: seg.endSec,
          });
          pacingVideoAssetId = trimmed.asset.id;
          pacingVideoPath = trimmed.absolutePath;
        } catch (error) {
          segWarnings.push(
            `Pacing video slice skipped: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }

      const videoMode: ReferenceDiffusionShotPlan["videoMode"] =
        visualDriver === "diffusion_full_ref" && pacingVideoPath
          ? "full_ref"
          : fs.statSync(seg.keyframePaths.first, { throwIfNoEntry: false })?.isFile() &&
              fs.statSync(seg.keyframePaths.last, { throwIfNoEntry: false })?.isFile()
            ? "first_last"
            : "i2v";

      if (durationSec < 2 || durationSec > 45) {
        segWarnings.push(
          `Segment duration ${durationSec.toFixed(2)}s may fall outside typical diffusion provider limits (trim or split before running).`,
        );
      }

      const referenceBindings: Record<string, string> = {};
      if (fs.statSync(seg.keyframePaths.first, { throwIfNoEntry: false })?.isFile()) {
        referenceBindings.first_frame = seg.keyframePaths.first;
      }
      if (fs.statSync(seg.keyframePaths.last, { throwIfNoEntry: false })?.isFile()) {
        referenceBindings.last_frame = seg.keyframePaths.last;
      }
      if (pacingVideoPath) {
        referenceBindings.pacing_video = pacingVideoPath;
      }

      diffusionPlan.push({
        shotId: seg.segmentId,
        segmentId: seg.segmentId,
        ...(options.providerId ? { providerId: options.providerId } : {}),
        ...(ann?.model ? { model: ann.model } : {}),
        videoMode,
        durationSec,
        aspectRatio: ann?.aspectRatio ?? aspectPreset,
        resolution: ann?.resolution ?? "480p",
        stage: ann?.stage ?? "draft",
        ...(ann?.enableAudio !== undefined ? { enableAudio: ann.enableAudio } : {}),
        ...(ann?.noWatermark !== undefined ? { noWatermark: ann.noWatermark } : {}),
        ...(ann?.hdr ? { hdr: ann.hdr } : {}),
        ...(ann?.workflowId ? { workflowId: ann.workflowId } : {}),
        ...(ann?.seed !== undefined ? { seed: ann.seed } : {}),
        positivePrompt: basePrompt,
        ...(ann?.negativePrompt ? { negativePrompt: ann.negativePrompt } : {}),
        referenceBindings,
        ...(pacingVideoAssetId ? { pacingVideoAssetId } : {}),
        ...(pacingVideoPath ? { pacingVideoPath } : {}),
        warnings: segWarnings,
      });
    }
  }

  const storyboardDraft = StoryboardSchema.parse({
    schemaVersion: 1,
    title: options.title?.trim() || `Reference Replication (${breakdown.breakdownId})`,
    category: "product_promo",
    ...(options.mode === "code" ? { productionTrack: "code_motion" } : {}),
    theme: "obsidian-editorial",
    ...(breakdown.suggestedThemeOverrides
      ? { themeOverrides: breakdown.suggestedThemeOverrides }
      : {}),
    fps: targetFps,
    width: dims.width,
    height: dims.height,
    timingMode: snapToBeats ? "music_beats" : "manual",
    antiDriftNegatives: [
      "watermark",
      "copyrighted logo",
      "flickering exposure",
      "frozen static cut",
    ],
    shots,
  });

  const draftId = shortId("rdraft");
  const promptsDir = resolveContainedPath(projectPaths.projectDir, "prompts");
  fs.mkdirSync(promptsDir, { recursive: true });

  let codeGuidePath: string | undefined;
  if (options.mode === "code" || options.mode === "hybrid") {
    codeGuidePath = resolveContainedPath(promptsDir, "replication-code-guide.md");
    const lines = [
      `# Remotion Code Replication Guide (${breakdown.breakdownId})`,
      "",
      `- Mode: \`${options.mode}\` | Canvas: \`${dims.width}x${dims.height}\` @ \`${targetFps}fps\``,
      `- Theme Overrides: \`${JSON.stringify(breakdown.suggestedThemeOverrides ?? {})}\``,
      `- Palette: ${(breakdown.globalVisualTokens.dominantColors ?? []).join(", ")}`,
      ...(breakdown.audioSummary?.estimatedBpm
        ? [
            `- Estimated BPM: \`${breakdown.audioSummary.estimatedBpm}\` (snapToBeats=${snapToBeats})`,
          ]
        : []),
      "",
      "## Segment Plan",
      "",
      "| Shot | Frames | Driver | Transition | Pacing | Keyframe |",
      "| --- | ---: | --- | --- | --- | --- |",
      ...storyboardDraft.shots.map((s, idx) => {
        const seg = breakdown.segments[idx]!;
        return `| \`${s.id}\` | ${s.durationInFrames} | \`${s.visualDriver}\` | \`${s.transition}\` | ${seg.motion.pacingHint} (${seg.motion.avgEnergy}) | \`${path.basename(seg.keyframePaths.mid)}\` |`;
      }),
      "",
      'Author custom TSX shots via `shot_code`, then calibrate frames using `reference_manage(action="compare")` and finish with `reference_manage(action="compare_video")`.',
      ...(revealPlanRows.length > 0
        ? [
            "",
            "## Intra-Shot Reveal Plan",
            "",
            "| Shot | Grammar | Steps | Edge Sharpness | Strip |",
            "| --- | --- | ---: | ---: | --- |",
            ...revealPlanRows,
            "",
            "Match crisp structural masks to the reference and inspect each available `intraShotStripPath` before full rendering.",
          ]
        : []),
      "",
    ];
    atomicWrite(codeGuidePath, lines.join("\n"));
  }

  let compiledDiffusionPath: string | undefined;
  if (diffusionPlan.length > 0) {
    compiledDiffusionPath = resolveContainedPath(promptsDir, "compiled-diffusion-shots.json");
    const shotsMap: Record<string, unknown> = {};
    for (const plan of diffusionPlan) {
      shotsMap[plan.shotId] = {
        positivePrompt: plan.positivePrompt,
        ...(plan.negativePrompt ? { negativePrompt: plan.negativePrompt } : {}),
        ...(plan.providerId ? { providerId: plan.providerId } : {}),
        ...(plan.model ? { model: plan.model } : {}),
        videoMode: plan.videoMode,
        durationSec: plan.durationSec,
        ...(plan.aspectRatio ? { aspectRatio: plan.aspectRatio } : {}),
        resolution: plan.resolution,
        stage: plan.stage,
        ...(plan.enableAudio !== undefined ? { enableAudio: plan.enableAudio } : {}),
        ...(plan.noWatermark !== undefined ? { noWatermark: plan.noWatermark } : {}),
        ...(plan.hdr ? { hdr: plan.hdr } : {}),
        ...(plan.workflowId ? { workflowId: plan.workflowId } : {}),
        ...(plan.seed !== undefined ? { seed: plan.seed } : {}),
        referenceBindings: plan.referenceBindings,
      };
    }
    atomicWrite(
      compiledDiffusionPath,
      `${JSON.stringify(
        {
          schemaVersion: 1,
          breakdownId: breakdown.breakdownId,
          antiDriftNegatives: storyboardDraft.antiDriftNegatives,
          shots: shotsMap,
        },
        null,
        2,
      )}\n`,
    );
  }

  let appliedToStoryboard = false;
  let finalStoryboard = storyboardDraft;
  if (options.applyToStoryboard === true) {
    // Persist the storyboard first so shot-scoped importReference calls can locate each seg_XX shot.
    workspace.updateStoryboard(projectId, storyboardDraft);
    appliedToStoryboard = true;
    if (options.registerReferences !== false) {
      const updatedShots = storyboardDraft.shots.map((shot, idx) => {
        const seg = breakdown.segments[idx]!;
        let refMidId: string | undefined;
        let refFirstId: string | undefined;
        let refLastId: string | undefined;
        try {
          const midRef = importReference(workspace, projectId, {
            scope: "shot",
            shotId: seg.segmentId,
            role: "style_reference",
            sourcePath: seg.keyframePaths.mid,
            notes: `Breakdown ${breakdown.breakdownId} ${seg.segmentId} mid keyframe`,
          });
          refMidId = midRef.id;
          registeredReferenceIds.push(midRef.id);
        } catch (error) {
          warnings.push(
            `Could not register mid reference for ${seg.segmentId}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (shot.visualDriver?.startsWith("diffusion_")) {
          try {
            const firstRef = importReference(workspace, projectId, {
              scope: "shot",
              shotId: seg.segmentId,
              role: "first_frame",
              sourcePath: seg.keyframePaths.first,
              notes: `Breakdown ${breakdown.breakdownId} ${seg.segmentId} isolated first frame`,
            });
            refFirstId = firstRef.id;
            registeredReferenceIds.push(firstRef.id);
          } catch (error) {
            warnings.push(
              `Could not register first_frame for ${seg.segmentId}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
          try {
            const lastRef = importReference(workspace, projectId, {
              scope: "shot",
              shotId: seg.segmentId,
              role: "last_frame",
              sourcePath: seg.keyframePaths.last,
              notes: `Breakdown ${breakdown.breakdownId} ${seg.segmentId} isolated last frame`,
            });
            refLastId = lastRef.id;
            registeredReferenceIds.push(lastRef.id);
          } catch (error) {
            warnings.push(
              `Could not register last_frame for ${seg.segmentId}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        }
        return {
          ...shot,
          ...(refMidId ? { referenceId: refMidId } : refFirstId ? { referenceId: refFirstId } : {}),
          ...(refLastId ? { endReferenceId: refLastId } : {}),
        };
      });
      if (registeredReferenceIds.length > 0) {
        finalStoryboard = StoryboardSchema.parse({ ...storyboardDraft, shots: updatedShots });
        workspace.updateStoryboard(projectId, finalStoryboard);
      }
    }
  }

  const draftJsonPath = resolveContainedPath(promptsDir, `replication-draft-${draftId}.json`);
  const draft = ReferenceReplicationDraftSchema.parse({
    schemaVersion: 1,
    draftId,
    breakdownId: breakdown.breakdownId,
    mode: options.mode,
    createdAt: new Date().toISOString(),
    draftJsonPath,
    ...(codeGuidePath ? { codeGuidePath } : {}),
    ...(compiledDiffusionPath ? { compiledDiffusionPath } : {}),
    storyboardDraft: finalStoryboard,
    registeredReferenceIds,
    diffusionPlan,
    appliedToStoryboard,
    warnings,
  });
  atomicWrite(draftJsonPath, `${JSON.stringify(draft, null, 2)}\n`);
  return draft;
}
