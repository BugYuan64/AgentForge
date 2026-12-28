import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildVoiceAlignedSubtitleCues,
  CliTtsProvider,
  generateDeterministicWav,
  listAvailableTtsVoices,
  syncAudioTimeline,
} from "../../domains/video/src/shared/audio.js";
import {
  buildDefaultPluginRegistry,
  loadOrCreatePluginRegistry,
  probePluginRegistry,
} from "../../domains/video/src/shared/pluginRegistry.js";
import { VideoWorkspace } from "../../domains/video/src/shared/workspace.js";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const scriptPath = "domains/video/tools/kokoro_tts.py";
const atelierModelDir = path.join(repoRoot, ".local", "atelier", "kokoro-multi-lang-v1_1");
const hasLocalModel = fs.existsSync(path.join(atelierModelDir, "model.onnx"));
const tempDirs: string[] = [];
const aliases = {
  "zh-female-warm": 47,
  "zh-female-clear": 45,
  "zh-female-gentle": 46,
  "zh-male-steady": 50,
  "zh-male-deep": 52,
  "en-female-heart": 0,
  "en-male-adam": 11,
};
const markup = "[truth:真理]，[lie:谎言]";
const captions = [
  { text: "真理，", startMs: 100, endMs: 500, timestampMs: 300, confidence: 1 },
  { text: "谎言", startMs: 700, endMs: 1000, timestampMs: 850, confidence: 1 },
];
const emphasisGradients: Record<string, [string, string]> = {
  truth: ["#F0E980", "#B78317"],
  lie: ["#FFA692", "#AF241B"],
};
const expectedCues = [
  {
    startFrame: 3,
    endFrame: 15,
    spans: [
      {
        text: "真理",
        tone: "truth",
        color: "#F0E980",
        gradient: emphasisGradients.truth,
        bold: true,
      },
      { text: "，" },
    ],
  },
  {
    startFrame: 21,
    endFrame: 30,
    spans: [
      { text: "谎言", tone: "lie", color: "#FFA692", gradient: emphasisGradients.lie, bold: true },
    ],
  },
];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "vc-kokoro-test-"));
  tempDirs.push(dir);
  return dir;
}

function runPython(args: string[], env = process.env) {
  return spawnSync("python", args, {
    cwd: repoRoot,
    env,
    encoding: "utf8",
    windowsHide: true,
    timeout: 15_000,
  });
}

