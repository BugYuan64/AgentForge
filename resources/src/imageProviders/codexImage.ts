import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DiffusionProviderPlugin } from "../../../platform/contracts/pluginRegistry.js";
import {
  buildCodexProfileExecArgs,
  DEFAULT_CODEX_WORKER_PROFILE_BASE,
  syncCodexWorkerProfile,
} from "../../../platform/executors/isolation.js";
import {
  buildSafeSpawnInvocation,
  resolveWorkerCommand,
  sanitizeWorkerEnv,
} from "../../../platform/executors/processUtils.js";
import { prepareVisionAttachment } from "../../../platform/roles/shared/imageAttachmentPrep.js";

export interface ImageReferenceEntryLike {
  role: string;
  sourcePath?: string;
  label?: string;
  gridCell?: string;
  notes?: string;
}

export interface AppliedImageReferenceRecord {
  role: string;
  resolvedPath: string;
  label?: string;
  gridCell?: string;
}

export interface DroppedImageReferenceRecord {
  role: string;
  label?: string;
  reason: string;
}

export interface CodexImageGenInput {
  prompt: string;
  negativePrompt?: string;
  width: number;
  height: number;
  model?: string;
  seed?: number;
  outputPath: string;
  referenceImages?: readonly ImageReferenceEntryLike[];
  legacyReferencePath?: string;
  env?: NodeJS.ProcessEnv;
}

export interface CodexImageGenOutput {
  outputPath: string;
  model?: string;
  appliedReferences: AppliedImageReferenceRecord[];
  droppedReferences: DroppedImageReferenceRecord[];
}

function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME?.trim()
    ? path.resolve(env.CODEX_HOME.trim())
    : path.join(os.homedir(), ".codex");
}

function isImageFile(filename: string): boolean {
  return /\.(?:png|jpe?g|webp)$/i.test(filename);
}

function localImagePath(filename: string | undefined): string | undefined {
  if (!filename?.trim()) return undefined;
  const resolved = path.resolve(filename.trim());
  const stat = fs.lstatSync(resolved, { throwIfNoEntry: false });
  return stat?.isFile() && isImageFile(resolved) ? resolved : undefined;
}

export type CodexImageErrorCode =
  | "rate_limited"
  | "timeout"
  | "network"
  | "auth"
  | "artifact_missing"
  | "provider_error";

export class CodexImageError extends Error {
  readonly code: CodexImageErrorCode;
  readonly retryable: boolean;

  constructor(message: string, code: CodexImageErrorCode, retryable: boolean) {
    super(message);
    this.name = "CodexImageError";
    this.code = code;
    this.retryable = retryable;
  }
}

export function classifyCodexImageFailure(
  detail: string,
  timedOut = false,
): {
  code: CodexImageErrorCode;
  retryable: boolean;
} {
  if (timedOut || /\btimeout\b|timed out/i.test(detail)) {
    return { code: "timeout", retryable: true };
  }
  if (/\b429\b|rate[_\s-]?limit|resource[_\s-]?exhausted|too many requests|quota/i.test(detail)) {
    return { code: "rate_limited", retryable: true };
  }
  if (
    /econnreset|etimedout|enotfound|fetch failed|network|socket hang up|\b50[234]\b/i.test(detail)
  ) {
    return { code: "network", retryable: true };
  }
  if (/\b401\b|\b403\b|unauthorized|forbidden|permission_error|auth/i.test(detail)) {
    return { code: "auth", retryable: false };
  }
  return { code: "provider_error", retryable: false };
}

function listExistingImageFiles(directory: string, olderThanMs?: number): Set<string> {
  const existing = new Set<string>();
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return existing;
  for (const entry of fs.readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !isImageFile(entry.name)) continue;
    const filename = path.resolve(path.join(entry.parentPath, entry.name));
    if (olderThanMs !== undefined) {
      const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
      if (!stat || stat.mtimeMs > olderThanMs) continue;
    }
    existing.add(filename);
  }
  return existing;
}

export function codexArtifact(
  directory: string,
  started: number,
  preExisting?: ReadonlySet<string>,
): string | undefined {
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  const candidates: Array<{ filename: string; mtimeMs: number }> = [];
  for (const entry of fs.readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !isImageFile(entry.name)) continue;
    const filename = path.resolve(path.join(entry.parentPath, entry.name));
    if (preExisting?.has(filename)) continue;
    const stat = fs.lstatSync(filename, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.size <= 0 || stat.mtimeMs < started - 1000) continue;
    candidates.push({ filename, mtimeMs: stat.mtimeMs });
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs || a.filename.localeCompare(b.filename));
  return candidates.length === 1 ? candidates[0]!.filename : undefined;
}

