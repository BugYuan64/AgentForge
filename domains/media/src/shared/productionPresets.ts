import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Page } from "playwright-core";
import {
  embedGlbPbrMaterial,
  type GlbPbrTextureMap,
} from "../../../../platform/core/glbMaterial.js";
import { defaultToolDriverRegistry } from "../../../../platform/plugins/toolDriver.js";
import { captureUiPage, recordWebScene, renderPageAt } from "../image/capture.js";
import { writeCustomShot } from "../video-code/customShotSandbox.js";
import { probeMedia } from "../video-code/qc.js";
import { CustomShotSchema } from "./contracts/project.js";
import { sha256File, sha256String, shortId } from "./hash.js";
import type { IVideoWorkspace } from "./interfaces.js";
import { resolveContainedPath } from "./paths.js";
import { resolveRuntimeToolCommand } from "./pluginRegistry.js";
import { findPreset, resolvePresetFile } from "./presetCatalog.js";

export function applyShotPreset(
  workspace: IVideoWorkspace,
  repoRoot: string,
  projectId: string,
  options: {
    shotId: string;
    presetId: string;
    title?: string;
    durationInFrames?: number;
    props?: Record<string, unknown>;
    expectedRevision?: number;
    allowedImports: string[];
  },
) {
  const { shotId, presetId, allowedImports } = options;
  const preset = findPreset(repoRoot, "shots", presetId);
  const { storyboard, revision, customShots } = workspace.loadProject(projectId);
  const existing = storyboard.shots.find((shot) => shot.id === shotId);
  const source = fs.readFileSync(resolvePresetFile(repoRoot, "shots", preset), "utf8");
  // A retry can reuse edited fields. A different TSX recipe may expect incompatible props.
  const sameRecipe =
    existing?.kind === "custom" && customShots[shotId]?.sha256 === sha256String(source);
  const presetShot = CustomShotSchema.parse({
    transition: preset.transition ?? "cut",
    ...existing,
    id: shotId,
    kind: "custom",
    customFile: `shots/${shotId}.tsx`,
    title: options.title ?? existing?.title ?? preset.name,
    durationInFrames:
      options.durationInFrames ??
      existing?.durationInFrames ??
      Math.round((preset.durationSec ?? 4) * storyboard.fps),
    props: { ...preset.defaultProps, ...(sameRecipe && existing.props), ...options.props },
  });
  return writeCustomShot(workspace, projectId, shotId, source, {
    repoRoot,
    allowedImports,
    presetShot,
    expectedRevision: options.expectedRevision ?? revision,
  });
}

interface PresetOutput {
  presetId: string;
  assetId?: string;
}

