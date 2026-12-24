import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { platformShortId, sha256FileStream } from "../../../../platform/core/hash.js";
import {
  atomicWritePlatformFile,
  resolveContainedPlatformPath,
} from "../../../../platform/core/paths.js";

export type ModelingBatchRowStatus =
  | "succeeded"
  | "validation_failed"
  | "authoring_failed"
  | "render_failed"
  | "qc_failed";

export interface ModelingBatchRowInput {
  itemId: string;
  payload: Record<string, unknown>;
  inputHash?: string;
}

export interface ModelingBatchRowResult {
  index: number;
  itemId: string;
  status: ModelingBatchRowStatus;
  resumed: boolean;
  inputHash: string;
  durationMs: number;
  outputPath?: string;
  outputSha256?: string;
  revisionedScriptPath?: string;
  errors: string[];
}

export interface ModelingBatchSummary {
  batchId: string;
  outputDir: string;
  summaryJsonPath: string;
  summaryMarkdownPath: string;
  total: number;
  succeeded: number;
  failed: number;
  resumed: number;
  concurrency: number;
  elapsedMs: number;
  rows: ModelingBatchRowResult[];
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = canonicalize((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
}

export function computeBatchRowHash(
  row: { itemId: string; payload: Record<string, unknown> },
  sharedConfig?: Record<string, unknown>,
): string {
  return crypto
    .createHash("sha256")
    .update(
      JSON.stringify(canonicalize({ itemId: row.itemId, payload: row.payload, sharedConfig })),
    )
    .digest("hex");
}

export function allocateRevisionedOutputPath(baseDir: string, stem: string, ext: string): string {
  const safeStem = stem.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "") || "scene";
  const safeExt = ext.startsWith(".") ? ext : `.${ext}`;
  const first = resolveContainedPlatformPath(baseDir, `${safeStem}${safeExt}`);
  if (!fs.existsSync(first)) return first;
  for (let rev = 2; rev < 10_000; rev++) {
    const candidate = resolveContainedPlatformPath(baseDir, `${safeStem}.r${rev}${safeExt}`);
    if (!fs.existsSync(candidate)) return candidate;
  }
  return resolveContainedPlatformPath(baseDir, `${safeStem}.${platformShortId("r")}${safeExt}`);
}

function canReuseRow(prior: ModelingBatchRowResult | undefined, currentHash: string): boolean {
  if (prior?.status !== "succeeded") return false;
  if (typeof prior.inputHash !== "string" || prior.inputHash.length === 0) return false;
  if (prior.inputHash !== currentHash) return false;
  if (!prior.outputPath || !prior.outputSha256) return false;
  const stat = fs.statSync(prior.outputPath, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size <= 0) return false;
  try {
    return sha256FileStream(prior.outputPath).sha256 === prior.outputSha256;
  } catch {
    return false;
  }
}

function renderMarkdown(summary: ModelingBatchSummary): string {
  const esc = (v: string) => v.replace(/[|\\\r\n]/g, " ");
  return [
    `# Modeling Batch Summary: \`${summary.batchId}\``,
    "",
    `- Total: ${summary.total} | Succeeded: ${summary.succeeded} | Failed: ${summary.failed} | Resumed: ${summary.resumed}`,
    `- Concurrency: ${summary.concurrency} | Elapsed: ${summary.elapsedMs}ms`,
    "",
    "| # | Item | Status | Resumed | Duration (ms) | Output | Errors |",
    "| ---: | --- | --- | --- | ---: | --- | --- |",
    ...summary.rows.map(
      (r) =>
        `| ${r.index + 1} | ${esc(r.itemId)} | ${r.status} | ${r.resumed ? "yes" : "no"} | ${r.durationMs} | ${esc(r.outputPath ?? "-")} | ${esc(r.errors.join(" · "))} |`,
    ),
    "",
  ].join("\n");
}

function buildSnapshot(
  batchId: string,
  outputDir: string,
  summaryJsonPath: string,
  summaryMarkdownPath: string,
  total: number,
  concurrency: number,
  startedMs: number,
  rows: Array<ModelingBatchRowResult | undefined>,
): ModelingBatchSummary {
  const completed = rows.filter((r): r is ModelingBatchRowResult => Boolean(r));
  const succeeded = completed.filter((r) => r.status === "succeeded").length;
  return {
    batchId,
    outputDir,
    summaryJsonPath,
    summaryMarkdownPath,
    total,
    succeeded,
    failed: completed.length - succeeded,
    resumed: completed.filter((r) => r.resumed).length,
    concurrency,
    elapsedMs: Date.now() - startedMs,
    rows: completed.sort((a, b) => a.index - b.index),
  };
}

export async function runModelingBatch<T extends ModelingBatchRowInput>(options: {
  batchId?: string;
  outputDir: string;
  rows: T[];
  sharedConfig?: Record<string, unknown>;
  concurrency?: number;
  resumeFromBatchDir?: string;
  retryFailedOnly?: boolean;
  signal?: AbortSignal;
  executeRow: (
    row: T,
    ctx: { index: number; batchDir: string; signal?: AbortSignal },
  ) => Promise<{
    status?: ModelingBatchRowStatus;
    outputPath?: string;
    outputSha256?: string;
    revisionedScriptPath?: string;
    errors?: string[];
  }>;
}): Promise<ModelingBatchSummary> {
  const startedMs = Date.now();
  const resumeDir = options.resumeFromBatchDir
    ? path.resolve(options.resumeFromBatchDir)
    : undefined;
  let priorSummary: ModelingBatchSummary | undefined;
  if (resumeDir) {
    const priorPath = path.join(resumeDir, "batch-summary.json");
    if (fs.statSync(priorPath, { throwIfNoEntry: false })?.isFile()) {
      priorSummary = JSON.parse(fs.readFileSync(priorPath, "utf8")) as ModelingBatchSummary;
    }
  }
  const outputDir = path.resolve(options.outputDir || resumeDir || ".");
  fs.mkdirSync(outputDir, { recursive: true });
  const batchId =
    options.batchId ??
    (priorSummary && resumeDir === outputDir ? priorSummary.batchId : undefined) ??
    platformShortId("mbatch");
  const summaryJsonPath = resolveContainedPlatformPath(outputDir, "batch-summary.json");
  const summaryMarkdownPath = resolveContainedPlatformPath(outputDir, "batch-summary.md");
  const concurrency = Math.max(1, Math.min(8, Math.trunc(options.concurrency ?? 2)));

  const priorById = new Map<string, ModelingBatchRowResult>();
  for (const r of priorSummary?.rows ?? []) {
    priorById.set(r.itemId, r);
  }

  const results = new Array<ModelingBatchRowResult | undefined>(options.rows.length);
  const persistSnapshot = () => {
    const snap = buildSnapshot(
      batchId,
      outputDir,
      summaryJsonPath,
      summaryMarkdownPath,
      options.rows.length,
      concurrency,
      startedMs,
      results,
    );
    try {
      atomicWritePlatformFile(outputDir, summaryJsonPath, `${JSON.stringify(snap, null, 2)}\n`);
      atomicWritePlatformFile(outputDir, summaryMarkdownPath, renderMarkdown(snap));
    } catch {
      // Checkpoint write errors must not drop already computed row results.
    }
    return snap;
  };

  let cursor = 0;
  const worker = async () => {
    while (cursor < options.rows.length) {
      const idx = cursor++;
      const row = options.rows[idx]!;
      const rowStart = Date.now();
      let inputHash = "";
      try {
        inputHash = row.inputHash ?? computeBatchRowHash(row, options.sharedConfig);
        const prior = priorById.get(row.itemId);
        if (canReuseRow(prior, inputHash) && prior) {
          results[idx] = {
            ...prior,
            index: idx,
            resumed: true,
            inputHash,
            durationMs: Date.now() - rowStart,
          };
          persistSnapshot();
          continue;
        }
        options.signal?.throwIfAborted();
        const out = await options.executeRow(row, {
          index: idx,
          batchDir: outputDir,
          signal: options.signal,
        });
        const outStat = out.outputPath
          ? fs.statSync(out.outputPath, { throwIfNoEntry: false })
          : undefined;
        const hasOutputFile = Boolean(out.outputPath && outStat?.isFile() && outStat.size > 0);
        const diskSha256 =
          out.outputPath && outStat?.isFile() ? sha256FileStream(out.outputPath).sha256 : undefined;
        const errors = [...(out.errors ?? [])];
        let status: ModelingBatchRowStatus;
        if (out.outputSha256 && diskSha256 && out.outputSha256 !== diskSha256) {
          status = "authoring_failed";
          errors.push(
            `Output SHA-256 mismatch for '${out.outputPath}': expected ${out.outputSha256}, actual ${diskSha256}.`,
          );
        } else if (out.status !== undefined) {
          status = out.status;
        } else if (hasOutputFile) {
          status = "succeeded";
        } else {
          status = "authoring_failed";
          errors.push("Row executor returned no status and no valid outputPath.");
        }
        results[idx] = {
          index: idx,
          itemId: row.itemId,
          status,
          resumed: false,
          inputHash,
          durationMs: Date.now() - rowStart,
          outputPath: out.outputPath,
          outputSha256: diskSha256,
          revisionedScriptPath: out.revisionedScriptPath,
          errors,
        };
      } catch (error) {
        results[idx] = {
          index: idx,
          itemId: row.itemId,
          status: "authoring_failed",
          resumed: false,
          inputHash,
          durationMs: Date.now() - rowStart,
          errors: [error instanceof Error ? error.message : String(error)],
        };
      }
      persistSnapshot();
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, options.rows.length) }, () => worker()),
  );
  return persistSnapshot();
}