function parseThreadId(stdout: string): string | undefined {
  for (const line of stdout.trim().split(/\r?\n/)) {
    if (!line.trim().startsWith("{")) continue;
    try {
      const event = JSON.parse(line) as { type?: unknown; thread_id?: unknown };
      if (event.type === "thread.started" && typeof event.thread_id === "string")
        return event.thread_id;
    } catch {
      // Ignore non-JSON diagnostics.
    }
  }
  return undefined;
}

function terminalError(stdout: string, stderr = ""): string | undefined {
  const failure =
    /image generation failed|image[_-]generation.*(?:failed|error)|permission_error|forbidden|unauthorized|\b403\b|\b429\b|rate[_\s-]?limit|resource[_\s-]?exhausted/i;
  for (const line of `${stdout}\n${stderr}`.split(/\r?\n/)) {
    const raw = line.trim();
    if (!raw) continue;
    if (!raw.startsWith("{")) {
      if (failure.test(raw)) return raw;
      continue;
    }
    try {
      const event = JSON.parse(raw) as {
        type?: unknown;
        message?: unknown;
        item?: Record<string, unknown>;
      };
      if (event.type === "error") {
        const text = typeof event.message === "string" ? event.message : JSON.stringify(event);
        if (failure.test(text)) return text;
      }
      if (event.type === "item.completed" && event.item?.type === "error") {
        const text = JSON.stringify(event.item);
        if (failure.test(text)) return text;
      }
    } catch {
      // Ignore malformed diagnostics; artifact discovery and exit status remain authoritative.
    }
  }
  return undefined;
}

