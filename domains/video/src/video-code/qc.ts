import fs from "node:fs";
import path from "node:path";
import { analyzeTemporalMetricsSync } from "../shared/clipVerify.js";
import {
  type CrossShotStyleDrift,
  computeShotTimeline,
  type MediaProbe,
  type QcCheckResult,
  type QcReport,
  QcReportSchema,
  type QcShowResult,
  type TripleReviewSheets,
  totalStoryboardFrames,
} from "../shared/contracts/index.js";
import { sha256File, shortId } from "../shared/hash.js";
import type { IVideoWorkspace } from "../shared/interfaces.js";
import { probeMedia } from "../shared/mediaProbe.js";
import { resolveContainedPath } from "../shared/paths.js";
import {
  detectBlackFrames,
  detectSilenceRatio,
  evaluateBeatCutAlignment,
  evaluateLoudnessCheck,
  evaluateOpeningHookCheck,
  measureAudioLoudness,
  measureOpeningHookActivity,
} from "./qc/qcAudioAndHook.js";
import {
  computeEvenSampleTimestamps,
  computePerShotSampleTimestamps,
  extractKeyframesAtTimestamps,
  extractTripleReviewSheets,
  measureCrossShotStyleDrift,
  type QcSampleMode,
  relativeVideoPath,
  selectStratifiedShotIndices,
} from "./qc/qcKeyframesAndDrift.js";
import {
  classifyShotMotionRisk,
  classifyTemporalSpikes,
  createTemporalWindowClassifier,
  evaluateCameraChoreography,
  evaluateCodeAnimationVitality,
  evaluatePacingDurationVariety,
  evaluateProceduralCraftDensity,
  measureIntraShotFlicker,
} from "./qc/qcPacingAndCraft.js";

export { probeMedia } from "../shared/mediaProbe.js";
export {
  detectBlackFrames,
  detectSilenceRatio,
  evaluateBeatCutAlignment,
  evaluateLoudnessCheck,
  evaluateOpeningHookCheck,
  measureAudioLoudness,
  measureOpeningHookActivity,
} from "./qc/qcAudioAndHook.js";
export {
  computePerShotSampleTimestamps,
  extractKeyframesAtTimestamps,
  extractTripleReviewSheets,
  findClimaxFrameRange,
  measureCrossShotStyleDrift,
  type QcSampleMode,
} from "./qc/qcKeyframesAndDrift.js";
export {
  type CameraChoreographyReport,
  type CodeAnimationVitalityReport,
  classifyShotMotionRisk,
  evaluateCameraChoreography,
  evaluateCodeAnimationVitality,
  evaluatePacingDurationVariety,
  evaluateProceduralCraftDensity,
  filterSpikesOutsideCutWindows,
  type PacingDurationVarietyReport,
  type ProceduralCraftDensityReport,
} from "./qc/qcPacingAndCraft.js";

const unverifiedItems = [
  "Subjective visual aesthetics and typography harmony require human or VLM review",
  "Copy factual accuracy and brand tone require human review",
  "Human acceptance requires a separate decision",
];
const unavailableHash = "0".repeat(64);

