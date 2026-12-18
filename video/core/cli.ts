import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ResourceDisabledError } from "../../platform/config/index.js";
import {
  AspectPresetSchema,
  AssetRecordSchema,
  COMPONENT_CATALOG,
  findDomainTool,
  ReferenceRoleSchema,
  ShotSchema,
  StoryboardSchema,
  TEMPLATE_PRESETS,
  ThemeIdSchema,
  VideoCategorySchema,
} from "../contracts/index.js";
import { type EvalExecutionMode, runBenchmarkSuite } from "../eval/runner.js";
import { detectLocalAgents } from "../orchestration/discovery.js";
import { PipelineOrchestrator } from "../orchestration/orchestrator.js";
import { ANIMATION_PRIMITIVES_CATALOG } from "../remotion/primitives/index.js";
import {
  EdgeTtsProvider,
  OpenAiCompatibleTtsProvider,
  syncAudioTimeline,
  type TtsProvider,
} from "./audio.js";
import { parseCsvRows, runBatchRender } from "./batch.js";
import { captureUiPage } from "./capture.js";
import { cleanupProjectBuild, clearCache } from "./cleanup.js";
import { writeCustomShot, writeSharedShotModule } from "./customShotSandbox.js";
import { runEnvDoctor } from "./envCheck.js";
import { loadProjectEnv } from "./envLoader.js";
import { defaultDataRoot } from "./paths.js";
import {
  getAllowedCustomShotImports,
  loadOrCreatePluginRegistry,
  toOptionalAgentsConfig,
} from "./pluginRegistry.js";
import { QcVerifier } from "./qc.js";
import {
  executeReferenceGenerationNode,
  importReference,
  promoteReferenceToAsset,
} from "./reference.js";
import { VideoRenderer } from "./renderer.js";
import { ReportBuilder } from "./report.js";
import { scaffoldResourceEntry, validateResourceLibrary } from "./resourceValidator.js";
import { compareShotWithReference } from "./visualCompare.js";
import { VideoWorkspace } from "./workspace.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

