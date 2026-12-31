import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { readDiffusionDefaults } from "../../../../../platform/config/diffusionDefaultsStore.js";
import {
  GenreGrammarSchema,
  MetaPromptBriefSchema,
  ProjectBibleSchema,
  PromptSpecInputSchema,
  TargetCapabilityDescriptorSchema,
  VideoVisualDriverSchema,
} from "../../../../../platform/contracts/index.js";
import { platformShortId } from "../../../../../platform/core/hash.js";
import {
  adaptPromptForTarget,
  compilePromptSpec,
} from "../../../../../platform/prompt/compiler.js";
import {
  buildMetaPromptExpansionContract,
  evaluateMetaPromptEnrichment,
  evaluatePromptGate,
} from "../../../../../platform/prompt/methodology.js";
import { buildRoleExecutionRoster } from "../../../../../platform/roles/shared/index.js";
import { PromptBlueprintInputSchema } from "../../shared/contracts/index.js";
import { resolveContainedPath } from "../../shared/paths.js";
import {
  compileStoryboardShotPrompts,
  videoPromptSpecToCinematicBlueprint,
} from "../../shared/promptBridge.js";
import { compilePromptBlueprint } from "../../shared/promptCompiler/index.js";
import {
  buildDiffusionProviderRoster,
  resolveEffectiveDiffusionParams,
} from "../../video-diffusion/diffusionDefaults.js";
import {
  describeVideoProviderCapabilities,
  routeShotVisualDriver,
} from "../../video-diffusion/videoGenProviders.js";
import { loadJsonArg, type MediaHandlerContext, type MediaToolOutcome } from "./context.js";