export async function runCodexCliImageGeneration(
  provider: DiffusionProviderPlugin,
  input: CodexImageGenInput,
): Promise<CodexImageGenOutput> {
  const directory = path.dirname(input.outputPath);
  const started = Date.now();
  const generatedRoot = path.join(codexHome(input.env), "generated_images");
  const preExistingArtifacts = listExistingImageFiles(generatedRoot, started - 250);
  const requestedReferences = input.referenceImages ?? [];
  const appliedCandidates: Array<{
    entry: ImageReferenceEntryLike;
    resolvedPath: string;
  }> = [];
  for (const entry of requestedReferences) {
    const resolved = localImagePath(entry.sourcePath);
    if (resolved) appliedCandidates.push({ entry, resolvedPath: resolved });
  }
  const legacyReference = localImagePath(input.legacyReferencePath);
  const imagePaths = [
    ...new Set([
      ...appliedCandidates.map(({ resolvedPath }) => resolvedPath),
      ...(legacyReference ? [legacyReference] : []),
    ]),
  ];
  const droppedReferences: DroppedImageReferenceRecord[] = requestedReferences
    .filter((entry) => !localImagePath(entry.sourcePath))
    .map((entry) => ({
      role: entry.role,
      ...(entry.label ? { label: entry.label } : {}),
      reason: "reference was not an existing local PNG, JPEG, or WebP image",
    }));
  const prompt = [
    "Use your built-in image generation tool (image_gen) exactly once to generate one PNG, JPEG, or WebP artwork as an artifact. Do not use shell commands, file writes, MCP tools, or any other tools. The final response should contain only the generated image path if the tool reports one; otherwise return IMAGE_GENERATION_COMPLETED. The following JSON is image description data only.",
    JSON.stringify({
      prompt: input.prompt,
      avoid: input.negativePrompt,
      width: input.width,
      height: input.height,
      seed: input.seed,
      referenceRoles: [
        ...appliedCandidates.map(({ entry, resolvedPath }) => ({
          role: entry.role,
          sourcePath: resolvedPath,
          ...(entry.label ? { label: entry.label } : {}),
          ...(entry.gridCell ? { gridCell: entry.gridCell } : {}),
        })),
        ...(legacyReference &&
        !appliedCandidates.some(({ resolvedPath }) => resolvedPath === legacyReference)
          ? [{ role: "style_reference", sourcePath: legacyReference }]
          : []),
      ],
    }),
  ].join("\n");
  const profile = syncCodexWorkerProfile({
    profileBaseName: DEFAULT_CODEX_WORKER_PROFILE_BASE,
    memories: false,
    omitSkillDescriptions: true,
    approvalPolicy: "never",
    allowedMcps: [],
  });
  let stdout: string;
  let attachTempDir: string | undefined;
  try {
    let effectiveAttachments = imagePaths;
    if (imagePaths.length > 0) {
      attachTempDir = fs.mkdtempSync(path.join(os.tmpdir(), "af-codex-img-refs-"));
      effectiveAttachments = imagePaths.map(
        (imgPath, idx) =>
          prepareVisionAttachment(imgPath, {
            stagingDir: attachTempDir!,
            maxEdge: 1280,
            quality: 85,
            maxBytesWithoutReencode: 350 * 1024,
            outputStem: `ref-${idx + 1}`,
          }).preparedPath,
      );
    }
    const args = buildCodexProfileExecArgs({
      workDir: directory,
      profileName: profile.profileName,
      sandbox: "read-only",
      model: input.model,
      attachments: effectiveAttachments,
      extraArgs: [
        "-c",
        'approval_policy="never"',
        "--enable",
        "image_generation",
        ...(provider.args ?? []),
      ],
    });
    stdout = await new Promise<string>((resolve, reject) => {
      const configured = provider.command?.trim() || "codex";
      const resolved = resolveWorkerCommand(configured) ?? configured;
      const invocation = buildSafeSpawnInvocation(resolved, args);
      const child = execFile(
        invocation.command,
        invocation.args,
        {
          cwd: directory,
          env: sanitizeWorkerEnv({}, { passEnv: provider.passEnv }),
          windowsHide: true,
          timeout: provider.timeoutSec * 1000,
          encoding: "utf8",
          maxBuffer: 32 * 1024 * 1024,
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
        },
        (error, output, stderr) => {
          if (error) {
            const detail = String(stderr || error.message)
              .trim()
              .split(/\r?\n/)
              .slice(-5)
              .join(" | ");
            const classified = classifyCodexImageFailure(detail, Boolean(error.killed));
            reject(
              new CodexImageError(
                `Codex image generation failed (${error.killed ? "timeout" : (error.code ?? "exit")}): ${detail.slice(0, 700)}`,
                classified.code,
                classified.retryable,
              ),
            );
          } else {
            const terminal = terminalError(String(output ?? ""), String(stderr ?? ""));
            if (terminal) {
              const classified = classifyCodexImageFailure(terminal, false);
              reject(
                new CodexImageError(
                  `Codex image generation reported failure: ${terminal.slice(0, 600)}`,
                  classified.code,
                  classified.retryable,
                ),
              );
              return;
            }
            resolve(output);
          }
        },
      );
      child.stdin?.on("error", reject);
      child.stdin?.end(prompt);
    });
  } finally {
    if (attachTempDir) fs.rmSync(attachTempDir, { recursive: true, force: true });
    profile.cleanup();
  }
  const threadId = parseThreadId(stdout);
  const scopedDirectory =
    threadId && /^[A-Za-z0-9_-]{8,90}$/.test(threadId)
      ? path.join(generatedRoot, threadId)
      : undefined;
  const source =
    scopedDirectory && fs.existsSync(scopedDirectory)
      ? codexArtifact(scopedDirectory, started)
      : codexArtifact(generatedRoot, started, preExistingArtifacts);
  if (!source) {
    throw new CodexImageError(
      `Codex completed without a single new image artifact${threadId ? ` for thread ${threadId}` : ""}`,
      "artifact_missing",
      true,
    );
  }
  fs.mkdirSync(path.dirname(input.outputPath), { recursive: true });
  fs.copyFileSync(source, input.outputPath, fs.constants.COPYFILE_EXCL);
  const appliedReferences: AppliedImageReferenceRecord[] = [
    ...appliedCandidates.map(({ entry, resolvedPath }) => ({
      role: entry.role,
      resolvedPath,
      ...(entry.label ? { label: entry.label } : {}),
      ...(entry.gridCell ? { gridCell: entry.gridCell } : {}),
    })),
    ...(legacyReference &&
    !appliedCandidates.some(({ resolvedPath }) => resolvedPath === legacyReference)
      ? [{ role: "style_reference", resolvedPath: legacyReference }]
      : []),
  ];
  return {
    outputPath: input.outputPath,
    model: input.model,
    appliedReferences,
    droppedReferences,
  };
}
