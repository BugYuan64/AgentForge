import fs from "node:fs";
import path from "node:path";
import {
  ASPECT_DIMENSIONS,
  type AspectPreset,
  StoryboardSchema,
  TEMPLATE_PRESETS,
  type TemplatePreset,
  type ThemeId,
  validateComponentProps,
} from "../shared/contracts/index.js";
import { shortId } from "../shared/hash.js";
import type { IVideoWorkspace } from "../shared/interfaces.js";
import type { QcVerifier } from "./qc.js";
import type { VideoRenderer } from "./renderer.js";

export function parseCsvRows(csvText: string): Array<Record<string, string>> {
  const text = csvText.replace(/^\uFEFF/, "");
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closedQuote = false;
  let hasField = false;
  const endField = () => {
    row.push(field);
    field = "";
    closedQuote = false;
  };
  const endRow = () => {
    endField();
    if (hasField || row.length > 1 || row[0]?.trim()) rows.push(row);
    row = [];
    hasField = false;
  };
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') {
        quoted = false;
        closedQuote = true;
      } else {
        field += char;
      }
    } else if (char === ",") {
      endField();
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text[index + 1] === "\n") index += 1;
      endRow();
    } else if (closedQuote) {
      if (char !== " " && char !== "\t")
        throw new Error(`Unexpected character after CSV quote at offset ${index}`);
    } else if (char === '"' && field.length === 0) {
      quoted = true;
      hasField = true;
    } else {
      field += char;
    }
  }
  if (quoted) throw new Error("CSV ended inside a quoted field");
  endRow();
  const [headerRow, ...values] = rows;
  if (!headerRow) return [];
  const headers = headerRow.map((header) => header.trim());
  return values.map((row) =>
    Object.fromEntries(
      headers.flatMap((header, index) => (header ? [[header, row[index] ?? ""]] : [])),
    ),
  );
}

export interface BatchItemResult {
  index: number;
  itemId: string;
  status: "succeeded" | "validation_failed" | "render_failed" | "qc_failed";
  projectId?: string;
  videoPath?: string;
  videoSha256?: string;
  qcState?: string;
  durationMs: number;
  errors: string[];
}

export interface BatchRenderSummary {
  batchId: string;
  templateId: string;
  total: number;
  succeeded: number;
  failed: number;
  concurrency: number;
  durationMs: number;
  summaryJsonPath: string;
  summaryMarkdownPath: string;
  items: BatchItemResult[];
}

interface BatchOptions {
  templateId: string;
  rows: Array<Record<string, unknown>>;
  concurrency?: number;
  runQc?: boolean;
  theme?: ThemeId;
  aspect?: AspectPreset;
  fps?: number;
  scale?: number;
  outputDir?: string;
}

const delimitedFields = new Set(["sellingPoints", "highlights", "metaTags", "bigLines", "bullets"]);
const jsonFields = new Set(["series", "diagramNodes", "codeSnippet", "callout"]);

function normalizeProps(row: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(row).flatMap(([key, value]) => {
      if (typeof value !== "string") return [[key, value]];
      if (!value.trim()) return [];
      if (delimitedFields.has(key))
        return [
          [
            key,
            value
              .split(/[;|]/)
              .map((entry) => entry.trim())
              .filter(Boolean),
          ],
        ];
      if (jsonFields.has(key)) return [[key, JSON.parse(value) as unknown]];
      return [[key, value]];
    }),
  );
}

function buildStoryboard(
  preset: TemplatePreset,
  options: BatchOptions,
  name: string,
  props: Record<string, unknown>,
) {
  const { width, height } = ASPECT_DIMENSIONS[options.aspect ?? preset.aspect];
  return StoryboardSchema.parse({
    schemaVersion: 1,
    title: name,
    category: preset.category,
    theme: options.theme ?? preset.theme,
    width,
    height,
    fps: options.fps ?? preset.fps,
    shots: preset.sampleShots.map((shot) => ({
      ...shot,
      kind: "template",
      transition: "fade",
      props: shot.componentId === preset.primaryComponent ? props : shot.props,
    })),
  });
}

