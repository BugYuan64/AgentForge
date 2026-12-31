import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  scanBlenderDeprecatedApis,
  scanBlenderRenderLogs,
  verifyBlenderScript,
} from "../../domains/modeling/src/blenderVerify.js";
import {
  dispatchBlenderSceneWorkers,
  smokeVerifyBlenderScene,
} from "../../domains/modeling/src/blenderWorker.js";
import { createModelingMcpServer } from "../../domains/modeling/src/mcp/server.js";
import { ModelingDomainAdapter } from "../../domains/modeling/src/modelingAdapter.js";
import {
  blenderModelingCommand,
  probeModelingTool,
} from "../../domains/modeling/src/providerRegistry.js";
import {
  classifyAgyImageFailure,
  generateAgyImage,
  ImageProviderError,
} from "../../domains/video/src/image/agyImage.js";
import {
  DiffusionProviderPluginSchema,
  ReferenceProtocolRequestSchema,
} from "../../domains/video/src/shared/contracts/index.js";
import { defaultPlatformConfigContext } from "../../platform/config/runtimeContext.js";

const mockExecFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:child_process")>();
  const { promisify } = await import("node:util");
  const originalCustom = (
    original.execFile as typeof original.execFile & {
      [promisify.custom]?: (
        ...a: unknown[]
      ) => Promise<{ stdout: string | Buffer; stderr: string | Buffer }>;
    }
  )[promisify.custom];
  const wrappedExecFile = Object.assign(
    (...args: unknown[]) => {
      if (mockExecFile.getMockImplementation()) {
        return mockExecFile(...args);
      }
      return (original.execFile as (...a: unknown[]) => unknown)(...args);
    },
    {
      [promisify.custom]: (...args: unknown[]) => {
        if (mockExecFile.getMockImplementation()) {
          return new Promise<{ stdout: string | Buffer; stderr: string | Buffer }>(
            (resolve, reject) => {
              mockExecFile(
                ...args,
                (err: unknown, stdout: string | Buffer, stderr: string | Buffer) => {
                  if (err) reject(err);
                  else resolve({ stdout, stderr });
                },
              );
            },
          );
        }
        return originalCustom!(...args);
      },
    },
  );
  return {
    ...original,
    execFile: wrappedExecFile,
  };
});

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const tempRoot = fs.realpathSync(os.tmpdir());
const tempDirs: string[] = [];

function makeTempDir(prefix = "af-p2p3-"): string {
  const dir = fs.mkdtempSync(path.join(tempRoot, prefix));
  tempDirs.push(dir);
  return dir;
}

function makeColorPng(outPath: string, color: string): void {
  execFileSync(
    "ffmpeg",
    ["-y", "-f", "lavfi", "-i", `color=c=${color}:s=160x90:d=1`, "-frames:v", "1", outPath],
    { windowsHide: true, stdio: "ignore" },
  );
}

