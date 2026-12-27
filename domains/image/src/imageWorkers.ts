import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { WorkerAllocationSlot } from "../../../platform/contracts/expertSlots.js";
import { EntityIdSchema } from "../../../platform/contracts/ids.js";
import type { WorkerBatchTaskInput } from "../../../platform/contracts/roles.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../platform/core/paths.js";
import type { RoleExecutorRegistry } from "../../../platform/executors/plugin.js";
import {
  DefaultWorkerPoolRolePort,
  defaultWorkerPoolRolePort,
} from "../../../platform/roles/index.js";
import { renderHtmlToImage } from "./imageEdit.js";
import type { ImageAssetRecord, ImageWorkspace } from "./imageWorkspace.js";
import "./roleProfiles.js";

export const ImageTemplateWorkerTaskInputSchema = z.object({
  id: EntityIdSchema,
  objective: z.string().trim().min(1),
  width: z.number().int().positive().max(16384).optional(),
  height: z.number().int().positive().max(16384).optional(),
  deviceScaleFactor: z.number().min(1).max(3).optional(),
  omitBackground: z.boolean().optional(),
  contextFiles: z.record(z.string(), z.string()).default({}),
  attachments: z.array(z.string().min(1)).max(8).optional(),
  styleSkills: z.array(z.string().min(1)).max(8).optional(),
  userStyleNotes: z.string().max(1500).optional(),
  renderToAsset: z.boolean().default(false),
  assetId: EntityIdSchema.optional(),
  seriesPage: z.number().int().positive().max(64).optional(),
  timeoutSec: z.number().int().min(10).max(900).optional(),
});
export type ImageTemplateWorkerTaskInput = z.infer<typeof ImageTemplateWorkerTaskInputSchema>;

export interface ImageTemplateWorkerItemResult {
  taskId: string;
  ok: boolean;
  executorId?: string;
  model?: string;
  effort?: string;
  htmlPath?: string;
  asset?: ImageAssetRecord;
  error?: string;
  validationIssues?: string[];
  durationMs: number;
}

export interface ImageTemplateWorkerBatchResult {
  ok: boolean;
  mode: "dry_run" | "executed";
  concurrency: number;
  total: number;
  succeeded: number;
  failed: number;
  results: ImageTemplateWorkerItemResult[];
}

interface StagedImageHtmlArtifact {
  html: string;
}