// Use the same textured GLB as the live Three.js renderer with the bundled Blender helper.
export async function renderBlenderPreset(
  workspace: IVideoWorkspace,
  repoRoot: string,
  projectId: string,
  options: PresetOutput & {
    materialId?: string;
    hdriId?: string;
    screenAssetId?: string;
    width?: number;
    height?: number;
    samples?: number;
    azimuth?: number;
    elevation?: number;
    placement?: "center" | "left" | "right" | "lower";
  },
) {
  const project = workspace.loadProject(projectId);
  const blender = resolveRuntimeToolCommand("blender-3d", "");
  if (!blender) throw new Error("Enable an installed blender-3d command in the plugin registry");
  const model = findPreset(repoRoot, "models", options.presetId);
  const env = findPreset(repoRoot, "hdri", options.hdriId ?? "photostudio-softbox");
  const screen = project.assets.find((asset) => asset.id === options.screenAssetId);
  if (
    options.screenAssetId &&
    (!model.screenMeshName || !screen || !["ui_capture", "image"].includes(screen.kind))
  ) {
    throw new Error("screenAssetId requires a project image and a device with a Screen mesh");
  }
  const tmp = resolveContainedPath(workspace.getProjectPaths(projectId).projectDir, ".tmp");
  fs.mkdirSync(tmp, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tmp, "blender-"));
  try {
    let input = resolvePresetFile(repoRoot, "models", model);
    if (options.materialId) {
      const material = findPreset(repoRoot, "materials", options.materialId);
      if (!model.bodyMaterialName) {
        throw new Error(`Model '${model.id}' requires a UV-mapped body with embedded geometry`);
      }
      const readMap = (key: "baseColor" | "normal" | "orm"): GlbPbrTextureMap => {
        const file = material.maps?.[key];
        if (!file || !/\.(png|jpe?g)$/i.test(file)) {
          throw new Error(`Missing ${key} map for '${material.id}'`);
        }
        return {
          bytes: fs.readFileSync(resolvePresetFile(repoRoot, "materials", material, file)),
          mimeType: /\.png$/i.test(file) ? "image/png" : "image/jpeg",
        };
      };
      input = path.join(dir, "model.glb");
      fs.writeFileSync(
        input,
        embedGlbPbrMaterial(
          fs.readFileSync(resolvePresetFile(repoRoot, "models", model)),
          {
            maps: {
              baseColor: readMap("baseColor"),
              normal: readMap("normal"),
              orm: readMap("orm"),
            },
            parameters: material.parameters,
          },
          { bodyMaterialName: model.bodyMaterialName, label: model.id },
        ),
      );
    }
    const output = path.join(dir, "product.png");
    const {
      width = 1280,
      height = 720,
      samples = 16,
      azimuth = 24,
      elevation = 14,
      placement = "center",
    } = options;
    const screenImagePath = screen
      ? workspace.resolveAssetAbsolutePath(projectId, screen.id)
      : undefined;
    if (!defaultToolDriverRegistry.has("blender-3d")) {
      throw new Error(
        "ToolDriverPlugin 'blender-3d' is not registered in this process. Load the modeling domain driver or invoke modeling MCP 'render_studio_still'.",
      );
    }
    const invokeResult = await defaultToolDriverRegistry.invoke(
      "blender-3d",
      { id: "blender-3d", enabled: true, command: blender },
      {
        action: "render_product_studio",
        repoRoot,
        cwd: dir,
        args: {
          inputGlbPath: input,
          outputPngPath: output,
          hdriPath: resolvePresetFile(repoRoot, "hdri", env),
          ...(screenImagePath ? { screenImagePath } : {}),
          width,
          height,
          samples,
          azimuth,
          elevation,
          placement,
          engine: "CYCLES",
        },
      },
    );
    if (!invokeResult.ok) {
      throw new Error(invokeResult.error || "Blender driver failed to render product preset");
    }
    const png = fs.readFileSync(output);
    if (
      png.toString("ascii", 1, 4) !== "PNG" ||
      png.readUInt32BE(16) !== width ||
      png.readUInt32BE(20) !== height
    ) {
      throw new Error("Blender produced an invalid product image");
    }
    const id = options.assetId ?? shortId("product");
    const result = workspace.writeAssetBuffer(projectId, png, {
      id,
      kind: "image",
      filename: `product-${sha256String(id).slice(0, 16)}.png`,
      width,
      height,
    });
    return { ...result, absolutePath: workspace.resolveAssetAbsolutePath(projectId, id) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

function imageData(file: string) {
  const ext = path.extname(file).toLowerCase().slice(1);
  if (!["png", "jpeg", "jpg", "webp"].includes(ext))
    throw new Error("A PNG, JPEG or WebP image is required");
  return `data:image/${ext === "jpg" ? "jpeg" : ext};base64,${fs.readFileSync(file, "base64")}`;
}

function escapeText(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

async function fitTemplate(page: Page) {
  await page.evaluate(async () => {
    await Promise.all(Array.from(document.images, (image) => image.decode()));
    await document.fonts.ready;
    for (const face of document.fonts)
      if (face.status === "error") throw new Error(`Font failed: ${face.family}`);
    for (const field of document.querySelectorAll<HTMLElement>("[data-fit]")) {
      let size = parseFloat(getComputedStyle(field).fontSize);
      while (
        field.scrollWidth > field.clientWidth + 1 ||
        field.scrollHeight > field.clientHeight + 1
      ) {
        if (size <= 12) throw new Error(`Text exceeds template bounds: ${field.dataset.fit}`);
        size -= 1;
        field.style.fontSize = `${size}px`;
      }
    }
  });
}

export function renderImageTemplate(
  workspace: IVideoWorkspace,
  repoRoot: string,
  projectId: string,
  options: PresetOutput & {
    props?: Record<string, string>;
    imageAssetId?: string;
    fontId?: string;
  },
) {
  const preset = findPreset(repoRoot, "image-templates", options.presetId);
  const fields = preset.defaultProps ?? {};
  for (const key of Object.keys(options.props ?? {})) {
    if (!Object.hasOwn(fields, key))
      throw new Error(
        `Unknown field '${key}'. This template accepts ${Object.keys(fields).join(", ")}`,
      );
  }
  const data = { ...fields, ...options.props };
  const template = fs.readFileSync(resolvePresetFile(repoRoot, "image-templates", preset), "utf8");
  const htmlContent = template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
    if (key === "image") {
      if (options.imageAssetId)
        return imageData(workspace.resolveAssetAbsolutePath(projectId, options.imageAssetId));
      const anchor = findPreset(repoRoot, "style-anchors", preset.defaultImageId!);
      return imageData(resolvePresetFile(repoRoot, "style-anchors", anchor));
    }
    if (key === "fontFace") {
      const font = findPreset(repoRoot, "fonts", options.fontId ?? preset.defaultFontId!);
      const file = resolvePresetFile(repoRoot, "fonts", font);
      const format = path.extname(file).slice(1).toLowerCase();
      return `@font-face{font-family:PresetFont;src:url(data:font/${format};base64,${fs.readFileSync(file, "base64")});}`;
    }
    if (!Object.hasOwn(data, key)) throw new Error(`Unbound template field '${key}'`);
    return escapeText(String(data[key]));
  });
  return captureUiPage(workspace, projectId, {
    htmlContent,
    assetId: options.assetId,
    kind: "image",
    width: preset.width,
    height: preset.height,
    beforeCapture: fitTemplate,
  });
}

interface ShaderOptions extends PresetOutput {
  output?: "image" | "video";
  width?: number;
  height?: number;
  fps?: number;
  durationSec?: number;
  timeSec?: number;
  fromAssetId?: string;
  toAssetId?: string;
}

/** WebGL textures use a lower-left origin, matching the catalog's gl_FragCoord UVs. */
export async function renderShader(
  workspace: IVideoWorkspace,
  repoRoot: string,
  projectId: string,
  options: ShaderOptions,
) {
  const {
    width = 1280,
    height = 720,
    fps = 30,
    durationSec = 4,
    assetId,
    fromAssetId,
    toAssetId,
  } = options;
  const preset = findPreset(repoRoot, "shaders", options.presetId);
  const fragment = fs.readFileSync(resolvePresetFile(repoRoot, "shaders", preset), "utf8");
  const inputs: string[] = [];
  if (preset.kind === "transition") {
    if (!fromAssetId || !toAssetId)
      throw new Error("Transition shaders require fromAssetId and toAssetId");
    for (const id of [fromAssetId, toAssetId])
      inputs.push(imageData(workspace.resolveAssetAbsolutePath(projectId, id)));
  }
  const duration = (Math.max(2, Math.round(durationSec * fps)) - 1) / fps;
  const preparePage = async (page: Page) => {
    await page.evaluate(
      async ({ fragment, inputs, duration }) => {
        const canvas = document.querySelector("canvas")!;
        const gl = canvas.getContext("webgl", { preserveDrawingBuffer: true, alpha: false });
        if (!gl) throw new Error("WebGL is unavailable");
        const program = gl.createProgram()!;
        for (const [type, source] of [
          [gl.VERTEX_SHADER, "attribute vec2 p; void main(){gl_Position=vec4(p,0.,1.);}"],
          [gl.FRAGMENT_SHADER, fragment],
        ] as const) {
          const shader = gl.createShader(type)!;
          gl.shaderSource(shader, source);
          gl.compileShader(shader);
          if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS))
            throw new Error(gl.getShaderInfoLog(shader) ?? "Invalid shader");
          gl.attachShader(program, shader);
        }
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS))
          throw new Error(gl.getProgramInfoLog(program) ?? "Shader link failed");
        gl.useProgram(program);
        gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
        const p = gl.getAttribLocation(program, "p");
        gl.enableVertexAttribArray(p);
        gl.vertexAttribPointer(p, 2, gl.FLOAT, false, 0, 0);
        gl.uniform2f(gl.getUniformLocation(program, "u_resolution"), canvas.width, canvas.height);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        for (const [slot, url] of inputs.entries()) {
          const image = new Image();
          image.src = url;
          await image.decode();
          gl.activeTexture(gl.TEXTURE0 + slot);
          gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
          gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
          gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
          gl.uniform1i(gl.getUniformLocation(program, slot === 0 ? "u_from" : "u_to"), slot);
        }
        const time = gl.getUniformLocation(program, "u_time");
        const progress = gl.getUniformLocation(program, "u_progress");
        Object.assign(window, {
          renderAt(t: number) {
            gl.uniform1f(time, t);
            gl.uniform1f(progress, Math.min(1, t / duration));
            gl.drawArrays(gl.TRIANGLES, 0, 3);
            if (gl.getError() !== gl.NO_ERROR) throw new Error("WebGL failed to render shader");
          },
        });
      },
      { fragment, inputs, duration },
    );
  };
  const htmlContent = `<!doctype html><style>body{margin:0;overflow:hidden}</style><canvas width="${width}" height="${height}"></canvas>`;
  if (options.output === "video")
    return recordWebScene(workspace, projectId, {
      assetId,
      htmlContent,
      width,
      height,
      fps,
      durationSec,
      frameMode: "renderAt",
      preparePage,
    });
  return captureUiPage(workspace, projectId, {
    assetId,
    htmlContent,
    width,
    height,
    kind: "image",
    beforeCapture: async (page) => {
      await preparePage(page);
      await renderPageAt(page, options.timeSec ?? duration / 2);
    },
  });
}