afterEach(() => {
  defaultPlatformConfigContext.reset();
  vi.restoreAllMocks();
  mockExecFile.mockReset();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe("P2: Blender 5.3 compatibility, blender_script_verify & parallel 3D scene workers", () => {
  it("#6 & #8 detects unguarded Blender 4.x APIs, respects version guards, flags EEVEE shadow buffer logs & black frames", () => {
    const badScript = `import bpy
scene = bpy.context.scene
scene.use_nodes = True
comp = scene.node_tree.nodes.new("CompositorNodeComposite")
glare = scene.node_tree.nodes.new("CompositorNodeGlare")
glare.glare_type = "FOG_GLOW"
bpy.ops.import_scene.obj(filepath="mesh.obj")
`;
    const issues = scanBlenderDeprecatedApis(badScript);
    expect(
      issues.some((i) => i.code === "BLENDER_53_REMOVED_COMPOSITE_NODE" && i.severity === "error"),
    ).toBe(true);
    expect(
      issues.some((i) => i.code === "BLENDER_53_GLARE_ENUM_LITERAL" && i.severity === "warning"),
    ).toBe(true);
    expect(
      issues.some((i) => i.code === "BLENDER_4_REMOVED_LEGACY_IMPORTER" && i.severity === "error"),
    ).toBe(true);

    const guardedScript = `import bpy
scene = bpy.context.scene
if hasattr(scene, "compositing_node_group"):
    pass
else:
    scene.use_nodes = True
    comp = scene.node_tree.nodes.new("CompositorNodeComposite")
`;
    const guardedIssues = scanBlenderDeprecatedApis(guardedScript);
    expect(guardedIssues.every((i) => i.severity === "info")).toBe(true);

    const logs = scanBlenderRenderLogs(
      'Warning: Shadow buffer full, disabling shadows for light Fill_02\nTraceback (most recent call last):\nTypeError: enum "FOG_GLOW" not found',
    );
    expect(logs.some((l) => l.code === "EEVEE_SHADOW_BUFFER_FULL" && l.severity === "error")).toBe(
      true,
    );
    expect(logs.some((l) => l.code === "PYTHON_TRACEBACK" && l.severity === "error")).toBe(true);

    const tmp = makeTempDir("af-p2-verify-");
    const blackPng = path.join(tmp, "black.png");
    makeColorPng(blackPng, "0x000000");

    const badSyntax = verifyBlenderScript({ scriptCode: "def broken(:\n  pass\n" });
    expect(badSyntax.ok).toBe(false);
    expect(badSyntax.syntaxOk).toBe(false);

    const blackCheck = verifyBlenderScript({
      scriptCode: "import bpy\nprint('ok')\n",
      framePaths: [blackPng],
      renderLogs: "Shadow buffer full",
    });
    expect(blackCheck.ok).toBe(false);
    expect(blackCheck.frameChecks[0]?.isNearBlack).toBe(true);
    expect(blackCheck.blockingIssues.some((b) => b.includes("EEVEE_SHADOW_BUFFER_FULL"))).toBe(
      true,
    );
  });

  it("#7 exposes modeling.author_blender_scene with supportsWorkers=true and stages Zero-MCP bundles with 3d-blender-modeling skill", async () => {
    const dataRoot = makeTempDir("af-p2-mod-");
    const adapter = new ModelingDomainAdapter({ repoRoot, dataRoot });
    const caps = adapter.capabilities();
    const authorCap = caps.find((c) => c.capability === "modeling.author_blender_scene");
    expect(authorCap).toBeDefined();
    expect(authorCap?.supportsWorkers).toBe(true);

    const batch = await dispatchBlenderSceneWorkers({
      repoRoot,
      dataRoot,
      dryRun: true,
      tasks: [
        { sceneId: "shot_01", brief: "Hero tea vessel under soft studio light" },
        { sceneId: "shot_02", brief: "Macro steam curl above ceramic rim" },
      ],
    });
    expect(batch.total).toBe(2);
    expect(batch.succeeded).toBe(2);
    for (const item of batch.results) {
      expect(item.mode).toBe("dry_run");
      expect(item.skillPaths.some((p) => p.includes("3d-blender-modeling"))).toBe(true);
      expect(
        fs.existsSync(
          path.join(
            item.isolatedWorkDir,
            "skills/3d-blender-modeling/references/blender-5.3-eevee-compat.md",
          ),
        ),
      ).toBe(true);
      expect(fs.existsSync(path.join(item.isolatedWorkDir, "context/shared/common_3d.py"))).toBe(
        true,
      );
    }

    // Verify Modeling MCP exposes verify_blender_script, author_scene, and modeling_project (11 tools)
    const srv = createModelingMcpServer({ repoRoot, dataRoot });
    const client = new Client({ name: "p2-mod-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([srv.server.connect(st), client.connect(ct)]);
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(11);

      const verifyRes = await client.callTool({
        name: "inspect_glb",
        arguments: {
          action: "verify_blender_script",
          scriptCode:
            'import bpy\nn = bpy.context.scene.node_tree.nodes.new("CompositorNodeComposite")\n',
        },
      });
      const verifyJson = JSON.parse((verifyRes.content as Array<{ text: string }>)[0]!.text) as {
        ok: boolean;
        blockingIssues: string[];
      };
      expect(verifyJson.ok).toBe(false);
      expect(
        verifyJson.blockingIssues.some((b) => b.includes("BLENDER_53_REMOVED_COMPOSITE_NODE")),
      ).toBe(true);
    } finally {
      await client.close();
      await srv.server.close();
    }
  });

  it("#6 & #8 live Blender 5.3 smoke render verifies compositor glare + EEVEE safe defaults + non-black PNG", async () => {
    const cmd = blenderModelingCommand();
    const hasBlender =
      (Boolean(cmd.resolvedPath) &&
        fs.statSync(cmd.resolvedPath, { throwIfNoEntry: false })?.isFile()) ||
      probeModelingTool("blender-3d", cmd).available;
    if (!hasBlender) return;

    const tmp = makeTempDir("af-p2-live-blender-");
    const scriptPath = path.join(tmp, "scene_smoke.py");
    fs.writeFileSync(
      scriptPath,
      `import bpy
from mathutils import Vector
from blender_helper import configure_eevee_safe_defaults, setup_compositor_glare

scene = bpy.context.scene
bpy.ops.mesh.primitive_cube_add(size=2.0, location=(0, 0, 0))
cube = bpy.context.active_object
mat = bpy.data.materials.new("AmberMat")
mat.use_nodes = True
bsdf = mat.node_tree.nodes.get("Principled BSDF")
bsdf.inputs["Base Color"].default_value = (0.95, 0.55, 0.18, 1.0)
bsdf.inputs["Emission Strength"].default_value = 0.35
if "Emission Color" in bsdf.inputs:
    bsdf.inputs["Emission Color"].default_value = (1.0, 0.72, 0.3, 1.0)
cube.data.materials.append(mat)

# Add 4 lights so EEVEE safe defaults exercise auxiliary shadow limiting
for name, loc, energy in [
    ("Key", (4, -4, 5), 500),
    ("Rim", (-4, 4, 4), 300),
    ("FillA", (-4, -3, 2), 120),
    ("FillB", (3, 3, 2), 80),
]:
    ld = bpy.data.lights.new(name, type="POINT")
    ld.energy = energy
    lo = bpy.data.objects.new(name, ld)
    lo.location = Vector(loc)
    scene.collection.objects.link(lo)

cam_d = bpy.data.cameras.new("Cam")
cam = bpy.data.objects.new("Cam", cam_d)
cam.location = Vector((4.2, -4.2, 3.0))
cam.rotation_euler = (Vector((0, 0, 0)) - cam.location).to_track_quat("-Z", "Y").to_euler()
scene.collection.objects.link(cam)
scene.camera = cam

configure_eevee_safe_defaults(scene, samples=4, shadow_pool_size="512", shadow_resolution_scale=0.75)
setup_compositor_glare(scene, glare_type="BLOOM", quality="HIGH", threshold=0.8)
`,
      "utf8",
    );

    const smoke = await smokeVerifyBlenderScene({
      repoRoot,
      scriptPath,
      smokeOutDir: path.join(tmp, "out"),
      frames: [1],
      width: 320,
      height: 180,
      samples: 4,
      engine: "EEVEE",
      runSmokeRender: true,
    });
    expect(smoke.ok, `${smoke.verify.blockingIssues.join("; ")}\n${smoke.renderLogs}`).toBe(true);
    expect(smoke.renderedFrames).toHaveLength(1);
    expect(smoke.verify.frameChecks[0]?.validPng).toBe(true);
    expect(smoke.verify.frameChecks[0]?.isNearBlack).toBe(false);
    expect(smoke.verify.logAlerts.filter((a) => a.severity === "error")).toEqual([]);
  }, 60_000);
});

describe("P3: agy-image structured error taxonomy, backoff & Option B safety boundary", () => {
  const provider = DiffusionProviderPluginSchema.parse({
    id: "agy-image",
    name: "Antigravity image",
    kind: "agy_cli",
    command: "mock-agy",
    defaultModel: "gemini-4-neon-xhigh",
    timeoutSec: 30,
  });

  it("#10 classifies QUOTA_EXHAUSTED, RATE_LIMITED (429), CONTENT_FILTERED, and enforces Option B fallback guidance", () => {
    const quota = classifyAgyImageFailure({
      stderr: "HTTP 429 RESOURCE_EXHAUSTED: daily limit reached; resets in 4h 12m",
    });
    expect(quota.code).toBe("QUOTA_EXHAUSTED");
    expect(quota.retryable).toBe(false);
    expect(quota.resetHint).toContain("4h 12m");
    expect(quota.fallbackHint).toContain("enabled: false");

    const rateLimited = classifyAgyImageFailure({
      stderr: "HTTP 429 Too Many Requests: rate limit exceeded, retry after 3s",
    });
    expect(rateLimited.code).toBe("RATE_LIMITED");
    expect(rateLimited.retryable).toBe(true);
    expect(rateLimited.retryAfterSec).toBe(3);

    const filtered = classifyAgyImageFailure({
      stdout: JSON.stringify({
        event: "result",
        result: { status: "ERROR", error: "blocked by safety policy violation" },
      }),
    });
    expect(filtered.code).toBe("CONTENT_FILTERED");
    expect(filtered.retryable).toBe(false);
  });

  it("#10 retries RATE_LIMITED with backoff and fails fast on QUOTA_EXHAUSTED without wasted retries", async () => {
    const tmp = makeTempDir("af-p3-agy-");
    vi.spyOn(os, "homedir").mockReturnValue(tmp);
    const convId = "conv-retry-12345";
    const brainDir = path.join(tmp, ".gemini", "antigravity-cli", "brain", convId);
    fs.mkdirSync(brainDir, { recursive: true });
    const generatedImg = path.join(brainDir, "gen.png");
    fs.writeFileSync(
      generatedImg,
      Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
    );

    const req = ReferenceProtocolRequestSchema.parse({
      projectId: "p3-test",
      shotId: "shot-1",
      prompt: "Warm ink landscape",
      outputPath: path.join(tmp, "out1.png"),
    });

    const sleepCalls: number[] = [];
    let calls = 0;
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => {
      calls++;
      const stdin = new PassThrough();
      stdin.once("finish", () => {
        if (calls === 1) {
          cb(
            Object.assign(new Error("exit 1"), { code: 1 }),
            "",
            "HTTP 429 Too Many Requests; retry after 1s",
          );
        } else {
          cb(
            null,
            `${JSON.stringify({ event: "result", result: { conversation_id: convId, status: "SUCCESS" } })}\n`,
            "",
          );
        }
      });
      return { stdin };
    });

    const res = await generateAgyImage(provider, req, {
      maxRetries: 2,
      baseBackoffMs: 10,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });
    expect(res.ok).toBe(true);
    expect(calls).toBe(2);
    expect(sleepCalls).toHaveLength(1);

    // QUOTA_EXHAUSTED must NOT retry
    calls = 0;
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => {
      calls++;
      const stdin = new PassThrough();
      stdin.once("finish", () => {
        cb(
          Object.assign(new Error("exit 1"), { code: 1 }),
          "",
          "quota exhausted, resets in 2h 30m",
        );
      });
      return { stdin };
    });
    const req2 = ReferenceProtocolRequestSchema.parse({
      projectId: "p3-test",
      shotId: "shot-2",
      prompt: "Second plate",
      outputPath: path.join(tmp, "out2.png"),
    });
    await expect(
      generateAgyImage(provider, req2, { maxRetries: 2, sleep: async () => {} }),
    ).rejects.toThrow(ImageProviderError);
    expect(calls).toBe(1);
  });
});