function extractHtmlDocument(raw: string): string {
  const trimmed = raw.trim();
  const fenced = /```(?:html|svg)\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenced?.[1]?.trim()) return fenced[1].trim();
  return trimmed;
}

const externalUrl = /^\s*https?:\/\//i;
const externalSrcset = /(?:^|,)\s*https?:\/\//i;
const externalCssUrl = /(?:\burl\(\s*["']?|@import\s+["'])\s*https?:\/\//i;
const externalFetch = /\bfetch\s*\(\s*["'`]\s*https?:\/\//i;
const externalXhrOpen = /\.\s*open\s*\(\s*["'`][\w!#$%&*+.^_|~-]+["'`]\s*,\s*["'`]\s*https?:\/\//i;

function validateSelfContainedHtml(html: string): string[] {
  const issues: string[] = [];
  if (!html.trim()) {
    issues.push("HTML output is empty.");
    return issues;
  }
  if (!/<(?:!doctype\s+html|html|div|svg|section|main|body)\b/i.test(html)) {
    issues.push("Output does not appear to contain valid HTML/SVG markup.");
  }
  const css: string[] = [];
  const scripts: string[] = [];
  let hasExternalScript = false;
  let hasExternalLink = false;
  let hasExternalImage = false;
  const markup = html.replace(/<!--[\s\S]*?-->/g, "");
  const tags =
    /<(?:(script|style)(?=[\s/>])((?:[^"'<>]|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/\1\s*>|([a-z][\w:-]*)((?:[^"'<>]|"[^"]*"|'[^']*')*)>)/gi;
  const attributes = /([^\s=/'"<>]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s<>]+))/g;
  for (const [, rawName, rawAttrs, content, tagName, tagAttrs] of markup.matchAll(tags)) {
    const name = (rawName ?? tagName)?.toLowerCase();
    if (name === "style" && content) css.push(content);
    if (name === "script" && content) scripts.push(content);
    const attrs = rawAttrs ?? tagAttrs ?? "";
    for (const [, attrName, doubleQuoted, singleQuoted, bare] of attrs.matchAll(attributes)) {
      const attr = attrName?.toLowerCase();
      const value = doubleQuoted ?? singleQuoted ?? bare ?? "";
      if (attr === "style") css.push(value);
      if (attr?.startsWith("on")) scripts.push(value);
      if (name === "script" && attr === "src") hasExternalScript ||= externalUrl.test(value);
      if (name === "link" && attr === "href") hasExternalLink ||= externalUrl.test(value);
      if (name === "img" || name === "source") {
        if (attr === "src") hasExternalImage ||= externalUrl.test(value);
        if (attr === "srcset") hasExternalImage ||= externalSrcset.test(value);
      }
      if (name === "image" && (attr === "href" || attr === "xlink:href")) {
        hasExternalImage ||= externalUrl.test(value);
      }
    }
  }
  if (hasExternalScript) {
    issues.push(
      "External network <script src='http(s)://...'> is forbidden in deterministic templates.",
    );
  }
  if (hasExternalLink) {
    issues.push(
      "External network <link href='http(s)://...'> is forbidden in deterministic templates.",
    );
  }
  if (hasExternalImage) {
    issues.push("External network image sources are forbidden in deterministic templates.");
  }
  if (css.some((source) => externalCssUrl.test(source.replace(/\/\*[\s\S]*?\*\//g, "")))) {
    issues.push("External network CSS URLs are forbidden in deterministic templates.");
  }
  const script = scripts.join("\n");
  if (
    externalFetch.test(script) ||
    (/\bXMLHttpRequest\b/.test(script) && externalXhrOpen.test(script))
  ) {
    issues.push("External network requests are forbidden in deterministic templates.");
  }
  return issues;
}

function buildTemplateWorkerBrief(input: {
  task: ImageTemplateWorkerTaskInput;
  width: number;
  height: number;
  projectTitle: string;
}): string {
  const lines = [
    `# Image Template Coder Task: ${input.task.id}`,
    "",
    `- **Project**: ${input.projectTitle}`,
    "- **Role**: `image_template_coder` (Zero-MCP, isolated sandbox)",
    `- **Canvas**: ${input.width}x${input.height} px`,
    "- **Output File**: `output/template.html` (self-contained HTML/CSS/SVG with zero external network URLs)",
    "- **Typography & Safe Zones**: reserve >= 8% outer margin, prevent overflow/clipping, render approved text verbatim.",
    "",
    "## Objective",
    input.task.objective,
  ];
  if (input.task.userStyleNotes?.trim()) {
    lines.push("", "## User Style Notes", input.task.userStyleNotes.trim());
  }
  const ctxKeys = Object.keys(input.task.contextFiles);
  if (ctxKeys.length > 0) {
    lines.push("", "## Staged Context Files", ...ctxKeys.map((key) => `- \`context/${key}\``));
  }
  return `${lines.join("\n")}\n`;
}