function markdownText(value: string): string {
  return value.replace(/[\\`*_{}[\]<>|]/g, "\\$&").replace(/\r?\n|\r/g, " ");
}

function renderSummary(summary: BatchRenderSummary): string {
  return [
    `# Batch ${markdownText(summary.batchId)}`,
    "",
    `Template ${markdownText(summary.templateId)} · ${summary.total} rows · ${summary.succeeded} succeeded · ${summary.failed} failed`,
    "",
    `Concurrency ${summary.concurrency} · ${summary.durationMs} ms`,
    "",
    "| Row | Item | Status | Project | QC | Duration (ms) | Video | SHA256 | Errors |",
    "| ---: | --- | --- | --- | --- | ---: | --- | --- | --- |",
    ...summary.items.map(
      (item) =>
        `| ${item.index + 1} | ${markdownText(item.itemId)} | ${item.status} | ${markdownText(item.projectId ?? "—")} | ${item.qcState ?? "—"} | ${item.durationMs} | ${markdownText(item.videoPath ?? "—")} | ${item.videoSha256 ?? "—"} | ${markdownText(item.errors.join(" · "))} |`,
    ),
    "",
  ].join("\n");
}

function itemError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export async function runBatchRender(
  workspace: IVideoWorkspace,
  renderer: VideoRenderer,
  qcVerifier: QcVerifier,
  options: BatchOptions,
): Promise<BatchRenderSummary> {
  const started = Date.now();
  const preset = TEMPLATE_PRESETS.find(({ id }) => id === options.templateId);
  if (!preset) throw new Error(`Unknown template ${options.templateId}`);
  const batchId = shortId("batch");
  const requestedConcurrency = options.concurrency ?? 2;
  const concurrency = Number.isNaN(requestedConcurrency)
    ? 2
    : Math.max(1, Math.min(4, Math.trunc(requestedConcurrency)));
  const outputDir = path.resolve(
    options.outputDir ?? path.join(workspace.dataRoot, "batches", batchId),
  );
  fs.mkdirSync(outputDir, { recursive: true });
  const items: BatchItemResult[] = new Array(options.rows.length);
  let nextIndex = 0;

  const processRow = async (index: number): Promise<BatchItemResult> => {
    const started = Date.now();
    const row = options.rows[index]!;
    const item: BatchItemResult = {
      index,
      itemId: `row-${index + 1}`,
      status: "validation_failed",
      durationMs: 0,
      errors: [],
    };
    try {
      if (typeof row !== "object" || row === null || Array.isArray(row)) {
        throw new Error("Expected an object containing component properties");
      }
      const id = row.itemId ?? row.id;
      if ((typeof id === "string" && id.trim()) || typeof id === "number") item.itemId = String(id);
      const result = validateComponentProps(preset.primaryComponent, normalizeProps(row));
      if (!result.ok) {
        item.errors.push(...result.issues);
        return item;
      }
      const name = `${preset.name} · ${item.itemId}`.slice(0, 120);
      const storyboard = buildStoryboard(preset, options, name, result.data);
      item.status = "render_failed";
      const project = workspace.createProject({
        id: `${batchId}-${index + 1}`,
        name,
        templateId: preset.id,
        storyboard,
        ...(options.outputDir
          ? { projectDir: path.join(outputDir, "projects", `${batchId}-${index + 1}`) }
          : {}),
      });
      item.projectId = project.id;
      const { artifact, absolutePath } = await renderer.renderFinal(project.id, {
        scale: options.scale,
      });
      item.videoPath = absolutePath;
      item.videoSha256 = artifact.sha256;
      if (options.runQc !== false) {
        item.status = "qc_failed";
        const qc = qcVerifier.verifyProject(project.id);
        item.qcState = qc.state;
        if (qc.state !== "passed") {
          item.errors.push(
            ...qc.checks
              .filter((check) => !check.passed && check.severity === "blocking")
              .map((check) => `${check.name} — ${check.message} (actual ${check.actual})`),
          );
          if (item.errors.length === 0) item.errors.push(`QC returned ${qc.state}`);
          return item;
        }
      }
      item.status = "succeeded";
      return item;
    } catch (error) {
      item.errors.push(itemError(error));
      return item;
    } finally {
      item.durationMs = Date.now() - started;
    }
  };

  const worker = async () => {
    while (nextIndex < options.rows.length) {
      const index = nextIndex++;
      items[index] = await processRow(index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, options.rows.length) }, worker));
  const succeeded = items.filter(({ status }) => status === "succeeded").length;
  const summary: BatchRenderSummary = {
    batchId,
    templateId: preset.id,
    total: items.length,
    succeeded,
    failed: items.length - succeeded,
    concurrency,
    durationMs: Date.now() - started,
    items,
    summaryJsonPath: path.join(outputDir, "batch-summary.json"),
    summaryMarkdownPath: path.join(outputDir, "batch-summary.md"),
  };
  fs.writeFileSync(summary.summaryJsonPath, `${JSON.stringify(summary, null, 2)}\n`);
  fs.writeFileSync(summary.summaryMarkdownPath, renderSummary(summary));
  return summary;
}
