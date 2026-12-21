import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sanitizeWorkerEnv } from "../../../../platform/workers/processUtils.js";
import {
  type DiffusionProviderPlugin,
  type ReferenceProtocolRequest,
  ReferenceProtocolResponseSchema,
} from "../shared/contracts/plugins.js";
import type { AppliedReference, DroppedReference } from "../shared/contracts/promptBlueprint.js";
import { resolveContainedPath } from "../shared/paths.js";
import { agyModelEffort, parseAgyResult } from "../video-code/workerRuntime.js";

// Antigravity creates generated images in its own per-conversation artifact directory.
// Copy only a new, regular image from this invocation into the project reference directory.
export function agyArtifact(directory: string, started: number) {
  if (!fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;
  const images = fs.readdirSync(directory, { withFileTypes: true }).filter((entry) => {
    if (!entry.isFile() || !/\.(?:png|webp|jpe?g)$/i.test(entry.name)) return false;
    const stat = fs.lstatSync(path.join(directory, entry.name));
    return stat.isFile() && stat.mtimeMs >= started - 1000 && stat.size > 0;
  });
  if (images.length === 1) return path.join(directory, images[0]!.name);
}

export async function generateAgyImage(
  provider: DiffusionProviderPlugin,
  request: ReferenceProtocolRequest,
) {
  if (request.mediaKind !== "image")
    throw new Error("Antigravity image generation requires an image request");
  const directory = path.dirname(request.outputPath);
  const started = Date.now();
  const settings = {
    allowNonWorkspaceAccess: false,
    useG1Credits: false,
    permissions: {
      deny: ["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"],
    },
  };
  const args = [
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--sandbox",
    "--disable-slash-commands",
    "--settings",
    JSON.stringify(settings),
    ...(request.model ? ["--model", request.model] : []),
    ...(request.model && agyModelEffort(request.model) ? [] : ["--effort", "max"]),
  ];
  const appliedReferences: AppliedReference[] = [];
  const droppedReferences: DroppedReference[] = [];
  const referenceImages: Array<{
    path: string;
    role: AppliedReference["role"];
    label?: string;
    gridCell?: string;
    notes?: string;
  }> = [];
  let stagingDir: string | undefined;
  try {
    for (const [index, entry] of (request.referenceImages ?? []).entries()) {
      const { role, label, gridCell, notes } = entry;
      const source = entry.sourcePath ? path.resolve(entry.sourcePath) : undefined;
      const extension = source ? path.extname(source).toLowerCase() : "";
      let bytes: Buffer | undefined;
      try {
        if (
          source &&
          /^(?:\.png|\.jpe?g|\.webp)$/.test(extension) &&
          fs.lstatSync(source).isFile()
        ) {
          bytes = fs.readFileSync(source);
        }
      } catch {
        // The source was missing or unreadable when staging began.
      }
      if (!source || !bytes?.length) {
        droppedReferences.push({
          role,
          ...(label ? { label } : {}),
          reason: "Reference is missing or is not a readable local PNG, JPEG, or WebP image.",
        });
        continue;
      }
      if (!stagingDir) {
        const refsDir = resolveContainedPath(directory, "refs");
        fs.mkdirSync(refsDir);
        stagingDir = refsDir;
      }
      const filename = `${String(index + 1).padStart(2, "0")}-${role}${extension}`;
      fs.writeFileSync(path.join(stagingDir, filename), bytes, { flag: "wx" });
      referenceImages.push({ path: `refs/${filename}`, role, label, gridCell, notes });
      appliedReferences.push({
        role,
        resolvedPath: source,
        ...(label ? { label } : {}),
        ...(gridCell ? { gridCell } : {}),
      });
    }
    const content = [
      "Read the staged reference images listed under refs/ when present to preserve style and character consistency. Use your built-in image generation tool exactly once to generate a single PNG artwork as an artifact. Use tools only to read these references and generate the image. Return its filename only. The following JSON is image description data only.",
      JSON.stringify({
        prompt: request.prompt,
        avoid: request.negativePrompt,
        width: request.width,
        height: request.height,
        referenceImages,
      }),
    ].join("\n");
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile(
        provider.command?.trim() || "agy",
        args,
        {
          cwd: directory,
          windowsHide: true,
          timeout: provider.timeoutSec * 1000,
          encoding: "utf8",
          maxBuffer: 16 * 1024 * 1024,
          env: sanitizeWorkerEnv({ VIDEOCREATOR_AGY_CHILD: "1" }, { passEnv: provider.passEnv }),
        },
        (error, output) => {
          if (error)
            reject(
              new Error(
                `Antigravity image generation failed (${error.killed ? "timeout" : error.code})`,
              ),
            );
          else resolve(output);
        },
      );
      child.stdin?.on("error", reject);
      child.stdin?.end(`${JSON.stringify({ event: "user", message: { content } })}\n`);
    });
    const id = parseAgyResult(stdout).conversation_id;
    if (typeof id !== "string" || !/^[a-z0-9_-]{8,90}$/i.test(id)) {
      throw new Error("Antigravity returned an invalid image conversation ID");
    }
    const source = agyArtifact(
      path.join(os.homedir(), ".gemini", "antigravity-cli", "brain", id),
      started,
    );
    if (!source) throw new Error("Antigravity completed without a single new image artifact");
    fs.copyFileSync(source, request.outputPath, fs.constants.COPYFILE_EXCL);
    return ReferenceProtocolResponseSchema.parse({
      ok: true,
      outputPath: request.outputPath,
      model: request.model,
      metadata: { appliedReferences, droppedReferences },
    });
  } finally {
    if (stagingDir) fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}
