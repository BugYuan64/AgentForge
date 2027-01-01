import fs from "node:fs";
import path from "node:path";
import { sha256FileStream } from "../../../../../platform/core/hash.js";
import { summarizeAsyncRoleJob } from "../../../../../platform/roles/shared/asyncJobs.js";
import { readWebH5Workspace, validateWebH5Workspace } from "../../engines/webH5/webH5Workspace.js";
import {
  isFile,
  readGameWorkspace,
  resolveGamePath,
  validateGodotWorkspace,
} from "../../gameWorkspace.js";
import {
  computeGameWorkspaceContentHash,
  GameJobLedger,
  resolveGameStateDir,
} from "../../shared/gameJobLedger.js";
import { showGameQc } from "../../shared/gameQc.js";
import {
  cleanupGameWorkspace,
  findLatestPersistedCaptures,
  getGameAdvisories,
  getLatestCurrentHeadlessOutcome,
  loadGameRoleProvenance,
  readGameDesignManifest,
  readGameVisualReviews,
} from "../../shared/gameService.js";
import type { GameHandlerContext, GameHandlerFn } from "./context.js";

export function createProjectHandlers(ctx: GameHandlerContext): Record<string, GameHandlerFn> {
  const { roleJobManager, resolveGodotProjectRoot, detectWorkspaceEngine } = ctx;

  return {
    game_project: async (args) => {
      const action = String(args.action ?? "status");
      const projectId = String(args.projectId ?? "");
      if (!projectId) throw new Error("game_project requires 'projectId'");
      const workspaceId = String(args.workspaceId ?? "main");
      const root = resolveGodotProjectRoot("game_project", projectId, workspaceId, args);
      const exists = fs.existsSync(root);

      if (action === "role_jobs") {
        const jobs = roleJobManager
          .listJobs({ domain: "game", projectId })
          .map(summarizeAsyncRoleJob);
        return { data: { action, projectId, total: jobs.length, jobs } };
      }

      if (action === "provenance") {
        const entries = exists ? loadGameRoleProvenance(root) : [];
        const directorRuns = entries.filter((e) => e.role === "director").length;
        const workerRuns = entries.filter((e) => e.role === "worker").length;
        const visualReviewerRuns = entries.filter((e) => e.role === "visual_reviewer").length;
        const usedExecutors = [
          ...new Set(entries.map((e) => e.executorId).filter((v): v is string => Boolean(v))),
        ];
        const usedModels = [
          ...new Set(entries.map((e) => e.model).filter((v): v is string => Boolean(v))),
        ];
        return {
          data: {
            action,
            projectId,
            root,
            summary: {
              totalEntries: entries.length,
              directorRuns,
              workerRuns,
              visualReviewerRuns,
              usedExecutors,
              usedModels,
              hasAllThreeRoles: directorRuns > 0 && workerRuns > 0 && visualReviewerRuns > 0,
            },
            entries,
          },
        };
      }

      if (action === "cleanup") {
        return {
          data: cleanupGameWorkspace({
            projectId,
            projectRoot: root,
            options: {
              tempCaptures: args.tempCaptures !== false,
              godotCache: args.godotCache === true,
              failedExports: args.failedExports === true,
              supersededExports: args.supersededExports === true,
              orphanExports: args.orphanExports === true,
              unusedAssets: args.unusedAssets === true,
              dryRun: args.dryRun !== false,
            },
          }),
        };
      }

      const engineId = exists ? detectWorkspaceEngine(root) : undefined;
      const webWs = exists ? readWebH5Workspace(root) : undefined;
      const godotWs = exists && !webWs ? readGameWorkspace(root) : undefined;
      const workspace = webWs ?? godotWs;

      if (action === "assets") {
        const rawAssets = workspace?.assets ?? [];
        const assets = rawAssets.map((asset) => {
          let existsOnDisk = false;
          let liveSha256: string | undefined;
          let bytes: number | undefined;
          try {
            const abs = resolveGamePath(root, asset.relativePath);
            if (isFile(abs)) {
              existsOnDisk = true;
              const digest = sha256FileStream(abs);
              liveSha256 = digest.sha256;
              bytes = digest.size;
            }
          } catch {
            // Invalid path stays marked missing.
          }
          return {
            ...asset,
            existsOnDisk,
            ...(bytes !== undefined ? { bytes } : {}),
            ...(liveSha256 ? { liveSha256 } : {}),
            ...(asset.sha256 && liveSha256
              ? { sha256Matches: asset.sha256.toLowerCase() === liveSha256.toLowerCase() }
              : {}),
          };
        });
        return {
          data: {
            action,
            projectId,
            workspaceId,
            root,
            engineId: engineId ?? null,
            total: assets.length,
            assets,
          },
        };
      }

      if (action === "status" || action === "info") {
        if (!exists || !workspace) {
          return {
            data: {
              action,
              projectId,
              workspaceId,
              root,
              initialized: false,
              engineId: null,
            },
          };
        }
        const effectiveEngine = webWs ? "web_h5" : "godot4";
        const contentHash = computeGameWorkspaceContentHash(root);
        const lint =
          effectiveEngine === "web_h5"
            ? validateWebH5Workspace(root)
            : validateGodotWorkspace(root);
        const manifest = readGameDesignManifest(root);
        const qc = showGameQc(root);
        const latestHeadless = getLatestCurrentHeadlessOutcome(root);
        const captures = findLatestPersistedCaptures(root);
        const reviews = readGameVisualReviews(root);
        const ledger = new GameJobLedger(resolveGameStateDir(root));
        const receipt = ledger.readSliceReceipt();
        const jobs = ledger.list();
        const roleJobs = roleJobManager
          .listJobs({ domain: "game", projectId })
          .map(summarizeAsyncRoleJob);
        const advisories =
          effectiveEngine === "godot4" ? getGameAdvisories({ projectRoot: root }) : [];
        return {
          data: {
            action,
            projectId,
            workspaceId,
            root,
            initialized: true,
            engineId: effectiveEngine,
            revision: workspace.revision,
            contentHash,
            workspace:
              effectiveEngine === "web_h5" && webWs
                ? {
                    engine: webWs.engine,
                    renderer: webWs.renderer,
                    dimension: webWs.dimension,
                    viewportProfile: webWs.viewportProfile,
                    viewportSize: webWs.viewportSize,
                    entryHtml: webWs.entryHtml,
                    entryScript: webWs.entryScript,
                    bundleBudgetKb: webWs.bundleBudgetKb,
                    scripts: webWs.scripts,
                    tests: webWs.tests,
                    assetsCount: webWs.assets.length,
                  }
                : godotWs
                  ? {
                      engine: godotWs.engine,
                      dimension: godotWs.dimension,
                      mainScene: godotWs.mainScene,
                      viewportSize: godotWs.viewportSize,
                      renderingMethod: godotWs.renderingMethod,
                      scenesCount: godotWs.scenes.length,
                      scriptsCount: godotWs.scripts.length,
                      assetsCount: godotWs.assets.length,
                    }
                  : null,
            manifest: manifest
              ? {
                  engineId: manifest.engineId,
                  dimension: manifest.dimension,
                  genre: manifest.genre,
                  coreLoop: manifest.coreLoop,
                  specId: manifest.specId,
                }
              : null,
            lint,
            qc: qc
              ? {
                  qcId: qc.qcId,
                  effectiveState: qc.effectiveState,
                  checksCount: qc.checks.length,
                  unverifiedItems: qc.unverifiedItems,
                }
              : null,
            latestHeadless: latestHeadless ?? null,
            captures: {
              count: captures.capturePaths.length,
              hasHitboxOverlay: captures.hasHitboxOverlay,
              hasMotionStrip: Boolean(captures.motionStripPath),
              hasTelemetry: Boolean(captures.telemetryPath),
            },
            latestReview: reviews.at(-1)
              ? {
                  reviewId: reviews.at(-1)!.reviewId,
                  round: reviews.at(-1)!.round,
                  verdict: reviews.at(-1)!.verdict,
                  blockingCount: reviews.at(-1)!.blockingCount,
                }
              : null,
            sliceReceipt: receipt
              ? {
                  jobId: receipt.jobId,
                  verdict: receipt.verdict,
                  captureVerdict: receipt.captureVerdict,
                  headlessPassed: receipt.headlessPassed,
                  stale: receipt.contentHash.toLowerCase() !== contentHash.toLowerCase(),
                }
              : null,
            jobCount: jobs.length,
            activeRoleJobs: roleJobs.filter((j) => j.status === "running" || j.status === "queued")
              .length,
            hasLatestReport: isFile(path.join(resolveGameStateDir(root), "reports", "latest.json")),
            advisories,
          },
        };
      }

      throw new Error(`Unknown game_project action '${action}'`);
    },
  };
}