export function createPromptHandlers(
  ctx: MediaHandlerContext,
): Record<string, (args: Record<string, unknown>) => Promise<MediaToolOutcome>> {
  const { options, repoRoot, dataRoot, store, workspace, readLegacyConfig } = ctx;
  return {
    prompt_manage: async (args) => {
      const action = String(args.action ?? "evaluate");
      if (action === "expand_contract") {
        const rawBrief = loadJsonArg<Record<string, unknown>>(
          args.brief,
          args.briefFilePath,
          "brief",
        );
        const projectIdStr =
          typeof args.projectId === "string" && args.projectId.trim()
            ? args.projectId.trim()
            : undefined;
        let lockedProposal: Record<string, unknown> | undefined;
        let lockedPreservedConstraints: string[] = [];
        let lockedRichNotes: string | undefined;
        if (projectIdStr) {
          const lockedBundle = store
            .listProposalBundles({ projectId: projectIdStr })
            .find((b) => Boolean(b.selectedProposalId));
          if (lockedBundle?.selectedProposalId) {
            const option = lockedBundle.bundle.proposals.find(
              (p) => p.id === lockedBundle.selectedProposalId,
            );
            if (option) {
              lockedProposal = {
                bundleId: lockedBundle.id,
                selectedProposalId: lockedBundle.selectedProposalId,
                title: option.title,
                thematicLens: option.thematicLens,
                styleDirection: option.styleDirection,
                visualWorld: option.visualWorld,
                lookAndCraft: option.lookAndCraft,
                cinematography: option.cinematography,
                audioDirection: option.audioDirection,
                flowStructure: option.flowStructure,
                userIntentAnchor: lockedBundle.bundle.userIntentAnchor,
                preservedUserConstraints: option.preservedUserConstraints,
                creativeExpansions: option.creativeExpansions,
                roleModelPlan: option.roleModelPlan ?? lockedBundle.bundle.roleModelPlan,
                ...(lockedBundle.selectionNotes
                  ? { selectionNotes: lockedBundle.selectionNotes }
                  : {}),
              };
              lockedPreservedConstraints = [
                ...new Set([
                  ...(lockedBundle.bundle.userIntentAnchor?.preservedConstraints ?? []),
                  ...(option.preservedUserConstraints ?? []),
                ]),
              ];
              const noteParts: string[] = [
                `Locked direction '${option.title}': ${option.styleDirection}`,
              ];
              if (option.thematicLens) noteParts.push(`Thematic lens: ${option.thematicLens}`);
              if (option.visualWorld?.medium) {
                noteParts.push(`Visual medium: ${option.visualWorld.medium}`);
              }
              if (option.visualWorld?.typographyVoice) {
                noteParts.push(`Typography: ${option.visualWorld.typographyVoice}`);
              }
              if (option.lookAndCraft?.microSurface) {
                noteParts.push(`Micro-surface: ${option.lookAndCraft.microSurface}`);
              }
              if (option.lookAndCraft?.lightingArchitecture) {
                noteParts.push(`Lighting: ${option.lookAndCraft.lightingArchitecture}`);
              }
              if (option.lookAndCraft?.colorArc) {
                noteParts.push(`Color arc: ${option.lookAndCraft.colorArc}`);
              }
              if (option.cinematography?.shotScaleMix || option.cinematography?.cameraLanguage) {
                noteParts.push(
                  `Cinematography: ${[option.cinematography.shotScaleMix, option.cinematography.cameraLanguage, option.cinematography.opticalLook, option.cinematography.pacingAndMotion].filter(Boolean).join("; ")}`,
                );
              }
              if (option.audioDirection?.musicRole || option.audioDirection?.climaxSoundDesign) {
                noteParts.push(
                  `Audio: ${[option.audioDirection.musicRole, option.audioDirection.climaxSoundDesign, option.audioDirection.narrationBalance].filter(Boolean).join("; ")}`,
                );
              }
              if (option.flowStructure.length > 0) {
                noteParts.push(`Flow: ${option.flowStructure.join(" -> ")}`);
              }
              if (lockedBundle.selectionNotes) {
                noteParts.push(`User selection notes: ${lockedBundle.selectionNotes}`);
              }
              lockedRichNotes = noteParts.join("\n").slice(0, 4000);
            }
          }
        }
        const existingConstraints = Array.isArray(rawBrief.preservedConstraints)
          ? rawBrief.preservedConstraints.filter((c): c is string => typeof c === "string")
          : [];
        const mergedPreserved = [
          ...new Set([...existingConstraints, ...lockedPreservedConstraints]),
        ];
        const seededBrief = lockedProposal
          ? {
              ...rawBrief,
              ...(!rawBrief.userStyleNotes && lockedRichNotes
                ? { userStyleNotes: lockedRichNotes }
                : {}),
              ...(mergedPreserved.length > 0 ? { preservedConstraints: mergedPreserved } : {}),
            }
          : rawBrief;
        const brief = MetaPromptBriefSchema.parse(seededBrief);
        const contract = buildMetaPromptExpansionContract(brief);
        const roleExecutionRoster = buildRoleExecutionRoster({
          repoRoot,
          configPath: options.legacyPluginsConfigPath,
        });
        const diffusionRoster = buildDiffusionProviderRoster({
          dataRoot,
          providers: readLegacyConfig().videoProviders,
        });
        return {
          data: lockedProposal
            ? { ...contract, lockedProposal, roleExecutionRoster, diffusionRoster }
            : { ...contract, roleExecutionRoster, diffusionRoster },
        };
      }
      if (action === "list") {
        return {
          data: {
            specs: store.listPromptSpecs({
              projectId: typeof args.projectId === "string" ? args.projectId : undefined,
              domain: args.domain === "image" || args.domain === "video" ? args.domain : undefined,
            }),
          },
        };
      }
      if (action === "get") {
        const found = store.getPromptSpec(String(args.specId ?? ""));
        if (!found) throw new Error(`Prompt spec '${String(args.specId)}' not found`);
        return { data: found };
      }
      if (action === "compile_blueprint") {
        const rawBlueprint = loadJsonArg(args.blueprint, args.blueprintFilePath, "blueprint");
        const blueprintInput =
          rawBlueprint &&
          typeof rawBlueprint === "object" &&
          !Array.isArray(rawBlueprint) &&
          typeof args.includeExamplePacks === "boolean"
            ? {
                ...(rawBlueprint as Record<string, unknown>),
                includeExamplePacks: args.includeExamplePacks,
              }
            : rawBlueprint;
        const blueprint = PromptBlueprintInputSchema.parse(blueprintInput);
        const styleBible =
          typeof args.projectId === "string" && args.inheritStyleBible !== false
            ? workspace.loadProject(args.projectId).storyboard.styleBible
            : undefined;
        return {
          data: compilePromptBlueprint(blueprint, { repoRoot, styleBible }),
        };
      }
      if (action === "compile_storyboard") {
        const project = workspace.loadProject(String(args.projectId ?? ""));
        const videoProviders = readLegacyConfig().videoProviders;
        const defaultsData = readDiffusionDefaults(dataRoot);
        const storyboardShotById = new Map(project.storyboard.shots.map((s) => [s.id, s]));
        let storyboardTarget = args.target
          ? TargetCapabilityDescriptorSchema.parse(args.target)
          : undefined;
        if (!storyboardTarget && typeof args.videoProviderId === "string") {
          const provider = videoProviders.find((entry) => entry.id === args.videoProviderId);
          if (!provider) {
            throw new Error(`Unknown videoProviderId '${args.videoProviderId}' in videoProviders.`);
          }
          storyboardTarget = describeVideoProviderCapabilities(provider);
        }
        const compiled = compileStoryboardShotPrompts(project.storyboard, {
          references: project.references,
          genreGrammar: Array.isArray(args.genreGrammar)
            ? z.array(GenreGrammarSchema).parse(args.genreGrammar)
            : undefined,
          sceneLock: typeof args.sceneLock === "string" ? args.sceneLock : undefined,
          defaultVisualDriver:
            typeof args.defaultVisualDriver === "string"
              ? VideoVisualDriverSchema.parse(args.defaultVisualDriver)
              : undefined,
          target: storyboardTarget,
        });
        const masterByShotId = new Map<
          string,
          { masterId: string; durationSec?: number; mode?: string; providerId?: string }
        >();
        for (const master of project.storyboard.masterPlan ?? []) {
          for (const cut of master.cuts ?? []) {
            masterByShotId.set(cut.shotId, {
              masterId: master.masterId,
              durationSec: master.durationSec,
              mode: master.mode,
              providerId: master.providerId,
            });
          }
        }
        const routing = compiled.spec.shots.map((shot) =>
          routeShotVisualDriver(shot, videoProviders, masterByShotId.get(shot.id)),
        );
        const routeByShotId = new Map(routing.map((item) => [item.shotId, item]));
        const enrichmentAudit = evaluateMetaPromptEnrichment(compiled.spec, compiled.bible, {
          requirePerSceneReference: args.requirePerSceneReference !== false,
          allowCodeOnlyExemption: args.allowCodeOnlyExemption !== false,
        });
        const gateMode =
          args.gateMode === "strict" || args.enforceGate === true ? "strict" : "advisory";
        const gate = evaluatePromptGate(enrichmentAudit, { mode: gateMode });
        if (gateMode === "strict" && !gate.passed && args.allowGateOverride !== true) {
          throw new Error(
            `Prompt gate blocked storyboard '${project.id}' (overall=${gate.overallScore}/${gate.minOverallScore}, blockingDimensions=[${gate.blockingDimensions.join(", ")}]): ${gate.blockers.join("; ")} (enrich the storyboard or pass gateMode='advisory' / allowGateOverride=true).`,
          );
        }
        const shotSpecById = new Map(compiled.spec.shots.map((s) => [s.id, s]));
        const combinedAntiDrift = [
          ...new Set([
            ...(compiled.spec.antiDriftNegatives ?? []),
            ...(compiled.bible?.antiDriftNegatives ?? []),
            ...(project.storyboard.antiDriftNegatives ?? []),
            ...(project.storyboard.styleBible?.antiDriftNegatives ?? []),
          ]),
        ];
        const diffusionShots: Record<string, Record<string, unknown>> = {};
        const routedShotEntries = Object.fromEntries(
          compiled.shotPackages.map((entry) => {
            const shotSpec = shotSpecById.get(entry.shotId);
            const decision = routeByShotId.get(entry.shotId);
            const resolvedDriver = decision?.resolvedDriver ?? "code_motion";
            const isDiffusion = resolvedDriver.startsWith("diffusion_");
            if (isDiffusion && shotSpec) {
              const targetDescriptor =
                storyboardTarget ??
                (decision?.providerId
                  ? (() => {
                      const provider = videoProviders.find((p) => p.id === decision.providerId);
                      return provider ? describeVideoProviderCapabilities(provider) : undefined;
                    })()
                  : undefined);
              const targetModelMode =
                resolvedDriver === "diffusion_first_last"
                  ? "first_last_frame"
                  : resolvedDriver === "diffusion_full_ref"
                    ? "full_ref"
                    : resolvedDriver === "diffusion_t2v"
                      ? "text_to_video"
                      : "single_i2v";
              const singleShotSpec = {
                ...compiled.spec,
                title: shotSpec.title,
                totalDurationSec: shotSpec.durationSec,
                shots: [{ ...shotSpec, startSec: 0 }],
              };
              const blueprint = videoPromptSpecToCinematicBlueprint(
                singleShotSpec,
                compiled.bible,
                { targetModelMode },
              );
              const trackB = compilePromptBlueprint(blueprint, {
                repoRoot,
                styleBible: project.storyboard.styleBible,
              });
              const adapted = targetDescriptor
                ? adaptPromptForTarget(
                    {
                      ...entry.compiled,
                      positivePrompt: trackB.prompt,
                      negativePrompt: trackB.negativePrompt,
                    },
                    targetDescriptor,
                  )
                : {
                    ...entry.compiled,
                    positivePrompt: trackB.prompt,
                    negativePrompt: trackB.negativePrompt,
                  };
              const sourceShot = storyboardShotById.get(entry.shotId);
              const resolvedProviderObj = decision?.providerId
                ? videoProviders.find((p) => p.id === decision.providerId)
                : targetDescriptor?.providerId
                  ? videoProviders.find((p) => p.id === targetDescriptor.providerId)
                  : undefined;
              const effectiveDiffusion = resolvedProviderObj
                ? resolveEffectiveDiffusionParams({
                    provider: resolvedProviderObj,
                    defaults: defaultsData,
                    shot: {
                      ...(sourceShot?.diffusionParams ?? {}),
                      ...(decision?.videoMode && !sourceShot?.diffusionParams?.mode
                        ? { mode: decision.videoMode }
                        : {}),
                      ...(shotSpec.durationSec !== undefined &&
                      sourceShot?.diffusionParams?.durationSec === undefined
                        ? { durationSec: shotSpec.durationSec }
                        : {}),
                    },
                    storyboard: project.storyboard.diffusionDefaults,
                  })
                : undefined;
              const diffusionPackage = {
                track: "cinematic_motion" as const,
                providerId: decision?.providerId ?? targetDescriptor?.providerId,
                videoMode: decision?.videoMode,
                targetModelMode,
                ...(effectiveDiffusion?.effective.model
                  ? { model: effectiveDiffusion.effective.model }
                  : {}),
                ...(effectiveDiffusion?.effective.durationSec !== undefined
                  ? { durationSec: effectiveDiffusion.effective.durationSec }
                  : {}),
                ...(effectiveDiffusion?.effective.aspectRatio
                  ? { aspectRatio: effectiveDiffusion.effective.aspectRatio }
                  : {}),
                ...(effectiveDiffusion?.effective.resolution
                  ? { resolution: effectiveDiffusion.effective.resolution }
                  : {}),
                ...(effectiveDiffusion?.effective.stage
                  ? { stage: effectiveDiffusion.effective.stage }
                  : {}),
                ...(effectiveDiffusion?.effective.enableAudio !== undefined
                  ? { enableAudio: effectiveDiffusion.effective.enableAudio }
                  : {}),
                ...(effectiveDiffusion?.effective.noWatermark !== undefined
                  ? { noWatermark: effectiveDiffusion.effective.noWatermark }
                  : {}),
                ...(effectiveDiffusion?.effective.hdr
                  ? { hdr: effectiveDiffusion.effective.hdr }
                  : {}),
                ...(effectiveDiffusion?.effective.imageCount !== undefined
                  ? { imageCount: effectiveDiffusion.effective.imageCount }
                  : {}),
                ...(effectiveDiffusion?.effective.keepOriginalSound !== undefined
                  ? { keepOriginalSound: effectiveDiffusion.effective.keepOriginalSound }
                  : {}),
                ...(effectiveDiffusion?.effective.workflowId
                  ? { workflowId: effectiveDiffusion.effective.workflowId }
                  : {}),
                ...(effectiveDiffusion?.effective.seed !== undefined
                  ? { seed: effectiveDiffusion.effective.seed }
                  : {}),
                ...(effectiveDiffusion?.paramSources
                  ? { paramSources: effectiveDiffusion.paramSources }
                  : {}),
                positivePrompt: adapted.positivePrompt,
                negativePrompt: adapted.negativePrompt,
                referenceBindings: adapted.referenceBindings,
                adaptationsApplied: adapted.adaptationsApplied,
                lintIssues: trackB.lintIssues,
                executionTokens: entry.compiled.executionTokens
                  ? {
                      forDiffusion: entry.compiled.executionTokens.forDiffusion,
                      forVisualReviewer: entry.compiled.executionTokens.forVisualReviewer,
                    }
                  : undefined,
              };
              diffusionShots[entry.shotId] = diffusionPackage;
              return [
                entry.shotId,
                {
                  route: "video_diffusion" as const,
                  visualDriver: entry.visualDriver,
                  resolvedDriver,
                  positivePrompt: diffusionPackage.positivePrompt,
                  negativePrompt: diffusionPackage.negativePrompt,
                  ...(diffusionPackage.executionTokens
                    ? { executionTokens: diffusionPackage.executionTokens }
                    : {}),
                  diffusionPackage,
                  ...(shotSpec.handoff ? { handoff: shotSpec.handoff } : {}),
                },
              ];
            }
            const codePackage = {
              positivePrompt: entry.compiled.positivePrompt,
              ...(entry.compiled.executionTokens
                ? {
                    executionTokens: {
                      forRemotion: entry.compiled.executionTokens.forRemotion,
                      forVisualReviewer: entry.compiled.executionTokens.forVisualReviewer,
                    },
                  }
                : {}),
              ...(shotSpec?.handoff ? { handoff: shotSpec.handoff } : {}),
              ...(shotSpec?.subtitlePolicy ? { subtitlePolicy: shotSpec.subtitlePolicy } : {}),
            };
            return [
              entry.shotId,
              {
                route: "video_code" as const,
                visualDriver: entry.visualDriver,
                resolvedDriver,
                positivePrompt: entry.compiled.positivePrompt,
                negativePrompt: entry.compiled.negativePrompt,
                ...(codePackage.executionTokens
                  ? { executionTokens: codePackage.executionTokens }
                  : {}),
                codePackage,
                ...(shotSpec?.handoff ? { handoff: shotSpec.handoff } : {}),
              },
            ];
          }),
        );
        let persistedCompiledPath: string | undefined;
        let persistedDiffusionShotsPath: string | undefined;
        if (args.persist !== false) {
          const { projectDir } = workspace.getProjectPaths(project.id);
          const targetFile = resolveContainedPath(projectDir, "prompts/compiled-storyboard.json");
          fs.mkdirSync(path.dirname(targetFile), { recursive: true });
          const compiledAt = new Date().toISOString();
          const persistedPayload = {
            compiledAt,
            gate,
            enrichmentAudit,
            bible: compiled.bible,
            ...(compiled.storyboardPackage.executionTokens
              ? { executionTokens: compiled.storyboardPackage.executionTokens }
              : {}),
            ...(combinedAntiDrift.length > 0 ? { antiDriftNegatives: combinedAntiDrift } : {}),
            shots: routedShotEntries,
          };
          fs.writeFileSync(targetFile, `${JSON.stringify(persistedPayload, null, 2)}\n`, "utf8");
          const specFile = resolveContainedPath(projectDir, "prompts/compiled-spec.json");
          fs.writeFileSync(
            specFile,
            `${JSON.stringify(
              {
                compiledAt,
                domain: "video",
                projectId: project.id,
                gate,
                enrichmentAudit,
                bible: compiled.bible,
                spec: compiled.spec,
                positivePrompt: compiled.storyboardPackage.positivePrompt,
                negativePrompt: compiled.storyboardPackage.negativePrompt,
                ...(compiled.storyboardPackage.executionTokens
                  ? { executionTokens: compiled.storyboardPackage.executionTokens }
                  : {}),
                ...(combinedAntiDrift.length > 0 ? { antiDriftNegatives: combinedAntiDrift } : {}),
              },
              null,
              2,
            )}\n`,
            "utf8",
          );
          persistedCompiledPath = targetFile;
          if (Object.keys(diffusionShots).length > 0) {
            persistedDiffusionShotsPath = resolveContainedPath(
              projectDir,
              "prompts/compiled-diffusion-shots.json",
            );
            fs.writeFileSync(
              persistedDiffusionShotsPath,
              `${JSON.stringify(
                {
                  compiledAt,
                  projectId: project.id,
                  track: "cinematic_motion",
                  shots: diffusionShots,
                },
                null,
                2,
              )}\n`,
              "utf8",
            );
          }
        }
        return {
          data: {
            ...compiled,
            routing,
            routedShots: routedShotEntries,
            enrichmentAudit,
            audit: enrichmentAudit,
            gate,
            ...(persistedCompiledPath ? { persistedCompiledPath } : {}),
            ...(persistedDiffusionShotsPath ? { persistedDiffusionShotsPath } : {}),
          },
        };
      }

      const spec = PromptSpecInputSchema.parse(loadJsonArg(args.spec, args.specFilePath, "spec"));
      const effectiveBible = args.bible ? ProjectBibleSchema.parse(args.bible) : undefined;
      let effectiveTarget = args.target
        ? TargetCapabilityDescriptorSchema.parse(args.target)
        : undefined;
      if (!effectiveTarget && typeof args.videoProviderId === "string") {
        const provider = readLegacyConfig().videoProviders.find(
          (entry) => entry.id === args.videoProviderId,
        );
        if (!provider) {
          throw new Error(`Unknown videoProviderId '${args.videoProviderId}' in videoProviders.`);
        }
        effectiveTarget = describeVideoProviderCapabilities(provider);
      }

      if (action === "evaluate") {
        const audit = evaluateMetaPromptEnrichment(spec, effectiveBible, {
          requirePerSceneReference: args.requirePerSceneReference !== false,
          allowCodeOnlyExemption: args.allowCodeOnlyExemption !== false,
        });
        const gateMode = args.gateMode === "advisory" ? "advisory" : "strict";
        const gate = evaluatePromptGate(audit, { mode: gateMode });
        return {
          data: {
            ...audit,
            gate,
          },
        };
      }
      if (action === "compile_spec") {
        return {
          data: compilePromptSpec(spec, { bible: effectiveBible, target: effectiveTarget }),
        };
      }
      if (action === "save") {
        const compiled = compilePromptSpec(spec, {
          bible: effectiveBible,
          target: effectiveTarget,
        });
        const audit = evaluateMetaPromptEnrichment(spec, effectiveBible, {
          requirePerSceneReference: args.requirePerSceneReference !== false,
          allowCodeOnlyExemption: args.allowCodeOnlyExemption !== false,
        });
        const gateMode =
          args.gateMode === "strict" || args.enforceGate === true ? "strict" : "advisory";
        const gate = evaluatePromptGate(audit, { mode: gateMode });
        if (gateMode === "strict" && !gate.passed && args.allowGateOverride !== true) {
          throw new Error(
            `Prompt gate blocked prompt_manage(save) (overall=${gate.overallScore}/${gate.minOverallScore}, blockingDimensions=[${gate.blockingDimensions.join(", ")}]): ${gate.blockers.join("; ")} (enrich the spec or pass gateMode='advisory' / allowGateOverride=true).`,
          );
        }
        const record = store.savePromptSpec({
          id: typeof args.specId === "string" ? args.specId : platformShortId("spec"),
          projectId: String(args.projectId ?? "media-default"),
          title: String(args.title ?? "Media Prompt Spec"),
          bible: effectiveBible,
          spec,
          compiled,
        });
        let persistedSpecPath: string | undefined;
        if (typeof args.projectId === "string" && args.projectId.trim()) {
          try {
            const { projectDir } = workspace.getProjectPaths(args.projectId.trim());
            if (fs.statSync(projectDir, { throwIfNoEntry: false })?.isDirectory()) {
              const specFile = resolveContainedPath(projectDir, "prompts/compiled-spec.json");
              fs.mkdirSync(path.dirname(specFile), { recursive: true });
              fs.writeFileSync(
                specFile,
                `${JSON.stringify(
                  {
                    compiledAt: compiled.createdAt,
                    domain: spec.domain,
                    projectId: args.projectId.trim(),
                    specId: record.id,
                    gate,
                    enrichmentAudit: audit,
                    bible: effectiveBible,
                    spec,
                    positivePrompt: compiled.positivePrompt,
                    negativePrompt: compiled.negativePrompt,
                    ...(compiled.executionTokens
                      ? { executionTokens: compiled.executionTokens }
                      : {}),
                  },
                  null,
                  2,
                )}\n`,
                "utf8",
              );
              persistedSpecPath = specFile;
            }
          } catch {
            // Optional projectDir persistence when projectId is not yet an active video workspace.
          }
        }
        return {
          data: {
            record,
            audit,
            enrichmentAudit: audit,
            gate,
            ...(persistedSpecPath ? { persistedSpecPath } : {}),
          },
        };
      }
      throw new Error(`Unknown prompt_manage action '${action}'`);
    },
  };
}