export async function dispatchImageTemplateWorkerBatch(input: {
  repoRoot: string;
  dataRoot: string;
  workspace: ImageWorkspace;
  projectId: string;
  tasks: z.input<typeof ImageTemplateWorkerTaskInputSchema>[];
  configPath?: string;
  allocationOverride?: WorkerAllocationSlot[];
  maxConcurrency?: number;
  requireWorkersEnabled?: boolean;
  dryRun?: boolean;
  stageOnDryRun?: boolean;
  registry?: RoleExecutorRegistry;
  signal?: AbortSignal;
}): Promise<ImageTemplateWorkerBatchResult> {
  const project = input.workspace.loadProject(input.projectId);
  const parsedTasks = input.tasks.map((raw) => ImageTemplateWorkerTaskInputSchema.parse(raw));
  const seenIds = new Set<string>();
  for (const task of parsedTasks) {
    if (seenIds.has(task.id)) {
      throw new Error(`Duplicate image template worker task id '${task.id}'.`);
    }
    seenIds.add(task.id);
  }

  const workerPort = input.registry
    ? new DefaultWorkerPoolRolePort({ executorRegistry: input.registry })
    : defaultWorkerPoolRolePort;

  const batchTasks: WorkerBatchTaskInput[] = parsedTasks.map((task) => {
    const width = task.width ?? project.width;
    const height = task.height ?? project.height;
    return {
      id: task.id,
      roleInstance: "image_template_coder",
      userStyleNotes: task.userStyleNotes,
      agentsMd: [
        "# Image Template Coder Charter (Zero-MCP)",
        "Read TASK_BRIEF.md, staged context/, and designated skills under skills/.",
        "Write ONLY a single self-contained HTML/CSS/SVG file to output/template.html.",
        "Never call MCP servers, start dev servers, fetch network URLs, or read MEMORY.md.",
      ].join("\n\n"),
      brief: buildTemplateWorkerBrief({ task, width, height, projectTitle: project.title }),
      contextFiles: task.contextFiles,
      attachments: task.attachments,
      designatedSkills: ["image-precision-render"],
      styleSkills: task.styleSkills,
      autoMatchStyles: task.styleSkills === undefined,
      skillSearchRoots: [
        "domains/image/skills/domain",
        "domains/image/skills/styles",
        "host/skills",
      ],
      timeoutSec: task.timeoutSec ?? 180,
      metadata: { width, height },
    };
  });

  const outcome = await workerPort.runBatch<StagedImageHtmlArtifact>({
    repoRoot: input.repoRoot,
    dataRoot: input.dataRoot,
    domain: "image",
    slotRole: "image_template_coder",
    configPath: input.configPath,
    allocationOverride: input.allocationOverride,
    maxConcurrencyOverride: input.maxConcurrency,
    requireWorkersEnabled: input.requireWorkersEnabled ?? false,
    maxRepairAttempts: 1,
    allowedWritePrefixes: ["output"],
    useCircuitBreaker: true,
    cleanupWorkerDir: !input.stageOnDryRun,
    dryRun: input.dryRun,
    stageOnDryRun: input.stageOnDryRun,
    tasks: batchTasks,
    validator: {
      validate({ outputDir, rawText }) {
        const htmlFile = path.join(outputDir, "template.html");
        const raw = fs.existsSync(htmlFile) ? fs.readFileSync(htmlFile, "utf8") : (rawText ?? "");
        const html = extractHtmlDocument(raw);
        const blockingIssues = validateSelfContainedHtml(html);
        if (blockingIssues.length > 0) {
          return {
            ok: false,
            blockingIssues,
            repairPromptHint:
              "Rewrite output/template.html as valid self-contained HTML/CSS/SVG with zero external network <script> or <link> URLs.",
          };
        }
        return { ok: true, artifact: { html }, blockingIssues: [] };
      },
    },
  });

  const { projectDir } = input.workspace.getProjectPaths(input.projectId);
  const templatesDir = resolveContainedPlatformPath(projectDir, "templates");
  const results: ImageTemplateWorkerItemResult[] = [];

  for (let idx = 0; idx < outcome.results.length; idx++) {
    const item = outcome.results[idx]!;
    const task = parsedTasks[idx]!;
    let htmlPath: string | undefined;
    let asset: ImageAssetRecord | undefined;

    if (item.ok && item.artifact && !input.dryRun) {
      fs.mkdirSync(templatesDir, { recursive: true });
      htmlPath = resolveContainedPlatformPath(templatesDir, `${task.id}.html`);
      atomicWritePlatformFile(projectDir, htmlPath, `${item.artifact.html}\n`);
      if (task.renderToAsset) {
        asset = await renderHtmlToImage(
          input.workspace,
          input.projectId,
          {
            htmlContent: item.artifact.html,
            width: task.width ?? project.width,
            height: task.height ?? project.height,
            deviceScaleFactor: task.deviceScaleFactor ?? 1,
            omitBackground: task.omitBackground ?? false,
            assetId: task.assetId ?? task.id,
          },
          input.signal,
        );
        if (task.seriesPage && project.series) {
          input.workspace.bindSeriesPage(input.projectId, {
            pageIndex: task.seriesPage,
            assetId: asset.assetId,
            status: "draft",
          });
        }
      }
    }

    results.push({
      taskId: item.taskId,
      ok: item.ok,
      executorId: item.executorId,
      model: item.model,
      effort: item.effort,
      ...(htmlPath ? { htmlPath } : {}),
      ...(asset ? { asset } : {}),
      ...(item.error ? { error: item.error } : {}),
      ...(item.validationIssues?.length ? { validationIssues: item.validationIssues } : {}),
      durationMs: item.durationMs,
    });
  }

  return {
    ok: outcome.ok,
    mode: input.dryRun ? "dry_run" : "executed",
    concurrency: outcome.concurrency,
    total: outcome.total,
    succeeded: outcome.succeeded,
    failed: outcome.failed,
    results,
  };
}
