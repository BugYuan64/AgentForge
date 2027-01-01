import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  type ModelingAssemblyContract,
  ModelingHtmlHudModeSchema,
} from "../../../../platform/contracts/prompt.js";

const finiteNumber = z.number().finite();
const vec3 = z.tuple([finiteNumber, finiteNumber, finiteNumber]);

export const ModelingParityCameraTrajectoryPointSchema = z.object({
  frame: finiteNumber,
  timeSec: finiteNumber,
  pos: vec3,
  target: vec3,
  vFovDeg: finiteNumber,
});
export type ModelingParityCameraTrajectoryPoint = z.infer<
  typeof ModelingParityCameraTrajectoryPointSchema
>;

export const ModelingParityCameraSchema = z.object({
  name: z.string(),
  active: z.boolean(),
  lensMm: finiteNumber,
  sensorWidthMm: finiteNumber,
  vFovDeg: finiteNumber,
  clipStart: finiteNumber,
  clipEnd: finiteNumber,
  positionBlender: vec3.optional(),
  positionThree: vec3,
  targetThree: vec3,
  trajectoryThree: z.array(ModelingParityCameraTrajectoryPointSchema).optional(),
});
export type ModelingParityCamera = z.infer<typeof ModelingParityCameraSchema>;

export const ModelingParityReflectorSchema = z.object({
  meshName: z.string(),
  elevationThreeY: finiteNumber,
  boundsThree: z
    .object({ minX: finiteNumber, maxX: finiteNumber, minZ: finiteNumber, maxZ: finiteNumber })
    .optional(),
  hasVertexColorMask: z.boolean().optional(),
  rippleSpeedMps: finiteNumber.optional(),
});
export type ModelingParityReflector = z.infer<typeof ModelingParityReflectorSchema>;

export const ModelingParityManifestSchema = z.object({
  schemaVersion: z
    .literal("agentforge.modeling.parity.v1")
    .default("agentforge.modeling.parity.v1"),
  exportedAt: z.string().optional(),
  blenderVersion: z.string().optional(),
  upAxis: z.enum(["Z", "Y"]).default("Z"),
  resolution: z.object({ width: finiteNumber, height: finiteNumber }),
  fps: finiteNumber,
  frameRange: z.object({ start: finiteNumber, end: finiteNumber }).optional(),
  viewSettings: z
    .object({
      viewTransform: z.string().optional(),
      look: z.string().optional(),
      exposure: finiteNumber.optional(),
    })
    .optional(),
  world: z
    .object({
      hdriPath: z.string().nullable().optional(),
      hdriSha256: z.string().optional(),
      strength: finiteNumber.optional(),
      rotationDegZ: finiteNumber.optional(),
      hdriRotationRad: finiteNumber.optional(),
      backgroundRotationY: finiteNumber.optional(),
      backgroundIntensity: finiteNumber.positive().optional(),
      skyDome: z
        .object({
          enabled: z.boolean().default(true),
          zenithColor: z.string(),
          horizonColor: z.string(),
          sunColor: z.string().optional(),
          sunDirection: vec3.optional(),
        })
        .optional(),
    })
    .optional(),
  cameras: z.array(ModelingParityCameraSchema),
  planarReflectors: z.array(ModelingParityReflectorSchema).optional(),
  keyLight: z
    .object({
      name: z.string().optional(),
      type: z.literal("directional").default("directional"),
      directionThree: vec3,
      positionThree: vec3.optional(),
      colorHex: z.string().default("#fff1e0"),
      intensity: finiteNumber.nonnegative().default(2.6),
      castShadow: z.boolean().default(true),
      shadowMapSize: z.number().int().positive().max(4096).default(2048),
      shadowExtent: finiteNumber.positive().default(18),
      shadowBias: finiteNumber.default(-0.0002),
      shadowNormalBias: finiteNumber.default(0.02),
    })
    .optional(),
  atmosphere: z
    .object({
      fogType: z.enum(["exp2", "none"]).default("exp2"),
      colorHex: z.string().default("#c8d6df"),
      density: finiteNumber.nonnegative().max(1).default(0.008),
    })
    .optional(),
  indirectLighting: z
    .object({
      mode: z.enum(["ao_map", "light_map"]).default("ao_map"),
      uvChannel: z.number().int().min(0).max(1).default(1),
      intensity: finiteNumber.min(0).max(4).default(1),
      path: z.string().optional(),
    })
    .optional(),
  hudMode: ModelingHtmlHudModeSchema.default("clean_gallery").optional(),
});
export type ModelingParityManifest = z.infer<typeof ModelingParityManifestSchema>;