function makeMockProvider(): CliTtsProvider {
  const dir = makeTempDir();
  const mockPath = path.join(dir, "mock-tts.cjs");
  const wav = generateDeterministicWav({ durationSec: 1.2 });
  fs.writeFileSync(path.join(dir, "fixture.wav"), wav);
  fs.writeFileSync(
    mockPath,
    `const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const [text, output, speed, captionsOutput] = process.argv.slice(2);
assert.equal(path.dirname(output), path.dirname(captionsOutput));
fs.copyFileSync(path.join(__dirname, "fixture.wav"), output);
if (text === "missing") process.exit(0);
if (text === "malformed") return fs.writeFileSync(captionsOutput, "{");
if (text === "invalid") return fs.writeFileSync(captionsOutput, '{"captions":[null]}');
assert.equal(text, "真理，谎言");
assert.match(speed, /^(1\\.0|1\\.25)$/);
const captions = ${JSON.stringify(captions)};
if (speed === "1.0") captions[0].startMs = 200;
fs.writeFileSync(captionsOutput, JSON.stringify({ captions }));
`,
  );
  return new CliTtsProvider({
    command: process.execPath,
    args: [mockPath, "{{text}}", "{{output}}", "{{speed}}", "{{captionsOutput}}"],
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("Phase 3 offline Kokoro TTS", () => {
  it("compiles the Python CLI", () => {
    const result = runPython(["-m", "py_compile", scriptPath], {
      ...process.env,
      PYTHONPYCACHEPREFIX: makeTempDir(),
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
  });

  it("lists voice aliases even without the model or sherpa-onnx", () => {
    const unavailable = path.join(makeTempDir(), "unavailable");
    const result = runPython([
      scriptPath,
      "--list-voices",
      "--model-dir",
      unavailable,
      "--sherpa-lib",
      unavailable,
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(aliases);
  });

  it("expands explicit and default speed and reads native caption timings from the CLI", async () => {
    const provider = makeMockProvider();
    const audio = await provider.synthesize("真理，谎言", { speed: 1.25 });
    expect(audio.durationSec).toBeCloseTo(1.2);
    expect(audio.captions).toEqual(captions);
    const defaultSpeed = await provider.synthesize("真理，谎言");
    expect(defaultSpeed.captions?.[0]?.startMs).toBe(200);
  });

  it.each(["missing", "malformed", "invalid"])(
    "returns audio when CLI captions are %s",
    async (text) => {
      const audio = await makeMockProvider().synthesize(text);
      expect(audio.durationSec).toBeCloseTo(1.2);
      expect(audio.captions).toBeUndefined();
    },
  );

  it("lists Kokoro voices alongside existing catalogs and keeps the slot optional", () => {
    const registry = buildDefaultPluginRegistry(makeTempDir());
    const voices = listAvailableTtsVoices(registry);
    expect(voices.edgeTts.map((voice) => voice.id)).toContain("zh-CN-XiaoxiaoNeural");
    expect(voices.openaiCompatible).toContain("alloy");
    expect(voices.kokoroLocal.map((voice) => voice.id)).toEqual(Object.keys(aliases));
    expect(listAvailableTtsVoices().kokoroLocal).toEqual(voices.kokoroLocal);
    expect(voices.configuredTools).toContainEqual(
      expect.objectContaining({
        id: "kokoro-local",
        enabled: false,
        defaultVoice: "zh-female-warm",
      }),
    );
    const slot = registry.audioTools.find((tool) => tool.id === "kokoro-local");
    expect(slot).toMatchObject({
      id: "kokoro-local",
      required: false,
      command: "python",
      voices: Object.keys(aliases),
      probeArgs: [scriptPath, "--probe"],
    });
  });

  it("allows an existing registry to enable Kokoro with an ID-only local override", () => {
    const configRoot = makeTempDir();
    const configPath = path.join(configRoot, "resources/registry/agentforge.resources.json");
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.copyFileSync(
      path.join(repoRoot, "resources/registry/agentforge.resources.json"),
      configPath,
    );
    const readKokoro = () =>
      loadOrCreatePluginRegistry(configRoot, undefined, {
        skipProbes: true,
      }).config.audioTools.find((tool) => tool.id === "kokoro-local");
    const slot = readKokoro();
    expect(slot?.enabled).toBe(false);

    fs.writeFileSync(
      path.join(path.dirname(configPath), "agentforge.resources.local.json"),
      JSON.stringify({ resources: [{ id: "kokoro-local", enabled: true }] }),
    );
    expect(readKokoro()).toEqual({ ...slot, enabled: true });
  });

  it("preserves both colors of emphasis gradients when aligning phrases", () => {
    expect(
      buildVoiceAlignedSubtitleCues(markup, captions, 30, 45, { emphasisGradients }),
    ).toMatchObject(expectedCues);
  });

  it("writes native phrase timing and emphasis gradients through syncAudioTimeline", async () => {
    const workspace = new VideoWorkspace(makeTempDir());
    const project = workspace.createProject({
      id: "kokoro",
      name: "Kokoro",
      templateId: "tpl-motion-poster",
    });
    const firstShot = project.storyboard.shots[0]!;
    workspace.updateStoryboard(
      project.id,
      {
        ...project.storyboard,
        fps: 30,
        subtitleStyle: { mode: "cinema_clean", emphasisGradients },
        shots: [
          { ...firstShot, narrationText: markup, subtitle: undefined, subtitleCues: undefined },
        ],
      },
      project.revision,
    );
    const synced = await syncAudioTimeline(workspace, project.id, {
      ttsProvider: makeMockProvider(),
      speed: 1.25,
      generateSubtitleCues: true,
    });
    expect(synced.project.storyboard.shots[0]?.subtitleCues).toMatchObject(expectedCues);
  });

  it.skipIf(!hasLocalModel)("probes the locally installed model without synthesizing", () => {
    const result = runPython([scriptPath, "--probe"]);
    expect(result.status, result.stderr || result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: true, voices: Object.keys(aliases) });

    const defaults = buildDefaultPluginRegistry(makeTempDir());
    const slot = defaults.audioTools.find((tool) => tool.id === "kokoro-local")!;
    const probes = probePluginRegistry(repoRoot, {
      ...defaults,
      brains: [],
      imageProviders: [],
      modelingTools: [],
      browserCapture: [],
      audioTools: [{ ...slot, enabled: true }],
      mediaTools: [],
      gameTools: [],
      skills: [],
      engines: [],
      assetPacks: [],
    });
    expect(probes.find((probe) => probe.id === slot.id)).toMatchObject({ status: "ready" });
  });
});