function isFile(filename: string): boolean {
  return fs.statSync(filename, { throwIfNoEntry: false })?.isFile() ?? false;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class QcVerifier {
  constructor(private readonly workspace: IVideoWorkspace) {}

  verifyProject(
    projectId: string,
    options?: {
      videoPath?: string;
      requireAudio?: boolean;
      maxBlackFrameRatio?: number;
      durationToleranceSec?: number;
      sampleMode?: QcSampleMode;
      strictDelivery?: boolean;
      includeTripleSheets?: boolean;
    },
  ): QcReport {
    const project = this.workspace.loadProject(projectId);
    const contentHash = this.workspace.computeLiveContentHash(projectId);
    const { projectDir } = this.workspace.getProjectPaths(projectId);
    const { storyboard, latestFinalRender } = project;
    const noBgmConstraint = (storyboard as Record<string, unknown>).noBgmConstraint === true;
    const latestPath =
      latestFinalRender && resolveContainedPath(projectDir, latestFinalRender.relativePath);
    const videoPath =
      options?.videoPath !== undefined
        ? path.resolve(options.videoPath)
        : (latestPath ?? resolveContainedPath(projectDir, "renders/final.mp4"));
    const videoRelativePath = relativeVideoPath(projectDir, videoPath);
    const useRecordedGeometry = videoPath === latestPath;
    const expectedWidth = useRecordedGeometry ? latestFinalRender!.width : storyboard.width;
    const expectedHeight = useRecordedGeometry ? latestFinalRender!.height : storyboard.height;
    const expectedFps = storyboard.fps;
    const expectedFrames = totalStoryboardFrames(storyboard);
    const expectedDurationSec = expectedFrames / expectedFps;
    const highMotionRiskShotIds = storyboard.shots
      .filter((shot) => classifyShotMotionRisk(shot).level === "high")
      .map((shot) => shot.id);
    const requireAudio =
      options?.requireAudio ??
      (Boolean(storyboard.backgroundAudioAssetId) ||
        Boolean(storyboard.musicTracks?.length) ||
        Boolean(storyboard.sfxCues?.length) ||
        storyboard.shots.some((shot) => Boolean(shot.audioAssetId)));
    const maxBlackFrameRatio = options?.maxBlackFrameRatio ?? 0.35;
    const durationToleranceSec = options?.durationToleranceSec ?? 0.45;
    const strictDelivery = options?.strictDelivery === true;
    const qcId = shortId("qc");
    const outDir = resolveContainedPath(projectDir, `qc/${qcId}`);
    const checks: QcCheckResult[] = [];
    const addCheck = (
      id: string,
      name: string,
      passed: boolean,
      expected: string,
      actual: string,
      message: string,
      severity: QcCheckResult["severity"] = "blocking",
    ) => checks.push({ id, name, passed, expected, actual, message, severity });

    const fileExists = Boolean(options?.videoPath !== undefined || latestPath) && isFile(videoPath);
    const videoSha256 = fileExists ? sha256File(videoPath).sha256 : unavailableHash;
    addCheck(
      "file_exists",
      "Video file",
      fileExists,
      "Existing file",
      fileExists ? "Found" : "Missing",
      videoRelativePath,
    );
    let probe: MediaProbe = {
      durationSec: 0,
      width: 0,
      height: 0,
      fps: 0,
      videoCodec: "unknown",
      hasAudio: false,
      fileBytes: 0,
    };
    let probeError: string | undefined;
    if (fileExists) {
      try {
        probe = probeMedia(videoPath);
      } catch (error) {
        probeError = errorMessage(error);
      }
    } else {
      probeError = "The video file is missing";
    }
    addCheck(
      "video_codec",
      "Video codec",
      probe.videoCodec === "h264",
      "h264",
      probe.videoCodec,
      probeError ?? "MP4 delivery uses H.264 video",
    );
    addCheck(
      "color_space_bt709",
      "BT.709 delivery metadata",
      probe.pixFmt === "yuv420p" &&
        (probe.colorSpace === undefined || probe.colorSpace === "bt709") &&
        probe.colorRange !== "pc",
      "yuv420p, BT.709 if tagged, limited range if tagged",
      `pixFmt=${probe.pixFmt ?? "unknown"}, colorSpace=${probe.colorSpace ?? "untagged"}, colorRange=${probe.colorRange ?? "untagged"}`,
      probeError ?? "Checked the video stream pixel format, color space and range",
      "warning",
    );
    addCheck(
      "resolution_match",
      "Resolution",
      probe.width === expectedWidth && probe.height === expectedHeight,
      `${expectedWidth} × ${expectedHeight}`,
      `${probe.width} × ${probe.height}`,
      "Compare against the expected render dimensions",
    );
    const referencedAssetIds = this.workspace.listReferencedAssetIds(projectId);
    for (const { props } of storyboard.shots) {
      for (const [key, value] of Object.entries(props)) {
        if (typeof value === "string" && /[Aa]ssetId$/.test(key)) referencedAssetIds.add(value);
      }
    }
    const minVideoHeight = Math.round(expectedHeight * 0.9);
    const minImageHeight = Math.round(expectedHeight * 0.85);
    const upscaledItems: string[] = [];
    let inspectedCount = 0;
    for (const asset of project.assets) {
      if (!referencedAssetIds.has(asset.id) || (asset.kind !== "video" && asset.kind !== "image")) {
        continue;
      }
      try {
        const absPath = resolveContainedPath(projectDir, asset.relativePath);
        if (!isFile(absPath)) continue;
        let { width, height } = asset;
        if (width === undefined || height === undefined) {
          ({ width, height } = probeMedia(absPath));
        }
        const effectiveWidth = asset.nativeWidth ?? width;
        const effectiveHeight = asset.nativeHeight ?? height;
        if (!(effectiveHeight > 0)) continue;
        inspectedCount++;
        const minHeight = asset.kind === "video" ? minVideoHeight : minImageHeight;
        if (effectiveHeight < minHeight) {
          const upscaleNote =
            asset.upscaledFromResolution || (height !== undefined && height > effectiveHeight)
              ? ` [native before upscale to ${width}×${height}]`
              : "";
          upscaledItems.push(`${asset.id} (${effectiveWidth}×${effectiveHeight}${upscaleNote})`);
        } else if (asset.upscaledFromResolution) {
          upscaledItems.push(`${asset.id} (upscaled from ${asset.upscaledFromResolution})`);
        }
      } catch {
        // Continue QC when a source cannot be resolved or probed.
      }
    }
    if (inspectedCount > 0) {
      addCheck(
        "source_resolution_fidelity",
        "Source resolution fidelity",
        upscaledItems.length === 0,
        `Video ≥ ${minVideoHeight}p, image ≥ ${minImageHeight}p for ${expectedWidth}×${expectedHeight}`,
        upscaledItems.length > 0
          ? `${upscaledItems.length} upscaled: ${upscaledItems.join(", ")}`
          : `All ${inspectedCount} visual assets meet native resolution floor`,
        `Regenerate final clips at ${expectedHeight}p or upscale plates via asset_manage(upscale_image) before strict delivery`,
        strictDelivery ? "blocking" : "warning",
      );
    }
    addCheck(
      "fps_match",
      "Frame rate",
      Math.abs(probe.fps - expectedFps) < 0.01,
      `${expectedFps} fps`,
      `${probe.fps} fps`,
      "Compare against the storyboard frame rate",
    );
    addCheck(
      "duration_match",
      "Duration",
      probe.durationSec > 0 &&
        Math.abs(probe.durationSec - expectedDurationSec) <= durationToleranceSec,
      `${expectedDurationSec.toFixed(3)}s ± ${durationToleranceSec}s`,
      `${probe.durationSec.toFixed(3)}s`,
      "Compare against the sum of storyboard shot durations",
    );
    if (probe.nbFrames !== undefined && probe.nbFrames > 0) {
      const frameDifference = Math.abs(probe.nbFrames - expectedFrames);
      const frameTolerance = strictDelivery
        ? 0
        : Math.max(2, Math.round(expectedFps * durationToleranceSec));
      addCheck(
        "frame_count_match",
        "Frame count",
        strictDelivery ? frameDifference === 0 : frameDifference <= 1,
        strictDelivery ? `${expectedFrames} exact frames` : `${expectedFrames} ± 1 frames`,
        `${probe.nbFrames} frames`,
        strictDelivery
          ? "Strict delivery requires exact round(duration × fps) frame count"
          : `Differences above ${frameTolerance} frames block delivery`,
        strictDelivery || frameDifference > frameTolerance ? "blocking" : "warning",
      );
    }
    if (fileExists && !probeError && probe.fps > 0 && probe.durationSec > 0) {
      const estimatedFrames = probe.durationSec * probe.fps;
      const vfrDetected =
        probe.nbFrames !== undefined &&
        probe.nbFrames > 0 &&
        Math.abs(probe.nbFrames - estimatedFrames) > Math.max(2, probe.fps * 0.15);
      addCheck(
        "vfr_check",
        "Constant frame rate",
        !vfrDetected,
        "CFR matching avg_frame_rate",
        vfrDetected
          ? `Drift detected (nbFrames=${probe.nbFrames} vs dur×fps=${estimatedFrames.toFixed(1)})`
          : `CFR (${probe.fps} fps)`,
        "Verify frame count stays locked to duration × fps (no VFR drift)",
        strictDelivery ? "blocking" : "warning",
      );
    }
    if (requireAudio) {
      addCheck(
        "audio_present",
        "Audio stream",
        probe.hasAudio,
        "Present",
        probe.hasAudio ? "Present" : "Missing",
        "Audio is required for this verification",
      );
    }
    if (noBgmConstraint) {
      const musicTrackCount = storyboard.musicTracks?.length ?? 0;
      addCheck(
        "no_bgm_constraint",
        "No background music",
        !storyboard.backgroundAudioAssetId && musicTrackCount === 0,
        "No background audio asset or music tracks",
        `backgroundAudioAssetId=${storyboard.backgroundAudioAssetId ?? "none"}, musicTracks=${musicTrackCount}`,
        "Checked the storyboard for declared background music",
      );
    }

    let blackFrameRatio = 0;
    let blackError = probeError;
    if (!blackError) {
      try {
        if (probe.durationSec <= 0) throw new Error("Video duration is unavailable");
        blackFrameRatio = detectBlackFrames(videoPath, probe.durationSec);
      } catch (error) {
        blackError = errorMessage(error);
      }
    }
    addCheck(
      "black_frames",
      "Black frames",
      !blackError && blackFrameRatio <= maxBlackFrameRatio,
      `≤ ${maxBlackFrameRatio * 100}%`,
      blackError ? "Unavailable" : `${(blackFrameRatio * 100).toFixed(2)}%`,
      blackError ?? "Measured using FFmpeg blackdetect",
    );

    if (!probeError && probe.durationSec >= 1.5) {
      const firstShot = storyboard.shots[0];
      const lightingKey =
        (firstShot as Record<string, unknown> | undefined)?.lightingKey ??
        (storyboard.openingPlan as Record<string, unknown> | undefined)?.lightingKey;
      const lowKey = lightingKey === "low_key" || lightingKey === "chiaroscuro";
      const blackRatioLimit = lowKey ? 0.7 : 0.25;
      const options = {
        cropLetterbox:
          storyboard.lyricStylePreset === "cinema_letterbox" ||
          firstShot?.impactProfile?.letterbox === true ||
          firstShot?.impactProfile?.atmospherePreset === "cinema_letterbox",
        minimalMotionActing:
          storyboard.productionTrack === "diffusion_cinema" &&
          firstShot?.diffusionStaging?.minimalMotionActing === true,
      };
      const stillRunLimit = options.minimalMotionActing ? 2.6 : 1.5;
      const expected = `≤${blackRatioLimit * 100}% black pixels in the first second, <90% in any sampled first-second frame and <${stillRunLimit}s still run`;
      const lightingNote = lowKey ? ` Low-key mode (${lightingKey}).` : "";
      try {
        const opening = measureOpeningHookActivity(
          videoPath,
          probe.durationSec,
          probe.fps || expectedFps,
          options,
        );
        const { passed, note } = evaluateOpeningHookCheck({
          ...opening,
          blackRatioLimit,
          stillRunLimit,
          lowKey,
          productionTrack: storyboard.productionTrack,
        });
        addCheck(
          "opening_hook_activity",
          "Opening hook activity",
          passed,
          expected,
          `${(opening.opening1sBlackRatio * 100).toFixed(1)}% black, ${(opening.maxOpeningFrameBlackRatio * 100).toFixed(1)}% max frame black, mean RGB delta ${opening.opening3sMeanDelta.toFixed(2)}, ${opening.maxStillRunSec.toFixed(1)}s max still run`,
          `Sampled ${opening.sampledFrames} opening frames at 2 fps.${lightingNote}${note}`,
          "warning",
        );
      } catch (error) {
        addCheck(
          "opening_hook_activity",
          "Opening hook activity",
          false,
          expected,
          "Unavailable",
          `${errorMessage(error)}${lightingNote}`,
          "warning",
        );
      }
    }

    const alignment = evaluateBeatCutAlignment(storyboard);
    if (alignment) {
      addCheck(
        "beat_cut_alignment",
        "Beat cut alignment",
        alignment.passed,
        "Median cut error ≤55 ms",
        `Median ${alignment.medianErrorMs.toFixed(1)} ms, max ${alignment.maxErrorMs.toFixed(1)} ms, ${alignment.within55msPct.toFixed(1)}% within 55 ms`,
        `Measured ${alignment.cutCount} internal shot starts against storyboard beat frames`,
        "warning",
      );
    }

    if (storyboard.shots.length >= 5) {
      const pacingVariety = evaluatePacingDurationVariety(storyboard);
      addCheck(
        "pacing_duration_variety",
        "Pacing duration variety",
        pacingVariety.passed,
        "CV ≥ 20%, max/min ≥ 1.75x, longest ±15% narrow run < 6 shots",
        pacingVariety.summary,
        pacingVariety.passed
          ? "Shot durations exhibit intentional rhythmic contrast"
          : "Shots are overly uniform/short; vary segment durations (0.8-2.2s bursts vs 4.5-9.5s multi-phase holds)",
        "warning",
      );
    }

    const cameraChoreo = evaluateCameraChoreography(projectDir, storyboard);
    addCheck(
      "camera_choreography",
      "Camera choreography",
      cameraChoreo.passed,
      "Dynamic tracking/depth camera choreography (avoid all-static or <8% planar zoom pseudo-motion)",
      cameraChoreo.summary,
      cameraChoreo.passed
        ? "Camera choreography meets the shot and opening checks"
        : (strictDelivery ? "Strict delivery advisory. " : "") +
            "Add tracking or depth to the opening and replace repeated shallow planar zooms. Try TrackingCameraRig, DepthParallaxStage, or DropletOrPortalLens with follow_track, dive_drop, fly_through, or arc_reveal.",
      "warning",
    );

    const codeVitality = evaluateCodeAnimationVitality(projectDir, storyboard, project.assets);
    if (codeVitality) {
      const explicitCodeMotion = storyboard.productionTrack === "code_motion";
      addCheck(
        "code_animation_vitality",
        "Code animation vitality",
        codeVitality.passed,
        explicitCodeMotion
          ? "0% 2.5D/plate-slideshow shots in code_motion project"
          : "≤ 30% plate-slideshow shots in code project",
        codeVitality.summary,
        codeVitality.passed
          ? "Code shots use genuine procedural animation craft"
          : `2.5D/static-image slideshow detected on shots [${codeVitality.flaggedShotIds.join(", ")}]; author pure procedural rendering via shared world modules + LayeredDepthCanvas / ProceduralCamera2D / GenerativeWorldShader / ProceduralCanvasStage / MorphingVectorStage / Procedural3DStage / EditorialKineticStage`,
        explicitCodeMotion ? "blocking" : "warning",
      );
    }

    const craftDensity = evaluateProceduralCraftDensity(projectDir, storyboard, project.assets);
    if (craftDensity) {
      addCheck(
        "procedural_craft_density",
        "Procedural craft density",
        craftDensity.passed,
        "> 50% custom shots use shared world modules or multi-layer Canvas/WebGL/3D/SVG craft",
        craftDensity.summary,
        craftDensity.passed
          ? "Custom code shots demonstrate substantive procedural visual craft"
          : `Sparse non-procedural stub(s) detected on shots [${craftDensity.sparseShotIds.join(", ")}]; avoid bare gradient/text cards`,
        storyboard.storyBlueprint ? "blocking" : "warning",
      );
    }

    if (!probeError && probe.durationSec > 0) {
      try {
        const spikeFps = probe.fps || expectedFps;
        const temporal = analyzeTemporalMetricsSync(
          videoPath,
          probe.durationSec,
          spikeFps,
          undefined,
          { includeFrameDiffs: true },
        );
        const timeline = computeShotTimeline(storyboard);
        const classifyWindow = createTemporalWindowClassifier(storyboard, spikeFps, timeline);
        const intraShot = temporal.frameDiffs?.length
          ? measureIntraShotFlicker(
              temporal.frameDiffs,
              timeline.slice(1).map(({ startFrame }) => startFrame),
              spikeFps,
              classifyWindow,
            )
          : undefined;
        const flickerAlert = intraShot?.flickerAlert ?? temporal.flickerAlert;
        const intraShotStats = intraShot
          ? `, intraShotFlickerScore=${Number(intraShot.flickerScore.toFixed(3))}`
          : "";
        const maskedDiffs = intraShot?.maskedCount
          ? ` Masked ${intraShot.maskedCount} frame diff(s) in planned cut, transition, beat-impact or flash windows.`
          : "";
        addCheck(
          "temporal_flicker",
          "Temporal flicker",
          !flickerAlert,
          "Intra-shot flicker score < 6 and no strobe",
          `flickerScore=${temporal.flickerScore}, meanDiff=${temporal.meanFrameDiff}${intraShotStats}`,
          `${flickerAlert ? "Detected abnormal intra-shot luminance flicker or strobe" : "Measured using FFmpeg tblend+signalstats"}.${maskedDiffs}`,
          "warning",
        );
        // The temporal analyzer reports timestamps rounded to milliseconds.
        const { unexpected, masked, maskedBeatImpacts, maskedIntentionalFlashes } =
          classifyTemporalSpikes(
            temporal.diffSpikeTimestamps.map((time) => Math.round(time * spikeFps) / spikeFps),
            classifyWindow,
          );
        const diffusionPulldown = storyboard.productionTrack === "diffusion_cinema";
        const jitterTriggered = unexpected.length > (diffusionPulldown ? 8 : 1);
        const spikeTimes = `, unexpectedSpikes=${unexpected.length} [${unexpected.map((time) => time.toFixed(3)).join(", ")}]s, maskedCutSpikes=${masked.length} [${masked.map((time) => time.toFixed(3)).join(", ")}]s`;
        const beatImpactStats =
          maskedBeatImpacts.length > 0 ? `, maskedBeatImpacts=${maskedBeatImpacts.length}` : "";
        const flashStats =
          maskedIntentionalFlashes.length > 0
            ? `, maskedIntentionalFlashes=${maskedIntentionalFlashes.length}`
            : "";
        const beatImpactMessage =
          maskedBeatImpacts.length > 0
            ? ` Masked ${maskedBeatImpacts.length} beat-impact spike(s).`
            : "";
        const flashMessage =
          maskedIntentionalFlashes.length > 0
            ? ` Masked ${maskedIntentionalFlashes.length} intentional flash/freeze spike(s).`
            : "";
        const jitterMessage = jitterTriggered
          ? "Detected possible frame-jump jitter or Z-fighting spikes"
          : "Measured using FFmpeg scdet+tblend";
        addCheck(
          "temporal_jitter",
          "Temporal jitter",
          !jitterTriggered,
          diffusionPulldown
            ? "≤ 8 unexpected intra-shot spikes (diffusion pulldown tolerance)"
            : "fewer than 2 unexpected intra-shot spikes",
          `maxDiff=${temporal.maxFrameDiff}, spikes=${temporal.diffSpikeCount}, sceneChanges=${temporal.sceneChangeCount}${spikeTimes}${beatImpactStats}${flashStats}`,
          `${jitterMessage}. Found ${unexpected.length} unexpected intra-shot spike(s) and masked ${masked.length} cut/transition spike(s).${beatImpactMessage}${flashMessage}`,
          "warning",
        );
        addCheck(
          "temporal_freeze",
          "Temporal freeze",
          temporal.frozenRatio < 0.8 || probe.durationSec < 1,
          "< 80% frozen frames",
          `${(temporal.frozenRatio * 100).toFixed(1)}% (${temporal.freezeEvents} event(s))`,
          temporal.freezeEvents > 0
            ? "Detected static/frozen interval(s) using FFmpeg freezedetect"
            : "Measured using FFmpeg freezedetect",
          "warning",
        );
      } catch (error) {
        addCheck(
          "temporal_flicker",
          "Temporal flicker",
          false,
          "Intra-shot flicker score < 6 and no strobe",
          "Unavailable",
          errorMessage(error),
          "warning",
        );
      }
    }

    let silentRatio: number | undefined;
    let loudnessLufs: number | undefined;
    let truePeakDbtp: number | undefined;
    if (probe.hasAudio) {
      try {
        silentRatio = detectSilenceRatio(videoPath, probe.durationSec);
        addCheck(
          "silence_ratio",
          "Audio silence",
          silentRatio <= 0.95,
          "≤ 95%",
          `${(silentRatio * 100).toFixed(2)}%`,
          "Measured using FFmpeg silencedetect",
          "warning",
        );
      } catch (error) {
        addCheck(
          "silence_ratio",
          "Audio silence",
          false,
          "≤ 95%",
          "Unavailable",
          errorMessage(error),
          "warning",
        );
      }

      let loudnessError: string | undefined;
      try {
        const loudness = measureAudioLoudness(videoPath);
        loudnessLufs = loudness?.integratedLufs;
        truePeakDbtp = loudness?.truePeakDbtp;
        if (!loudness) loudnessError = "FFmpeg reported no integrated loudness above -70 LUFS";
      } catch (error) {
        loudnessError = errorMessage(error);
      }
      checks.push({
        id: "audio_loudness_ebur128",
        name: "Audio loudness (EBU R128)",
        ...evaluateLoudnessCheck({
          loudnessLufs,
          truePeakDbtp,
          strictDelivery,
          audioMasteringMode: storyboard.audioMasteringMode,
          loudnessError,
        }),
      });
    }

    const contactSheetRelativePath = `qc/${qcId}/contact-sheet.png`;
    let contactSheetSha256 = unavailableHash;
    let keyframeRelativePaths: string[] = [];
    let tripleReviewSheets: TripleReviewSheets | undefined;
    let crossShotStyleDrift: CrossShotStyleDrift | undefined;
    if (!probeError && probe.durationSec > 0 && storyboard.shots.length >= 3) {
      try {
        crossShotStyleDrift = measureCrossShotStyleDrift(videoPath, storyboard, probe.durationSec);
        if (crossShotStyleDrift) {
          addCheck(
            "cross_shot_style_drift",
            "Cross-shot style drift",
            crossShotStyleDrift.passed,
            "0 outlier shots (drift score < 2.8)",
            crossShotStyleDrift.passed
              ? `Max drift ${crossShotStyleDrift.maxDriftScore.toFixed(2)} across ${crossShotStyleDrift.sampledShotIds.length} shots`
              : `Outliers: ${crossShotStyleDrift.outlierShotIds.join(", ")} (max drift ${crossShotStyleDrift.maxDriftScore.toFixed(2)})`,
            crossShotStyleDrift.passed
              ? "Saturation, contrast, and edge density remain cohesive across shots"
              : "Detected visual style cliff across shots; inspect continuity-sheet.png",
            "warning",
          );
        }
      } catch (error) {
        addCheck(
          "cross_shot_style_drift",
          "Cross-shot style drift",
          false,
          "0 outlier shots (drift score < 2.8)",
          "Unavailable",
          errorMessage(error),
          "warning",
        );
      }
    }
    if (!probeError && probe.width > 0 && probe.durationSec > 0) {
      try {
        const fps = Math.max(1, probe.fps || expectedFps);
        const tailSec = Math.max(
          0,
          Math.min(
            probe.durationSec - 1 / fps,
            probe.durationSec - Math.min(0.15, Math.max(0.05, probe.durationSec * 0.08)),
          ),
        );
        const perShot = options?.sampleMode === "per_shot";
        const allTimestamps = perShot
          ? computePerShotSampleTimestamps(storyboard, probe.durationSec)
          : computeEvenSampleTimestamps(probe.durationSec, fps, 5);
        const sampledIndices =
          allTimestamps.length > 18
            ? selectStratifiedShotIndices(storyboard, allTimestamps.length)
            : undefined;
        const sampledTimestamps =
          sampledIndices?.map((index) => allTimestamps[index]!) ?? allTimestamps;
        const lastSec = sampledTimestamps.at(-1);
        const coversTail = lastSec !== undefined && Math.abs(lastSec - tailSec) <= 0.15;
        let sheetTimestamps = sampledTimestamps;
        if (!perShot && coversTail) {
          // Redistribute the five even samples to keep six tiles when the last covers the tail.
          sheetTimestamps = [
            ...computeEvenSampleTimestamps(tailSec || probe.durationSec, fps, 5),
            tailSec,
          ];
        } else if (!sampledTimestamps.includes(tailSec)) {
          sheetTimestamps = [...sampledTimestamps, tailSec].sort((a, b) => a - b);
        }
        const evidence = extractKeyframesAtTimestamps(videoPath, outDir, sheetTimestamps, {
          maxCols: sampledIndices ? 6 : 3,
        });
        if (sampledIndices) {
          fs.writeFileSync(
            path.join(outDir, "per-shot-sampling.json"),
            `${JSON.stringify(
              {
                totalShots: allTimestamps.length,
                sampledShotIndices: sampledIndices,
                sampledTimestampsSec: sampledTimestamps,
              },
              null,
              2,
            )}\n`,
            "utf8",
          );
        }
        contactSheetSha256 = sha256File(evidence.contactSheetPath).sha256;
        keyframeRelativePaths = evidence.keyframePaths.map((filename) =>
          relativeVideoPath(projectDir, filename),
        );
        if (options?.includeTripleSheets) {
          tripleReviewSheets = extractTripleReviewSheets(
            videoPath,
            outDir,
            storyboard,
            probe.durationSec,
            projectDir,
          );
        }
      } catch (error) {
        addCheck(
          "contact_sheet",
          "Contact sheet",
          false,
          "Generated",
          "Unavailable",
          errorMessage(error),
        );
      }
    }
    const state = checks.every((check) => check.passed || check.severity === "warning")
      ? "passed"
      : "failed";
    const report: QcReport = {
      qcId,
      projectId,
      projectRevision: project.revision,
      contentHash,
      videoRelativePath,
      videoSha256,
      expectedWidth,
      expectedHeight,
      expectedFps,
      expectedFrames,
      expectedDurationSec,
      requireAudio,
      probe,
      blackFrameRatio,
      silentRatio,
      loudnessLufs,
      truePeakDbtp,
      contactSheetRelativePath,
      contactSheetSha256,
      keyframeRelativePaths,
      tailHoldKeyframeRelativePath: keyframeRelativePaths.at(-1),
      ...(tripleReviewSheets ? { tripleReviewSheets } : {}),
      ...(crossShotStyleDrift ? { crossShotStyleDrift } : {}),
      highMotionRiskShotIds,
      checks,
      state,
      unverifiedItems: [
        ...unverifiedItems,
        ...(noBgmConstraint
          ? [
              "Native diffusion audio requires listening or classifier confirmation because static silence checks cannot prove the absence of melody in AI-generated audio.",
            ]
          : []),
      ],
      createdAt: new Date().toISOString(),
    };
    if (
      this.workspace.computeLiveContentHash(projectId) !== contentHash ||
      (fileExists && (!isFile(videoPath) || sha256File(videoPath).sha256 !== videoSha256))
    ) {
      throw new Error(`Project ${projectId} or its video changed during QC`);
    }

    const isExternalVideo = options?.videoPath !== undefined && videoPath !== latestPath;
    fs.mkdirSync(outDir, { recursive: true });
    const json = `${JSON.stringify(QcReportSchema.parse(report), null, 2)}\n`;
    fs.writeFileSync(path.join(outDir, "qc.json"), json);
    if (!isExternalVideo) {
      const latestTemp = path.join(path.dirname(outDir), `${qcId}.latest.tmp`);
      fs.writeFileSync(latestTemp, json);
      try {
        fs.renameSync(latestTemp, path.join(path.dirname(outDir), "latest.json"));
      } finally {
        fs.rmSync(latestTemp, { force: true });
      }
      const current = this.workspace.loadProject(projectId);
      this.workspace.saveProject(
        { ...current, latestQcId: qcId, status: state === "passed" ? "qc_passed" : "qc_failed" },
        false,
      );
    }
    return report;
  }

  showQc(projectId: string): QcShowResult {
    const { projectDir } = this.workspace.getProjectPaths(projectId);
    const latest = resolveContainedPath(projectDir, "qc/latest.json");
    const report = QcReportSchema.parse(JSON.parse(fs.readFileSync(latest, "utf8")));
    let staleReason: string | undefined;
    try {
      if (report.projectId !== projectId) {
        staleReason = `QC belongs to project ${report.projectId}`;
      } else if (this.workspace.computeLiveContentHash(projectId) !== report.contentHash) {
        staleReason = "Project content changed since QC";
      } else {
        const video = path.isAbsolute(report.videoRelativePath)
          ? report.videoRelativePath
          : resolveContainedPath(projectDir, report.videoRelativePath);
        const sheet = resolveContainedPath(projectDir, report.contactSheetRelativePath);
        for (const [name, filename, sha256] of [
          ["Video", video, report.videoSha256],
          ["Contact sheet", sheet, report.contactSheetSha256],
        ] as const) {
          if (!isFile(filename)) {
            staleReason = `${name} is missing: ${filename}`;
            break;
          }
          if (sha256File(filename).sha256 !== sha256) {
            staleReason = `${name} SHA256 changed: ${filename}`;
            break;
          }
        }
      }
    } catch (error) {
      staleReason = `QC evidence could not be verified: ${errorMessage(error)}`;
    }
    return {
      recordedState: report.state,
      effectiveState: staleReason ? "stale" : report.state,
      validForCurrentProject: !staleReason,
      staleReason,
      report,
    };
  }
}