export function loadModelingParityManifest(
  pathOrDir: string | undefined,
  options?: { strict?: boolean },
): ModelingParityManifest | undefined {
  return readModelingParityManifest(pathOrDir, options)?.manifest;
}

export function readModelingParityManifest(
  pathOrDir: string | undefined,
  options?: { strict?: boolean },
): { manifest: ModelingParityManifest; path: string; bytes: Buffer } | undefined {
  if (!pathOrDir?.trim()) return undefined;
  const resolved = path.resolve(pathOrDir);
  const candidates = resolved.toLowerCase().endsWith(".json")
    ? [resolved]
    : ["outputs", "prompts"].map((dir) => path.join(resolved, dir, "parity-manifest.json"));
  for (const candidate of candidates) {
    try {
      if (!fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) continue;
      const bytes = fs.readFileSync(candidate);
      const source = bytes.toString("utf8").replace(/^\uFEFF/, "");
      const manifest = ModelingParityManifestSchema.parse(JSON.parse(source));
      return { manifest, path: candidate, bytes };
    } catch (error) {
      if (options?.strict) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Invalid modeling parity manifest at ${candidate}: ${message}`);
      }
      // A project may still have a valid fallback in prompts/.
    }
  }
  return undefined;
}

export function formatAssemblyContractGuidance(contract: ModelingAssemblyContract): string {
  const lines = [
    "## Locked assembly contract",
    "",
    `- forwardAxis = ${contract.forwardAxis}`,
    `- upAxis = ${contract.upAxis}`,
    `- groundDatumZ = ${contract.groundDatumZ}`,
  ];
  const datums = Object.entries(contract.sharedDatums ?? {});
  if (datums.length) {
    lines.push(
      "",
      "### Shared datums",
      "",
      ...datums.map(([name, value]) => `- ${name} = ${JSON.stringify(value)}`),
    );
  }
  if (contract.closureChecklist?.length) {
    lines.push(
      "",
      "### Closure checklist",
      "",
      ...contract.closureChecklist.map((item) => `- [ ] ${item}`),
    );
  }
  if (contract.modules?.length) {
    lines.push(
      "",
      "### Module ownership and budgets",
      "",
      "| Module | Role | Triangle budget | Owned parts | Forbidden parts |",
      "| --- | --- | --- | --- | --- |",
    );
    for (const module of contract.modules) {
      const cells = [
        module.moduleId,
        module.role,
        module.polycountBudget?.toString() ?? "—",
        module.ownedParts?.join(", ") || "—",
        module.forbiddenParts?.join(", ") || "—",
      ].map((cell) => cell.replaceAll("|", "\\|").replace(/[\r\n]+/g, " "));
      lines.push(`| ${cells.join(" | ")} |`);
    }
  }
  return lines.join("\n");
}

export function generateParityStarterShowcaseTs(parity?: ModelingParityManifest): string {
  return `import CameraControls from "camera-controls";
import * as THREE from "three";
import { GLTFLoader, type GLTF } from "three/addons/loaders/GLTFLoader.js";
import { HDRLoader } from "three/addons/loaders/HDRLoader.js";
import { EXRLoader } from "three/addons/loaders/EXRLoader.js";

type Vec3 = [number, number, number];
type Keyframe = { timeSec: number; pos: Vec3; target: Vec3; vFovDeg: number };
type Preset = {
  name: string; active: boolean; vFovDeg: number; clipStart: number; clipEnd: number;
  positionThree: Vec3; targetThree: Vec3; trajectoryThree?: Keyframe[];
};
type HudMode = "clean_gallery" | "minimal_controls" | "debug_telemetry";
type Parity = {
  cameras: Preset[];
  world?: {
    strength?: number; rotationDegZ?: number; hdriRotationRad?: number;
    backgroundRotationY?: number; backgroundIntensity?: number;
    skyDome?: {
      enabled: boolean; zenithColor: string; horizonColor: string;
      sunColor?: string; sunDirection?: Vec3;
    };
  };
  keyLight?: {
    name?: string; directionThree: Vec3; colorHex: string; intensity: number;
    castShadow: boolean; shadowMapSize: number; shadowExtent: number;
    shadowBias: number; shadowNormalBias: number;
  };
  atmosphere?: { fogType: "exp2" | "none"; colorHex: string; density: number };
  indirectLighting?: { uvChannel: number; intensity: number };
  hudMode?: HudMode;
  viewSettings?: { exposure?: number };
};
declare global {
  interface Window {
    __AGENTFORGE_GLB_BASE64__?: string;
    __AGENTFORGE_HDRI_BASE64__?: string;
    __AGENTFORGE_LIGHTMAP_BASE64__?: string;
    __AGENTFORGE_HUD_MODE__?: HudMode;
    __AGENTFORGE_PARITY_MANIFEST__?: Parity;
    __AGENTFORGE_CYCLES_VIDEO_URL__?: string;
    __AGENTFORGE_CYCLES_STILLS__?: { label: string; src?: string; url?: string }[];
    __SHOWCASE__?: typeof showcase;
  }
}

const embeddedParity = ${JSON.stringify(parity) ?? "undefined"} as Parity | undefined;
const parity = window.__AGENTFORGE_PARITY_MANIFEST__ ?? embeddedParity;
const hudMode = window.__AGENTFORGE_HUD_MODE__ ?? parity?.hudMode ?? "clean_gallery";
const keyLight = parity?.keyLight;
const renderer = new THREE.WebGLRenderer({
  antialias: true, powerPreference: "high-performance", preserveDrawingBuffer: true,
});
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 2 ** (parity?.viewSettings?.exposure ?? 0);
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = keyLight?.castShadow === true;
renderer.shadowMap.type = THREE.PCFShadowMap;
(document.getElementById("app") ?? document.body).append(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x15181e);
scene.environmentIntensity = parity?.world?.strength ?? 1;
scene.backgroundIntensity = parity?.world?.backgroundIntensity ?? 1;
const rotY = parity?.world?.hdriRotationRad ?? THREE.MathUtils.degToRad(parity?.world?.rotationDegZ ?? 0);
const bgRotY = parity?.world?.backgroundRotationY ?? rotY;
const atmosphere = parity?.atmosphere;
if (atmosphere?.fogType === "exp2" && atmosphere.density > 0) {
  scene.fog = new THREE.FogExp2(atmosphere.colorHex, atmosphere.density);
}
const lightDirection = new THREE.Vector3().fromArray(keyLight?.directionThree ?? [4, 7, 5]);
if (lightDirection.lengthSq() === 0) lightDirection.set(4, 7, 5);
lightDirection.normalize();
let directional: THREE.DirectionalLight | undefined;
if (keyLight) {
  directional = new THREE.DirectionalLight(keyLight.colorHex, keyLight.intensity);
  directional.name = keyLight.name ?? "Key light";
  const ext = keyLight.shadowExtent;
  directional.position.copy(lightDirection).multiplyScalar(ext * 1.5);
  directional.castShadow = keyLight.castShadow;
  const { shadow } = directional;
  Object.assign(shadow.camera, { left: -ext, right: ext, top: ext, bottom: -ext, near: 0.2, far: ext * 5 });
  shadow.camera.updateProjectionMatrix();
  shadow.mapSize.setScalar(keyLight.shadowMapSize);
  shadow.bias = keyLight.shadowBias;
  shadow.normalBias = keyLight.shadowNormalBias;
  scene.add(directional, directional.target);
}
if (!window.__AGENTFORGE_HDRI_BASE64__) {
  if (!directional) {
    const key = new THREE.DirectionalLight(0xffffff, 2);
    key.position.set(4, 7, 5);
    scene.add(key);
  }
  scene.add(new THREE.HemisphereLight(0xffffff, 0x343943, 1.4));
}

const sky = parity?.world?.skyDome;
const useSkyDome = sky?.enabled === true || !window.__AGENTFORGE_HDRI_BASE64__;
if (useSkyDome) {
  const material = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
    uniforms: {
      zenith: { value: new THREE.Color(sky?.zenithColor ?? "#405878") },
      horizon: { value: new THREE.Color(sky?.horizonColor ?? atmosphere?.colorHex ?? "#a8b7c4") },
      sun: { value: new THREE.Color(sky?.sunColor ?? keyLight?.colorHex ?? "#fff1e0") },
      sunDirection: { value: sky?.sunDirection ? new THREE.Vector3(...sky.sunDirection).normalize() : lightDirection },
    },
    vertexShader: [
      "varying vec3 skyDirection;",
      "void main() {",
      "  skyDirection = position;",
      "  vec4 clip = projectionMatrix * vec4(mat3(viewMatrix) * position, 1.0);",
      "  gl_Position = clip.xyww;",
      "}",
    ].join("\\n"),
    fragmentShader: [
      "uniform vec3 zenith, horizon, sun, sunDirection;",
      "varying vec3 skyDirection;",
      "void main() {",
      "  vec3 direction = normalize(skyDirection);",
      "  float height = smoothstep(-0.06, 0.85, direction.y);",
      "  float glow = pow(max(0.0, dot(direction, sunDirection)), 24.0);",
      "  gl_FragColor = vec4(mix(horizon, zenith, height) + sun * glow * 0.22, 1.0);",
      "  #include <tonemapping_fragment>",
      "  #include <colorspace_fragment>",
      "}",
    ].join("\\n"),
  });
  const dome = new THREE.Mesh(new THREE.SphereGeometry(1, 48, 24), material);
  dome.frustumCulled = false;
  dome.renderOrder = -1;
  scene.add(dome);
}

const fallback: Preset = {
  name: "default", active: true, vFovDeg: 42, clipStart: 0.05, clipEnd: 500,
  positionThree: [6, 4, 7], targetThree: [0, 0, 0],
};
const presets = parity?.cameras.length ? parity.cameras : [fallback];
const trajectories = new Map(presets.map((preset) => [
  preset, preset.trajectoryThree?.slice().sort((a, b) => a.timeSec - b.timeSec) ?? [],
] as const));
let selected = presets.find((preset) => preset.active) ?? presets[0]!;
const camera = new THREE.PerspectiveCamera();
CameraControls.install({ THREE });
const controls = new CameraControls(camera, renderer.domElement);
controls.smoothTime = 0.25;
controls.draggingSmoothTime = 0.12;
controls.minDistance = 0.05;
controls.maxDistance = 100;
controls.maxPolarAngle = Math.PI * 0.495;
const position = new THREE.Vector3();
const target = new THREE.Vector3();
const nextPosition = new THREE.Vector3();
const nextTarget = new THREE.Vector3();
let mixer: THREE.AnimationMixer | undefined;
let timeSec = 0;
let pinned = false;
let exactPose = false;
let startedAt = performance.now();
let lastFrameAt = startedAt;
let meshCount = 0;
let triangleCount = 0;
function pinInteractiveCamera() {
  pinned = true;
  exactPose = false;
}
controls.addEventListener("controlstart", pinInteractiveCamera);
// Wheel input emits control without a matching controlstart.
controls.addEventListener("control", pinInteractiveCamera);

function aimAuthoredCamera() {
  // CameraControls nudges exact vertical poses away from the spherical poles.
  camera.position.copy(position);
  camera.lookAt(target);
}

function setCameraPose(fov: number, animate: boolean) {
  if (camera.fov !== fov || camera.near !== selected.clipStart || camera.far !== selected.clipEnd) {
    camera.fov = fov;
    camera.near = selected.clipStart;
    camera.far = selected.clipEnd;
    camera.updateProjectionMatrix();
  }
  void controls.setLookAt(position.x, position.y, position.z, target.x, target.y, target.z, animate);
  exactPose = !animate;
  if (animate) {
    controls.normalizeRotations();
  } else {
    controls.update(0);
    aimAuthoredCamera();
  }
}
function applyPresetPose(animate = false) {
  position.fromArray(selected.positionThree);
  target.fromArray(selected.targetThree);
  void controls.zoomTo(1, animate);
  setCameraPose(selected.vFovDeg, animate);
}
function applyTime(sec: number) {
  timeSec = sec;
  mixer?.setTime(sec);
  const keys = trajectories.get(selected);
  if (!keys?.length) return;
  let left = 0;
  let right = keys.length - 1;
  while (right - left > 1) {
    const mid = Math.floor((left + right) / 2);
    if (keys[mid]!.timeSec <= sec) left = mid;
    else right = mid;
  }
  const a = keys[left]!;
  const b = keys[right]!;
  const span = b.timeSec - a.timeSec;
  const blend = span > 0 ? THREE.MathUtils.clamp((sec - a.timeSec) / span, 0, 1) : 0;
  position.fromArray(a.pos).lerp(nextPosition.fromArray(b.pos), blend);
  target.fromArray(a.target).lerp(nextTarget.fromArray(b.target), blend);
  setCameraPose(THREE.MathUtils.lerp(a.vFovDeg, b.vFovDeg, blend), false);
}

const cyclesVideo = window.__AGENTFORGE_CYCLES_VIDEO_URL__;
const cyclesStills = window.__AGENTFORGE_CYCLES_STILLS__ ?? [];
const hasComparison = Boolean(cyclesVideo || cyclesStills.length);
const styles = document.createElement("style");
styles.textContent = [
  ".showcase-hud, .showcase-dialog { font: 500 13px/1.4 Inter, system-ui, sans-serif; color: #f7f8fa; }",
  ".showcase-hud [hidden] { display: none !important; }",
  ".showcase-crest, .showcase-actions, .showcase-presets, .showcase-info, .showcase-telemetry { position: fixed; z-index: 2; }",
  ".showcase-crest, .showcase-presets, .showcase-info, .showcase-telemetry { background: #151923dc; border: 1px solid #ffffff32; border-radius: 14px; padding: 6px 10px; }",
  ".showcase-crest { top: 12px; left: 12px; max-width: 35vw; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }",
  ".showcase-actions { display: flex; gap: 4px; top: 12px; right: 12px; }",
  ".showcase-presets { display: flex; gap: 4px; bottom: 12px; left: 50%; transform: translateX(-50%); max-width: calc(100vw - 48px); overflow-x: auto; padding: 3px; border-radius: 999px; }",
  ".showcase-hud button, .showcase-dialog button { font: inherit; white-space: nowrap; color: inherit; background: #202633eb; border: 1px solid #ffffff32; padding: 4px 8px; border-radius: 999px; cursor: pointer; }",
  ".showcase-hud button[aria-pressed=true] { background: #e4eaf4; color: #172030; }",
  ".showcase-info { right: 12px; top: 48px; max-width: calc(100vw - 46px); }",
  ".showcase-telemetry { left: 12px; bottom: 58px; }",
  ".showcase-dialog { box-sizing: border-box; width: min(90vw, 960px); max-height: 85vh; background: #151923; border: 1px solid #ffffff32; border-radius: 14px; }",
  ".showcase-dialog::backdrop { background: #080a11c9; }",
  ".showcase-dialog video, .showcase-dialog img { display: block; width: 100%; margin-top: 8px; }",
  ".showcase-dialog figure { margin: 12px 0; }",
].join("\\n");
document.head.append(styles);

function button(label: string, title: string, action: () => void): HTMLButtonElement {
  const element = document.createElement("button");
  element.type = "button";
  element.textContent = label;
  element.title = title;
  element.setAttribute("aria-label", title);
  element.addEventListener("click", action);
  return element;
}

let drawer = document.getElementById("cycles-drawer");
if (hasComparison && !drawer) {
  const dialog = document.createElement("dialog");
  dialog.id = "cycles-drawer";
  dialog.className = "showcase-dialog";
  dialog.setAttribute("aria-label", "Cycles comparison");
  dialog.append(button("Close", "Close Cycles comparison", () => toggleComparison(false)));
  document.body.append(dialog);
  drawer = dialog;
}
let video = document.querySelector<HTMLVideoElement>("#cycles-video");
if (drawer && cyclesVideo && !video) {
  video = document.createElement("video");
  video.id = "cycles-video";
  video.controls = true;
  drawer.append(video);
}
let stillsGrid = document.getElementById("cycles-stills-grid");
if (drawer && cyclesStills.length && !stillsGrid) {
  stillsGrid = document.createElement("div");
  stillsGrid.id = "cycles-stills-grid";
  drawer.append(stillsGrid);
}
if (video && cyclesVideo) {
  video.preload = "none";
  video.src = cyclesVideo;
}
if (stillsGrid) for (const still of cyclesStills) {
  const figure = document.createElement("figure");
  const image = document.createElement("img");
  const caption = document.createElement("figcaption");
  image.src = still.src ?? still.url ?? "";
  image.alt = caption.textContent = still.label;
  figure.append(image, caption);
  stillsGrid.append(figure);
}
function toggleComparison(open?: boolean) {
  if (!drawer || !hasComparison) return false;
  const dialog = drawer instanceof HTMLDialogElement ? drawer : undefined;
  const show = open ?? (dialog ? !dialog.open : drawer.hidden);
  if (dialog) {
    if (show && !dialog.open) dialog.showModal();
    else if (!show && dialog.open) dialog.close();
  } else drawer.hidden = !show;
  if (!show) video?.pause();
  return show;
}
drawer?.addEventListener("close", () => video?.pause());

const hud = document.createElement("div");
hud.className = "showcase-hud";
hud.dataset.hudMode = hudMode;
const crest = document.createElement("div");
crest.className = "showcase-crest";
crest.textContent = document.title || "Showcase";
const actions = document.createElement("div");
actions.className = "showcase-actions";
const info = document.createElement("div");
info.className = "showcase-info";
info.id = "showcase-info";
info.hidden = true;
const telemetry = document.createElement("div");
telemetry.className = "showcase-telemetry";
telemetry.hidden = hudMode !== "debug_telemetry";
const presetBar = document.createElement("nav");
presetBar.className = "showcase-presets";
presetBar.setAttribute("aria-label", "Camera presets");
const presetButtons = presets.map((preset) =>
  button(preset.name, preset.name, () => showcase.setPreset(preset.name, { animate: true })),
);
presetBar.append(...presetButtons);
const infoButton = button("?", "Showcase information", () => {
  info.hidden = !info.hidden;
  infoButton.setAttribute("aria-expanded", String(!info.hidden));
  updateTelemetry();
});
infoButton.setAttribute("aria-controls", info.id);
infoButton.setAttribute("aria-expanded", "false");
function toggleHud() {
  hud.hidden = !hud.hidden;
  info.hidden = true;
  infoButton.setAttribute("aria-expanded", "false");
}
function toggleFullscreen() {
  void (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen())
    .catch(() => {});
}
actions.append(infoButton, button("H", "Hide controls (H)", toggleHud), button("F", "Fullscreen (F)", toggleFullscreen));
const existingComparisonButton = document.getElementById("cycles-toggle");
if (existingComparisonButton) existingComparisonButton.hidden = !hasComparison;
if (hasComparison) {
  if (existingComparisonButton) {
    existingComparisonButton.addEventListener("click", () => toggleComparison());
    actions.append(existingComparisonButton);
  } else {
    const comparison = button("◫", "Cycles comparison", () => toggleComparison());
    comparison.id = "cycles-toggle";
    actions.append(comparison);
  }
}
crest.hidden = hudMode === "minimal_controls";
hud.append(crest, actions, info, telemetry, presetBar);
document.body.append(hud);
window.addEventListener("keydown", (event) => {
  if (event.altKey || event.ctrlKey || event.metaKey || event.repeat) return;
  if (event.target instanceof HTMLElement && event.target.closest("input, textarea, select, [contenteditable]")) return;
  if (event.key.toLowerCase() === "h") toggleHud();
  if (event.key.toLowerCase() === "f") toggleFullscreen();
});

function updatePresetButtons() {
  presetButtons.forEach((element, i) => element.setAttribute("aria-pressed", String(presets[i] === selected)));
}
function updateTelemetry() {
  if (info.hidden && telemetry.hidden) return;
  const stats = showcase.getStats();
  const gl = renderer.getContext();
  const text = [
    stats.webgl2 ? "WebGL2" : "WebGL2 unavailable",
    String(gl.getParameter(gl.RENDERER)),
    stats.meshCount + " meshes",
    stats.triangleCount + " triangles",
    "HDRI " + (stats.hasHdri ? "on" : "off"),
    "Shadows " + (stats.hasShadows ? "on" : "off"),
    "Fog " + (stats.hasFog ? "on" : "off"),
  ].join(" · ");
  info.textContent = telemetry.textContent = text;
}

const showcase = {
  ready: false,
  setPreset(id: string, options?: { animate?: boolean }) {
    const preset = presets.find((candidate) => candidate.name === id);
    if (!preset) return false;
    selected = preset;
    pinned = true;
    timeSec = 0;
    mixer?.setTime(0);
    const animate = options?.animate === true;
    applyPresetPose(animate);
    if (!animate && showcase.ready) renderer.render(scene, camera);
    updatePresetButtons();
    return true;
  },
  getPresets: () => presets.map(({ name }) => ({ id: name, name, active: name === selected.name })),
  setTime(sec: number) {
    if (!Number.isFinite(sec)) return;
    pinned = true;
    if (trajectories.get(selected)?.length) void controls.zoomTo(1, false);
    applyTime(Math.max(0, sec));
    if (showcase.ready) renderer.render(scene, camera);
  },
  toggleComparison,
  getStats: () => ({
    ...renderer.info.render, presetId: selected.name, timeSec, vFovDeg: camera.fov,
    ready: showcase.ready,
    webgl2: renderer.getContext() instanceof WebGL2RenderingContext && !renderer.getContext().isContextLost(),
    hudMode, meshCount, triangleCount,
    hasHdri: Boolean(scene.environment),
    hasShadows: renderer.shadowMap.enabled && directional?.castShadow === true,
    hasFog: scene.fog instanceof THREE.FogExp2,
    activePresetId: selected.name,
    defaultHudClean: hudMode === "clean_gallery",
    cameraController: "camera-controls",
  }),
};
window.__SHOWCASE__ = showcase;
updatePresetButtons();

function decodeBase64(value: string): ArrayBuffer {
  const decoded = atob(value);
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i++) bytes[i] = decoded.charCodeAt(i);
  return bytes.buffer;
}
async function loadEmbeddedTexture(embedded: string, hdr: boolean): Promise<THREE.Texture> {
  const bytes = decodeBase64(embedded);
  const magic = new Uint8Array(bytes, 0, Math.min(bytes.byteLength, 4));
  const isExr = magic[0] === 0x76 && magic[1] === 0x2f && magic[2] === 0x31 && magic[3] === 0x01;
  const isRadiance = magic[0] === 0x23 && magic[1] === 0x3f;
  const blobUrl = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  try {
    const loader = isExr ? new EXRLoader() : hdr || isRadiance ? new HDRLoader() : new THREE.TextureLoader();
    return await loader.loadAsync(blobUrl);
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}
async function loadModel() {
  const loader = new GLTFLoader();
  const embedded = window.__AGENTFORGE_GLB_BASE64__;
  if (embedded) return new Promise<GLTF>((resolve, reject) => {
    loader.parse(decodeBase64(embedded), "", resolve, reject);
  });
  const relativeGlb = new URLSearchParams(location.search).get("glb");
  return relativeGlb ? loader.loadAsync(relativeGlb) : undefined;
}
async function loadEnvironment() {
  const embedded = window.__AGENTFORGE_HDRI_BASE64__;
  if (!embedded || scene.environment) return;
  const hdri = await loadEmbeddedTexture(embedded, true);
  const pmrem = new THREE.PMREMGenerator(renderer);
  try {
    hdri.mapping = THREE.EquirectangularReflectionMapping;
    const environment = pmrem.fromEquirectangular(hdri);
    scene.environment = environment.texture;
    scene.environmentRotation.y = rotY;
    scene.backgroundRotation.y = bgRotY;
    if (!useSkyDome) scene.background = hdri;
  } finally {
    pmrem.dispose();
  }
}

async function prepareMeshes(model: THREE.Object3D) {
  const anisotropy = Math.min(renderer.capabilities.getMaxAnisotropy(), 6);
  const msaa = renderer.getContext().getContextAttributes()?.antialias === true;
  const indirect = parity?.indirectLighting;
  const embeddedLightmap = window.__AGENTFORGE_LIGHTMAP_BASE64__;
  const lightmap = embeddedLightmap ? await loadEmbeddedTexture(embeddedLightmap, false) : undefined;
  const uvChannel = indirect?.uvChannel ?? 1;
  if (lightmap) {
    lightmap.channel = uvChannel;
    lightmap.flipY = false;
    lightmap.anisotropy = anisotropy;
    lightmap.needsUpdate = true;
  }
  const lightmappedMaterials = new Map<THREE.Material, THREE.Material>();
  const distant = /(hill|mountain|horizon|distant|sky|mist|fog)/i;
  model.traverse((object) => {
    if (!(object instanceof THREE.Mesh)) return;
    meshCount++;
    const vertexCount = object.geometry.index?.count ?? object.geometry.getAttribute("position")?.count ?? 0;
    const instances = object instanceof THREE.InstancedMesh ? object.count : 1;
    triangleCount += Math.floor(vertexCount / 3) * instances;
    const materials: THREE.Material[] = Array.isArray(object.material) ? object.material : [object.material];
    const isDistant = distant.test(object.name) || materials.every((mat) => distant.test(mat.name));
    const canCast = materials.every((mat) => {
      const glass = (mat.transparent && mat.alphaTest <= 0) ||
        (mat instanceof THREE.MeshPhysicalMaterial && mat.transmission > 0);
      const bright = mat instanceof THREE.MeshStandardMaterial &&
        Math.max(mat.emissive.r, mat.emissive.g, mat.emissive.b) * mat.emissiveIntensity > 1;
      return !glass && !bright && !distant.test(mat.name);
    });
    object.castShadow = !isDistant && canCast;
    object.receiveShadow = !isDistant;
    const hasLightmapUv = object.geometry.hasAttribute(uvChannel === 0 ? "uv" : "uv1");
    const polished = materials.map((mat) => {
      if (mat.alphaTest > 0 && msaa) mat.alphaToCoverage = true;
      if (mat instanceof THREE.MeshStandardMaterial || mat instanceof THREE.MeshBasicMaterial) {
        const maps = [mat.map, mat.aoMap];
        if (mat instanceof THREE.MeshStandardMaterial) maps.push(mat.normalMap, mat.roughnessMap);
        for (const map of maps) {
          if (map) {
            map.anisotropy = anisotropy;
            map.needsUpdate = true;
          }
        }
        if (indirect && mat.aoMap) mat.aoMapIntensity = indirect.intensity;
        if (lightmap && hasLightmapUv) {
          const existing = lightmappedMaterials.get(mat);
          if (existing) return existing;
          const copy = mat.clone();
          copy.lightMap = lightmap;
          copy.lightMapIntensity = indirect?.intensity ?? 1;
          lightmappedMaterials.set(mat, copy);
          return copy;
        }
      }
      return mat;
    });
    object.material = Array.isArray(object.material) ? polished : polished[0]!;
  });
}

function resize() {
  const width = Math.max(1, window.innerWidth);
  const height = Math.max(1, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setSize(width, height);
  camera.aspect = width / height;
  camera.updateProjectionMatrix();
}
function renderFrame(now: number) {
  const dt = Math.min(0.05, Math.max(0, (now - lastFrameAt) / 1000));
  lastFrameAt = now;
  if (!pinned) {
    const elapsed = Math.max(0, (now - startedAt) / 1000);
    const end = trajectories.get(selected)?.at(-1)?.timeSec ?? 0;
    applyTime(end > 0 ? elapsed % end : elapsed);
  }
  controls.update(dt);
  if (exactPose) aimAuthoredCamera();
  renderer.render(scene, camera);
}
let initialized = false;
let disposed = false;
async function startRendering() {
  if (!initialized || disposed || renderer.getContext().isContextLost()) return;
  await loadEnvironment();
  if (disposed || renderer.getContext().isContextLost()) return;
  lastFrameAt = performance.now();
  startedAt = lastFrameAt - timeSec * 1000;
  renderFrame(lastFrameAt);
  renderer.setAnimationLoop(renderFrame);
  showcase.ready = true;
  updateTelemetry();
}
window.addEventListener("resize", resize);
renderer.domElement.addEventListener("webglcontextlost", (event) => {
  event.preventDefault();
  renderer.setAnimationLoop(null);
  showcase.ready = false;
});
renderer.domElement.addEventListener("webglcontextrestored", () => {
  void startRendering();
});
window.addEventListener("pagehide", (event) => {
  // A page restored from the back-forward cache keeps the same controller.
  if (event.persisted) return;
  disposed = true;
  renderer.setAnimationLoop(null);
  controls.dispose();
});
resize();
applyPresetPose();
void loadModel().then(async (model) => {
  if (model) {
    await prepareMeshes(model.scene);
    scene.add(model.scene);
    const clip = model.animations[0];
    if (clip) {
      mixer = new THREE.AnimationMixer(model.scene);
      mixer.clipAction(clip).play();
    }
    const bounds = new THREE.Box3().setFromObject(model.scene);
    const sphere = bounds.getBoundingSphere(new THREE.Sphere());
    if (directional && keyLight && !sphere.isEmpty()) {
      directional.target.position.copy(sphere.center);
      directional.position.copy(sphere.center).addScaledVector(lightDirection, keyLight.shadowExtent * 1.5);
    }
    if (sphere.radius > 0) {
      const extent = new THREE.Vector3().setScalar(sphere.radius);
      const boundary = new THREE.Box3(sphere.center.clone().sub(extent), sphere.center.clone().add(extent));
      boundary.min.y = bounds.min.y;
      controls.minDistance = sphere.radius * 0.02;
      controls.maxDistance = sphere.radius * 4;
      // setBoundary clamps the pending target. Keep the current authored pose exact.
      position.copy(camera.position);
      controls.getTarget(target, false);
      controls.setBoundary(boundary);
      if (selected === fallback) {
        const { x, y, z } = sphere.center;
        const d = sphere.radius * 3;
        fallback.targetThree = [x, y, z];
        fallback.positionThree = [x + d * 0.65, y + d * 0.4, z + d * 0.65];
        fallback.clipStart = Math.min(fallback.clipStart, d * 0.02);
        fallback.clipEnd = Math.max(fallback.clipEnd, d * 4);
        applyPresetPose();
      } else {
        setCameraPose(camera.fov, false);
      }
    }
  }
  initialized = true;
  await startRendering();
}).catch((error: unknown) => console.error("Showcase asset initialization failed", error));
`;
}