interface ParsedCli {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedCli {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg.startsWith("--")) {
      const body = arg.slice(2);
      const eqIdx = body.indexOf("=");
      if (eqIdx !== -1) {
        flags[body.slice(0, eqIdx)] = body.slice(eqIdx + 1);
      } else {
        const next = argv[i + 1];
        if (next && !next.startsWith("--")) {
          flags[body] = next;
          i++;
        } else {
          flags[body] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }
  const command = positionals[0] ?? "help";
  return { command, positionals: positionals.slice(1), flags };
}

function strFlag(flags: Record<string, string | boolean>, name: string): string | undefined {
  const v = flags[name];
  return typeof v === "string" ? v : undefined;
}

function numFlag(flags: Record<string, string | boolean>, name: string): number | undefined {
  const v = strFlag(flags, name);
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`Invalid numeric flag --${name}=${v}`);
  return n;
}

function boolFlag(flags: Record<string, string | boolean>, name: string): boolean {
  const v = flags[name];
  if (v === true) return true;
  if (typeof v === "string") return v === "true" || v === "1";
  return false;
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function printHelp(): void {
  const help = `VideoCreator Headless Programmatic Video & Animation CLI

Usage: npm run vc -- <command> [args] [options]

Global options:
  --data-root <path>         Override .local/video-platform data root
  --plugins <path>           Override videocreator.plugins.json path

Commands:
  doctor                     Check Node, FFmpeg, ffprobe, Chromium, SQLite, and local CLIs
  plugins                    Inspect pluggable resources (brains, diffusion, MCPs, skills, engines, workers)
  resource-validate          Run the 6-gate resource & preset validator across built-in and external packs
  resource-scaffold          Generate a compliant Tier 1/2 resource directory & metadata template
  preview-sheet <projectId>  Render a fast whole-storyboard PNG contact sheet in one pass
  list-templates             List built-in video & 3D template presets
  list-components            List built-in Remotion & Three.js shot components & props
  list-primitives            List built-in animation primitives importable in custom shots
  create <name>              Create project (--id, --template, --category, --theme, --aspect, --fps)
  status [projectId]         Show project state (or list projects)
  validate <projectId>       Validate project storyboard (or --file <storyboard.json>)
  upsert-shot <pid>          Insert/update a shot (--json '{...}' or --file <shot.json>, --index)
  delete-shot <pid> <sid>    Delete a shot from storyboard
  set-shot-props <pid> <sid> Merge props JSON (--json '{...}' or --file <props.json>)
  import-asset <pid>         Import local media/.glb/.svg/.json (--file <path>, --kind <kind>, --asset-id)
  delete-asset <pid> <aid>   Delete a project asset (--force)
  prune-assets <pid>         Remove all unreferenced assets from a project
  clear-cache                Clear Webpack/Remotion caches (--dry-run, --no-webpack, --no-bundles, --worker-runs, --vitest)
  cleanup-build <projectId>  Clean disposable build artifacts after project completion (--dry-run, --comparisons, --unused-assets, --no-bundles, --no-webpack)
  sync-audio <projectId>     Sync shot durations to audio tracks (--padding <sec>, --tts, --voice, --rate, --pitch)
  capture-ui <projectId>     Capture webpage UI PNG (--url <url>, --asset-id <id>, --width, --height)
  write-custom-shot <p> <s>  Validate & write custom TSX (--file <shot.tsx>)
  write-shared-module <p> <m> Validate & write shared shot helper (--file <helper.ts>)
  render-still <pid> <sid>   Fast render single/multi still PNGs (--frame, --scale, --force)
  render-shot <pid> <sid>    Render single-shot preview MP4 (--scale, --force)
  render-final <projectId>   Render full storyboard MP4 (--scale, --force, --ensure-audio)
  gen-ref <pid> <sid>        OPTIONAL: Generate diffusion reference (--prompt, --provider, --role, --model)
  import-ref <pid> <sid>     OPTIONAL: Import external diffusion image/video (--file, --role, --prompt)
  compare-ref <pid> <sid>    Render shot still & build side-by-side comparison (--ref, --frame, --scale)
  promote-ref <pid> <refId>  Promote a diffusion reference image into project assets (--asset-id)
  verify-qc <projectId>      Run independent ffprobe + blackframe + contact-sheet QC
  show-qc <projectId>        Inspect latest QC and live stale status
  build-report <projectId>   Build tamper-evident JSON/Markdown review report package
  show-report <projectId>    Verify and inspect latest review report package
  batch-render               Render CSV/JSON batch (--template <id>, --csv <file> | --json-file <file>)
  detect-agents              Detect optional local worker CLIs & print plugin status
  orchestrate <projectId>    OPTIONAL: Run pluggable worker pipeline (--brief <text>, --skip-render, --scale)
  rerun-shot <pid> <sid>     OPTIONAL: Rerun single shot via configured worker (--instruction <text>)
  benchmark                  Run 6-scenario benchmark (--modes, --scenarios, --dry-run, --scale)
`;
  process.stdout.write(help);
}

export async function runCli(argv: string[]): Promise<number> {
  loadProjectEnv(REPO_ROOT);
  const { command, positionals, flags } = parseArgs(argv);
  const dataRoot = strFlag(flags, "data-root") ?? defaultDataRoot(REPO_ROOT);
  const pluginsPath = strFlag(flags, "plugins");

  try {
    switch (command) {
      case "help":
      case "--help":
      case "-h":
        printHelp();
        return 0;

      case "doctor": {
        const report = runEnvDoctor();
        printJson(report);
        return report.ok ? 0 : 1;
      }

      case "plugins": {
        const snapshot = loadOrCreatePluginRegistry(REPO_ROOT, pluginsPath);
        printJson({ ...snapshot, detectedAgents: detectLocalAgents() });
        return 0;
      }

      case "list-templates": {
        printJson(TEMPLATE_PRESETS);
        return 0;
      }

      case "list-components": {
        printJson(COMPONENT_CATALOG);
        return 0;
      }

      case "list-primitives": {
        printJson(ANIMATION_PRIMITIVES_CATALOG);
        return 0;
      }

      case "create": {
        const ws = new VideoWorkspace(dataRoot);
        const name = positionals[0] ?? strFlag(flags, "name") ?? "Untitled Video";
        const templateId = strFlag(flags, "template");
        const categoryRaw = strFlag(flags, "category");
        const themeRaw = strFlag(flags, "theme");
        const aspectRaw = strFlag(flags, "aspect");
        const project = ws.createProject({
          id: strFlag(flags, "id"),
          name,
          templateId,
          category: categoryRaw ? VideoCategorySchema.parse(categoryRaw) : undefined,
          theme: themeRaw ? ThemeIdSchema.parse(themeRaw) : undefined,
          aspect: aspectRaw ? AspectPresetSchema.parse(aspectRaw) : undefined,
          fps: numFlag(flags, "fps"),
        });
        printJson(project);
        return 0;
      }

      case "status": {
        const ws = new VideoWorkspace(dataRoot);
        const pid = positionals[0];
        if (!pid) {
          printJson(ws.listProjects());
          return 0;
        }
        const project = ws.loadProject(pid);
        printJson({
          ...project,
          liveContentHash: ws.computeLiveContentHash(pid),
        });
        return 0;
      }

      case "validate": {
        const ws = new VideoWorkspace(dataRoot);
        const file = strFlag(flags, "file");
        const pid = positionals[0];
        const raw = file
          ? JSON.parse(fs.readFileSync(file, "utf8"))
          : pid
            ? ws.loadProject(pid).storyboard
            : null;
        if (!raw) throw new Error("Provide <projectId> or --file <storyboard.json>");
        const parsed = StoryboardSchema.safeParse(raw);
        printJson(
          parsed.success
            ? { ok: true, storyboard: parsed.data }
            : { ok: false, issues: parsed.error.issues },
        );
        return parsed.success ? 0 : 2;
      }

      case "upsert-shot": {
        const ws = new VideoWorkspace(dataRoot);
        const pid = positionals[0];
        const jsonArg = strFlag(flags, "json");
        const fileArg = strFlag(flags, "file");
        if (!pid || (!jsonArg && !fileArg)) {
          throw new Error("Usage: upsert-shot <projectId> --json '{...}' | --file <shot.json>");
        }
        const raw = fileArg ? JSON.parse(fs.readFileSync(fileArg, "utf8")) : JSON.parse(jsonArg!);
        const updated = ws.upsertShot(pid, ShotSchema.parse(raw), {
          index: numFlag(flags, "index"),
        });
        printJson(updated);
        return 0;
      }

      case "delete-shot": {
        const ws = new VideoWorkspace(dataRoot);
        const [pid, sid] = positionals;
        if (!pid || !sid) throw new Error("Usage: delete-shot <projectId> <shotId>");
        printJson(ws.deleteShot(pid, sid));
        return 0;
      }

      case "set-shot-props": {
        const ws = new VideoWorkspace(dataRoot);
        const [pid, sid] = positionals;
        if (!pid || !sid)
          throw new Error("Usage: set-shot-props <projectId> <shotId> --json '{...}'");
        const jsonArg = strFlag(flags, "json");
        const fileArg = strFlag(flags, "file");
        const props = fileArg
          ? JSON.parse(fs.readFileSync(fileArg, "utf8"))
          : jsonArg
            ? JSON.parse(jsonArg)
            : null;
        if (!props || typeof props !== "object") throw new Error("Provide --json or --file");
        const updated = ws.setShotProps(pid, sid, props as Record<string, unknown>);
        printJson(updated);
        return 0;
      }

      case "import-asset": {
        const ws = new VideoWorkspace(dataRoot);
        const pid = positionals[0];
        const file = strFlag(flags, "file");
        const kindRaw = strFlag(flags, "kind") ?? "image";
        if (!pid || !file) {
          throw new Error("Usage: import-asset <projectId> --file <path> --kind <kind>");
        }
        const res = ws.registerAssetFromFile(pid, file, {
          id: strFlag(flags, "asset-id"),
          kind: AssetRecordSchema.shape.kind.parse(kindRaw),
          filename: strFlag(flags, "filename"),
        });
        printJson(res);
        return 0;
      }

      case "delete-asset": {
        const ws = new VideoWorkspace(dataRoot);
        const [pid, assetId] = positionals;
        if (!pid || !assetId) {
          throw new Error("Usage: delete-asset <projectId> <assetId> [--force]");
        }
        printJson(ws.deleteAsset(pid, assetId, { force: boolFlag(flags, "force") }));
        return 0;
      }

      case "prune-assets": {
        const ws = new VideoWorkspace(dataRoot);
        const pid = positionals[0];
        if (!pid) throw new Error("Usage: prune-assets <projectId>");
        printJson(ws.pruneUnusedAssets(pid));
        return 0;
      }

      case "clear-cache": {
        const report = clearCache(
          { repoRoot: REPO_ROOT, dataRoot },
          {
            webpackCache: !boolFlag(flags, "no-webpack"),
            remotionBundles: !boolFlag(flags, "no-bundles"),
            vitestCache: boolFlag(flags, "vitest"),
            workerRuns: boolFlag(flags, "worker-runs"),
            dryRun: boolFlag(flags, "dry-run"),
          },
        );
        printJson(report);
        return 0;
      }

      case "cleanup-build": {
        const ws = new VideoWorkspace(dataRoot);
        const pid = positionals[0];
        if (!pid) throw new Error("Usage: cleanup-build <projectId>");
        const report = cleanupProjectBuild({ workspace: ws, repoRoot: REPO_ROOT }, pid, {
          comparisons: boolFlag(flags, "comparisons"),
          unusedAssets: boolFlag(flags, "unused-assets"),
          remotionBundles: !boolFlag(flags, "no-bundles"),
          webpackCache: !boolFlag(flags, "no-webpack"),
          dryRun: boolFlag(flags, "dry-run"),
        });
        printJson(report);
        return 0;
      }

      case "sync-audio": {
        const ws = new VideoWorkspace(dataRoot);
        const pid = positionals[0];
        if (!pid) throw new Error("Usage: sync-audio <projectId>");
        const ttsToolId = strFlag(flags, "tts");
        const voice = strFlag(flags, "voice");
        const rate = strFlag(flags, "rate");
        const pitch = strFlag(flags, "pitch");
        let ttsProvider: TtsProvider | undefined;
        if (ttsToolId === "edge-tts") {
          const slot = findDomainTool(
            loadOrCreatePluginRegistry(REPO_ROOT, pluginsPath).config,
            "edge-tts",
          )?.tool;
          if (slot && !slot.enabled) {
            throw new ResourceDisabledError("audioTools", "edge-tts");
          }
          ttsProvider = new EdgeTtsProvider({
            command: slot?.command,
            defaultVoice: voice ?? slot?.defaultVoice,
            defaultRate: rate,
            defaultPitch: pitch,
          });
        } else if (ttsToolId === "openai-tts") {
          const slot = findDomainTool(
            loadOrCreatePluginRegistry(REPO_ROOT, pluginsPath).config,
            "openai-tts",
          )?.tool;
          if (slot && !slot.enabled) {
            throw new ResourceDisabledError("audioTools", "openai-tts");
          }
          ttsProvider = new OpenAiCompatibleTtsProvider({
            apiBaseUrl: slot?.baseUrlEnv ? process.env[slot.baseUrlEnv] : undefined,
            apiKey: slot?.apiKeyEnv ? process.env[slot.apiKeyEnv] : undefined,
            model: slot?.modelEnv ? process.env[slot.modelEnv] : undefined,
          });
        }
        const res = await syncAudioTimeline(ws, pid, {
          paddingSec: numFlag(flags, "padding"),
          ttsProvider,
          voice,
          rate,
          pitch,
        });
        printJson(res);
        return 0;
      }

      case "capture-ui": {
        const ws = new VideoWorkspace(dataRoot);
        const pid = positionals[0];
        const url = strFlag(flags, "url");
        if (!pid || !url) throw new Error("Usage: capture-ui <projectId> --url <http://...>");
        const res = await captureUiPage(ws, pid, {
          url,
          assetId: strFlag(flags, "asset-id"),
          filename: strFlag(flags, "filename"),
          width: numFlag(flags, "width"),
          height: numFlag(flags, "height"),
          fullPage: boolFlag(flags, "full-page"),
        });
        printJson(res);
        return 0;
      }

      case "write-custom-shot": {
        const ws = new VideoWorkspace(dataRoot);
        const [pid, sid] = positionals;
        const file = strFlag(flags, "file");
        if (!pid || !sid || !file) {
          throw new Error("Usage: write-custom-shot <projectId> <shotId> --file <shot.tsx>");
        }
        const tsx = fs.readFileSync(file, "utf8");
        const allowedImports = getAllowedCustomShotImports(
          loadOrCreatePluginRegistry(REPO_ROOT, pluginsPath).config,
        );
        const res = await writeCustomShot(ws, pid, sid, tsx, {
          repoRoot: REPO_ROOT,
          allowedImports,
        });
        printJson(res);
        return res.ok ? 0 : 2;
      }

      case "write-shared-module": {
        const ws = new VideoWorkspace(dataRoot);
        const [pid, moduleName] = positionals;
        const file = strFlag(flags, "file");
        if (!pid || !moduleName || !file) {
          throw new Error("Usage: write-shared-module <projectId> <moduleName> --file <helper.ts>");
        }
        const tsx = fs.readFileSync(file, "utf8");
        const allowedImports = getAllowedCustomShotImports(
          loadOrCreatePluginRegistry(REPO_ROOT, pluginsPath).config,
        );
        const res = await writeSharedShotModule(ws, pid, moduleName, tsx, {
          repoRoot: REPO_ROOT,
          allowedImports,
        });
        printJson(res);
        return res.ok ? 0 : 2;
      }

      case "render-still": {
        const ws = new VideoWorkspace(dataRoot);
        const renderer = new VideoRenderer(ws, { repoRoot: REPO_ROOT });
        const [pid, sid] = positionals;
        if (!pid || !sid) throw new Error("Usage: render-still <projectId> <shotId>");
        const res = await renderer.renderShotStill(pid, sid, {
          frame: numFlag(flags, "frame"),
          scale: numFlag(flags, "scale"),
          force: boolFlag(flags, "force"),
        });
        printJson(res);
        return 0;
      }

      case "render-shot": {
        const ws = new VideoWorkspace(dataRoot);
        const renderer = new VideoRenderer(ws, { repoRoot: REPO_ROOT });
        const [pid, sid] = positionals;
        if (!pid || !sid) throw new Error("Usage: render-shot <projectId> <shotId>");
        const res = await renderer.renderShotPreview(pid, sid, {
          scale: numFlag(flags, "scale"),
          force: boolFlag(flags, "force"),
          ensureAudioTrack: boolFlag(flags, "ensure-audio"),
        });
        printJson(res);
        return 0;
      }

      case "render-final": {
        const ws = new VideoWorkspace(dataRoot);
        const renderer = new VideoRenderer(ws, { repoRoot: REPO_ROOT });
        const pid = positionals[0];
        if (!pid) throw new Error("Usage: render-final <projectId>");
        const res = await renderer.renderFinal(pid, {
          scale: numFlag(flags, "scale"),
          force: boolFlag(flags, "force"),
          ensureAudioTrack: boolFlag(flags, "ensure-audio"),
        });
        if (boolFlag(flags, "cleanup-build")) {
          const buildCleanup = cleanupProjectBuild(
            { workspace: ws, repoRoot: REPO_ROOT, renderer },
            pid,
          );
          printJson({ ...res, buildCleanup });
        } else {
          printJson(res);
        }
        return 0;
      }

      case "gen-ref": {
        const ws = new VideoWorkspace(dataRoot);
        const [pid, sid] = positionals;
        const prompt = strFlag(flags, "prompt");
        if (!pid || !sid || !prompt) {
          throw new Error("Usage: gen-ref <projectId> <shotId> --prompt <text>");
        }
        const registry = loadOrCreatePluginRegistry(REPO_ROOT, pluginsPath).config;
        const roleRaw = strFlag(flags, "role");
        const outcome = await executeReferenceGenerationNode(ws, registry, pid, {
          shotId: sid,
          prompt,
          providerId: strFlag(flags, "provider"),
          role: roleRaw ? ReferenceRoleSchema.parse(roleRaw) : undefined,
          model: strFlag(flags, "model"),
          seed: numFlag(flags, "seed"),
          notes: strFlag(flags, "notes"),
          promoteToAsset: boolFlag(flags, "promote"),
          assetId: strFlag(flags, "asset-id"),
          bindToShotProp: strFlag(flags, "bind-prop"),
        });
        printJson(outcome);
        return 0;
      }

      case "import-ref": {
        const ws = new VideoWorkspace(dataRoot);
        const [pid, sid] = positionals;
        const file = strFlag(flags, "file");
        if (!pid || !sid || !file) {
          throw new Error("Usage: import-ref <projectId> <shotId> --file <image-or-video>");
        }
        const roleRaw = strFlag(flags, "role");
        const ref = importReference(ws, pid, {
          shotId: sid,
          sourcePath: file,
          providerId: strFlag(flags, "provider"),
          role: roleRaw ? ReferenceRoleSchema.parse(roleRaw) : undefined,
          prompt: strFlag(flags, "prompt"),
          notes: strFlag(flags, "notes"),
          promoteToAsset: boolFlag(flags, "promote"),
          assetId: strFlag(flags, "asset-id"),
          bindToShotProp: strFlag(flags, "bind-prop"),
        });
        printJson(ref);
        return 0;
      }

      case "compare-ref": {
        const ws = new VideoWorkspace(dataRoot);
        const renderer = new VideoRenderer(ws, { repoRoot: REPO_ROOT });
        const [pid, sid] = positionals;
        if (!pid || !sid) throw new Error("Usage: compare-ref <projectId> <shotId>");
        const res = await compareShotWithReference(ws, renderer, pid, {
          shotId: sid,
          referenceId: strFlag(flags, "ref"),
          frame: numFlag(flags, "frame"),
          scale: numFlag(flags, "scale"),
          forceRender: boolFlag(flags, "force"),
        });
        printJson(res);
        return 0;
      }

      case "promote-ref": {
        const ws = new VideoWorkspace(dataRoot);
        const [pid, refId] = positionals;
        if (!pid || !refId) throw new Error("Usage: promote-ref <projectId> <referenceId>");
        const res = promoteReferenceToAsset(ws, pid, refId, {
          assetId: strFlag(flags, "asset-id"),
          filename: strFlag(flags, "filename"),
          bindToShotProp: strFlag(flags, "bind-prop"),
        });
        printJson(res);
        return 0;
      }

      case "verify-qc": {
        const ws = new VideoWorkspace(dataRoot);
        const qc = new QcVerifier(ws);
        const pid = positionals[0];
        if (!pid) throw new Error("Usage: verify-qc <projectId>");
        const report = qc.verifyProject(pid, {
          requireAudio:
            flags["require-audio"] !== undefined ? boolFlag(flags, "require-audio") : undefined,
        });
        printJson(report);
        return report.state === "passed" ? 0 : 1;
      }

      case "show-qc": {
        const ws = new VideoWorkspace(dataRoot);
        const qc = new QcVerifier(ws);
        const pid = positionals[0];
        if (!pid) throw new Error("Usage: show-qc <projectId>");
        const res = qc.showQc(pid);
        printJson(res);
        return res.effectiveState === "passed" ? 0 : res.effectiveState === "failed" ? 1 : 2;
      }

      case "build-report": {
        const ws = new VideoWorkspace(dataRoot);
        const rb = new ReportBuilder(ws);
        const pid = positionals[0];
        if (!pid) throw new Error("Usage: build-report <projectId>");
        const report = rb.buildReport(pid);
        if (boolFlag(flags, "cleanup-build")) {
          const buildCleanup = cleanupProjectBuild({ workspace: ws, repoRoot: REPO_ROOT }, pid);
          printJson({ ...report, buildCleanup });
        } else {
          printJson(report);
        }
        return report.effectiveState === "passed" ? 0 : report.effectiveState === "failed" ? 1 : 2;
      }

      case "show-report": {
        const ws = new VideoWorkspace(dataRoot);
        const rb = new ReportBuilder(ws);
        const pid = positionals[0];
        if (!pid) throw new Error("Usage: show-report <projectId>");
        const report = rb.showReport(pid);
        printJson(report);
        return report.effectiveState === "passed" ? 0 : report.effectiveState === "failed" ? 1 : 2;
      }

      case "batch-render": {
        const ws = new VideoWorkspace(dataRoot);
        const renderer = new VideoRenderer(ws, { repoRoot: REPO_ROOT });
        const qc = new QcVerifier(ws);
        const templateId = strFlag(flags, "template") ?? "tpl-marketing-batch";
        const csvFile = strFlag(flags, "csv");
        const jsonFile = strFlag(flags, "json-file");
        let rows: Array<Record<string, unknown>>;
        if (csvFile) {
          rows = parseCsvRows(fs.readFileSync(csvFile, "utf8"));
        } else if (jsonFile) {
          rows = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
        } else {
          throw new Error("Provide --csv <file> or --json-file <file>");
        }
        const summary = await runBatchRender(ws, renderer, qc, {
          templateId,
          rows,
          concurrency: numFlag(flags, "concurrency"),
          runQc: !flags["no-qc"],
          scale: numFlag(flags, "scale"),
        });
        printJson(summary);
        return summary.failed === 0 ? 0 : 1;
      }

      case "detect-agents": {
        const loaded = loadOrCreatePluginRegistry(REPO_ROOT, pluginsPath, { probeAgy: true });
        const detected = detectLocalAgents();
        printJson({ detected, ...loaded });
        return 0;
      }

      case "orchestrate": {
        const pid = positionals[0];
        const brief = strFlag(flags, "brief");
        if (!pid || !brief) {
          throw new Error("Usage: orchestrate <projectId> --brief <creative brief>");
        }
        const ws = new VideoWorkspace(dataRoot);
        const renderer = new VideoRenderer(ws, { repoRoot: REPO_ROOT });
        const qc = new QcVerifier(ws);
        const reports = new ReportBuilder(ws);
        const snapshot = loadOrCreatePluginRegistry(REPO_ROOT, pluginsPath);
        const optionalAgents = toOptionalAgentsConfig(snapshot.config);
        if (!optionalAgents) {
          throw new Error("Optional worker orchestration is disabled in videocreator.plugins.json");
        }
        const orch = new PipelineOrchestrator({
          workspace: ws,
          renderer,
          qcVerifier: qc,
          reportBuilder: reports,
          repoRoot: REPO_ROOT,
          config: optionalAgents,
          pluginRegistry: snapshot.config,
        });
        const run = await orch.runPipeline({
          projectId: pid,
          brief,
          triggeredBy: "cli",
          skipRender: boolFlag(flags, "skip-render"),
          renderScale: numFlag(flags, "scale"),
        });
        printJson(run);
        return run.status === "succeeded" ? 0 : 1;
      }

      case "rerun-shot": {
        const [pid, sid] = positionals;
        const instruction = strFlag(flags, "instruction");
        if (!pid || !sid || !instruction) {
          throw new Error("Usage: rerun-shot <projectId> <shotId> --instruction <text>");
        }
        const ws = new VideoWorkspace(dataRoot);
        const renderer = new VideoRenderer(ws, { repoRoot: REPO_ROOT });
        const qc = new QcVerifier(ws);
        const reports = new ReportBuilder(ws);
        const snapshot = loadOrCreatePluginRegistry(REPO_ROOT, pluginsPath);
        const optionalAgents = toOptionalAgentsConfig(snapshot.config);
        if (!optionalAgents) {
          throw new Error("Optional worker orchestration is disabled in videocreator.plugins.json");
        }
        const orch = new PipelineOrchestrator({
          workspace: ws,
          renderer,
          qcVerifier: qc,
          reportBuilder: reports,
          repoRoot: REPO_ROOT,
          config: optionalAgents,
          pluginRegistry: snapshot.config,
        });
        const res = await orch.rerunShot({
          projectId: pid,
          shotId: sid,
          instruction,
          triggeredBy: "cli",
          skipRender: boolFlag(flags, "skip-render"),
          renderScale: numFlag(flags, "scale"),
        });
        printJson(res);
        return res.attempt.status === "succeeded" ? 0 : 1;
      }

      case "resource-validate": {
        const snapshot = loadOrCreatePluginRegistry(REPO_ROOT, pluginsPath, { skipProbes: true });
        const strict = !boolFlag(flags, "non-strict");
        const packId = strFlag(flags, "pack");
        const report = validateResourceLibrary(REPO_ROOT, {
          assetPacks: snapshot.config.assetPacks,
          strict,
          packId,
        });
        printJson(report);
        return report.ok ? 0 : 1;
      }

      case "resource-scaffold": {
        const tierRaw = strFlag(flags, "tier") ?? "library";
        if (tierRaw !== "library" && tierRaw !== "preset") {
          throw new Error("--tier must be 'library' or 'preset'");
        }
        const category = strFlag(flags, "category");
        const id = strFlag(flags, "id");
        const title = strFlag(flags, "title");
        if (!category || !id || !title) {
          throw new Error(
            "Usage: resource-scaffold --tier <library|preset> --category <cat> --id <id> --title <title> [--license MIT] [--creator Name] [--dry-run]",
          );
        }
        const result = scaffoldResourceEntry(REPO_ROOT, {
          tier: tierRaw,
          category,
          id,
          title,
          license: strFlag(flags, "license"),
          creator: strFlag(flags, "creator"),
          dryRun: boolFlag(flags, "dry-run"),
        });
        printJson(result);
        return result.ok ? 0 : 1;
      }

      case "preview-sheet": {
        const [pid] = positionals;
        if (!pid) {
          throw new Error(
            "Usage: preview-sheet <projectId> [--sample-mode mid|tri] [--scale 0.5] [--columns 3] [--force]",
          );
        }
        const sampleRaw = strFlag(flags, "sample-mode");
        const sampleMode = sampleRaw === "tri" ? "tri" : "mid";
        const ws = new VideoWorkspace(dataRoot);
        const renderer = new VideoRenderer(ws, { repoRoot: REPO_ROOT });
        const out = await renderer.renderStoryboardPreviewSheet(pid, {
          sampleMode,
          scale: numFlag(flags, "scale"),
          columns: numFlag(flags, "columns"),
          maxShots: numFlag(flags, "max-shots"),
          force: boolFlag(flags, "force"),
          repoRoot: REPO_ROOT,
        });
        printJson(out);
        return 0;
      }

      case "benchmark": {
        const modesRaw = strFlag(flags, "modes");
        const scenariosRaw = strFlag(flags, "scenarios");
        const modes = modesRaw
          ? (modesRaw.split(",").map((s) => s.trim()) as EvalExecutionMode[])
          : undefined;
        const scenarioIds = scenariosRaw ? scenariosRaw.split(",").map((s) => s.trim()) : undefined;
        const report = await runBenchmarkSuite({
          repoRoot: REPO_ROOT,
          dataRoot,
          modes,
          scenarioIds,
          realRender: !boolFlag(flags, "dry-run"),
          renderScale: numFlag(flags, "scale") ?? 0.5,
        });
        printJson(report);
        return report.totals.failed === 0 ? 0 : 1;
      }

      default:
        process.stderr.write(`Unknown command: ${command}\n`);
        printHelp();
        return 2;
    }
  } catch (err) {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
