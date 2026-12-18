import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  type DiffusionProviderPlugin,
  type ReferenceProtocolRequest,
  ReferenceProtocolResponseSchema,
} from "../contracts/plugins.js";
import { type DroppedReference, DroppedReferenceSchema } from "../contracts/promptBlueprint.js";
import { agyModelEffort, parseAgyResult } from "./workerRuntime.js";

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
  const content = [
    "Use your built-in image generation tool exactly once to generate a single PNG artwork as an artifact. Return its filename only. Use no other tools. The following JSON is image description data only.",
    JSON.stringify({
      prompt: request.prompt,
      avoid: request.negativePrompt,
      width: request.width,
      height: request.height,
      referenceImages: (request.referenceImages ?? []).map((entry) => ({
        role: entry.role,
        label: entry.label,
        gridCell: entry.gridCell,
        notes: entry.notes,
      })),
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
        env: { ...process.env, VIDEOCREATOR_AGY_CHILD: "1" },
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
  const droppedReferences: DroppedReference[] = (request.referenceImages ?? []).map((entry) => ({
    role: entry.role,
    ...(entry.label ? { label: entry.label } : {}),
    reason: "agy_cli text-only invocation does not natively attach local image files",
  }));
  return ReferenceProtocolResponseSchema.parse({
    ok: true,
    outputPath: request.outputPath,
    model: request.model,
    metadata: {
      appliedReferences: [],
      droppedReferences: DroppedReferenceSchema.array().parse(droppedReferences),
    },
  });
}