// Manim scenes must match their catalog hash. Each process gets its own media directory.
export async function renderManimScene(
  workspace: IVideoWorkspace,
  repoRoot: string,
  projectId: string,
  options: PresetOutput & { quality?: "preview" | "high" },
) {
  workspace.loadProject(projectId);
  const manim = resolveRuntimeToolCommand("manim", "");
  if (!manim) throw new Error("Enable an installed manim command in the plugin registry");
  const preset = findPreset(repoRoot, "manim", options.presetId);
  const file = resolvePresetFile(repoRoot, "manim", preset);
  if (
    !preset.sceneName ||
    !/^[A-Za-z_]\w*$/.test(preset.sceneName) ||
    !file.endsWith(".py") ||
    sha256File(file).sha256 !== preset.sha256
  )
    throw new Error("Invalid or modified Manim preset");
  const tmp = resolveContainedPath(workspace.getProjectPaths(projectId).projectDir, ".tmp");
  fs.mkdirSync(tmp, { recursive: true });
  const dir = fs.mkdtempSync(path.join(tmp, "manim-"));
  try {
    const quality = options.quality === "high" ? "-qh" : "-ql";
    await promisify(execFile)(
      manim,
      [
        "render",
        quality,
        "--media_dir",
        dir,
        "--format",
        "mp4",
        "-o",
        "scene",
        file,
        preset.sceneName,
      ],
      {
        cwd: dir,
        windowsHide: true,
        timeout: 300000,
        env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" },
      },
    );
    const output = fs
      .readdirSync(dir, { recursive: true, encoding: "utf8" })
      .find((file) => path.basename(file) === "scene.mp4" && !file.includes("partial_movie_files"));
    if (!output) throw new Error("Manim did not produce a movie");
    const movie = resolveContainedPath(dir, output);
    const probe = probeMedia(movie);
    const id = options.assetId ?? shortId("manim");
    const result = workspace.registerAssetFromFile(projectId, movie, {
      id,
      filename: `manim-${sha256String(id).slice(0, 16)}.mp4`,
      kind: "video",
      durationSec: probe.durationSec,
      width: probe.width,
      height: probe.height,
    });
    return { ...result, absolutePath: workspace.resolveAssetAbsolutePath(projectId, id) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}
