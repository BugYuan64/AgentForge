import { extend, useThree } from "@react-three/fiber";
import { ThreeCanvas } from "@remotion/three";
import { type FC, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AbsoluteFill,
  Easing,
  interpolate,
  useCurrentFrame,
  useDelayRender,
  useVideoConfig,
} from "remotion";
import * as THREE from "three";
import { RoomEnvironment } from "three/examples/jsm/environments/RoomEnvironment.js";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import { MeshoptDecoder } from "three/examples/jsm/libs/meshopt_decoder.module.js";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { EXRLoader } from "three/examples/jsm/loaders/EXRLoader.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { HDRLoader } from "three/examples/jsm/loaders/HDRLoader.js";
import type { Model3DShowcaseProps } from "../../../shared/contracts/index.js";
import {
  AmbientBackdrop,
  BlueprintOverlay,
  KineticText,
  MotionStage,
  useSpringMotion,
} from "../primitives/index.js";
import type { ThemeTokens } from "../themes.js";

const RoundedBox = extend(RoundedBoxGeometry);
const radius = 2.2;
const assetTimeoutMs = 30000;

type ModelResource = THREE.Material | THREE.BufferGeometry | THREE.Texture | THREE.Skeleton;

// Fiber leaves disposal of a primitive and its children to the owner.
function collectModelResources(root: THREE.Group): Set<ModelResource> {
  const resources = new Set<ModelResource>();
  root.traverse((node) => {
    if (node instanceof THREE.SkinnedMesh) resources.add(node.skeleton);
    if (!(node instanceof THREE.Mesh || node instanceof THREE.Line || node instanceof THREE.Points))
      return;
    resources.add(node.geometry);
    const materials: THREE.Material[] = Array.isArray(node.material)
      ? node.material
      : [node.material];
    for (const material of materials) {
      resources.add(material);
      for (const value of Object.values(material)) {
        if (value instanceof THREE.Texture) resources.add(value);
      }
    }
  });
  return resources;
}

async function loadModel(
  src: string,
  manager: THREE.LoadingManager,
  { dracoDecoderPath, wireColor, enableShadows }: ModelOptions,
) {
  const loader = new GLTFLoader(manager).setMeshoptDecoder(MeshoptDecoder);
  const draco = dracoDecoderPath
    ? new DRACOLoader(manager).setDecoderPath(dracoDecoderPath)
    : undefined;
  const signal = manager.abortController.signal;
  const disposeDraco = () => draco?.dispose();
  if (draco) {
    loader.setDRACOLoader(draco);
    signal.addEventListener("abort", disposeDraco, { once: true });
  }
  const { scene, animations } = await loader.loadAsync(src).finally(() => {
    signal.removeEventListener("abort", disposeDraco);
    if (!signal.aborted) disposeDraco();
  });

  try {
    const bounds = new THREE.Box3()
      .setFromObject(scene, true)
      .getBoundingSphere(new THREE.Sphere());
    if (!Number.isFinite(bounds.radius) || bounds.radius <= 0) throw new Error("Empty model");
    // Keep normalization outside the authored hierarchy so animation tracks preserve their transforms.
    const root = new THREE.Group();
    const centered = new THREE.Group();
    centered.position.copy(bounds.center).negate();
    centered.add(scene);
    root.add(centered);
    root.scale.setScalar(radius / bounds.radius);

    const meshes: THREE.Mesh[] = [];
    scene.traverse((node) => {
      if (node instanceof THREE.Mesh) meshes.push(node);
    });
    const wire =
      wireColor && meshes.length > 0
        ? new THREE.MeshBasicMaterial({
            color: wireColor,
            wireframe: true,
            transparent: true,
            opacity: 0.34,
            depthWrite: false,
            polygonOffset: true,
            polygonOffsetFactor: -1,
          })
        : undefined;
    for (const mesh of meshes) {
      mesh.castShadow = enableShadows;
      mesh.receiveShadow = enableShadows;
      if (wire) mesh.add(new THREE.Mesh(mesh.geometry, wire));
    }
    return { root, animations, resources: collectModelResources(root) };
  } catch (error) {
    for (const resource of collectModelResources(scene)) resource.dispose();
    throw error;
  }
}

interface ModelOptions {
  dracoDecoderPath?: string;
  wireColor?: string;
  enableShadows: boolean;
  screenMeshName?: string;
}

interface Assets {
  model?: Awaited<ReturnType<typeof loadModel>>;
  screen?: THREE.Texture;
  hdri?: THREE.DataTexture;
  modelError?: string;
}

function applyScreen(model: NonNullable<Assets["model"]>, screen: THREE.Texture, meshName: string) {
  const name = meshName.toLowerCase();
  model.root.traverse((node) => {
    if (!(node instanceof THREE.Mesh) || !node.name.toLowerCase().includes(name)) return;

    // glTF UVs already use the top-left texture origin.
    screen.flipY = false;
    const cloneWithScreen = (material: THREE.Material) => {
      const clone = material.clone();
      Object.assign(clone, { map: screen });
      model.resources.add(clone);
      return clone;
    };
    node.material = Array.isArray(node.material)
      ? node.material.map(cloneWithScreen)
      : cloneWithScreen(node.material);
  });
}

function loadHdri(src: string, manager: THREE.LoadingManager) {
  // The workspace can embed EXR files as octet-stream data URIs. Their magic bytes start with di8x in base64.
  const isExr = /\.exr(?:[?#]|$)/i.test(src) || /^data:[^,]*;base64,di8x/i.test(src);
  return (isExr ? new EXRLoader(manager) : new HDRLoader(manager)).loadAsync(src);
}

function modelErrorMessage(error: unknown, hasDracoDecoder = false) {
  const message = error instanceof Error ? error.message : "Unable to load model";
  // FileLoader includes the entire source URL, which may be an embedded GLB or a signed URL.
  const sanitized = message.replace(/"[^"]*"/g, '"model source"');
  if (!hasDracoDecoder && /draco|khr_draco_mesh_compression/i.test(sanitized)) {
    return `${sanitized} (Draco GLB requires dracoDecoderPath or uncompressed export)`.slice(
      0,
      220,
    );
  }
  return sanitized.slice(0, 180);
}

// Mount the manual ThreeCanvas frame loop after the inputs have loaded or fallen back.
function useAssets(
  modelSrc: string | undefined,
  screenSrc: string | undefined,
  hdriSrc: string | undefined,
  { dracoDecoderPath, wireColor, enableShadows, screenMeshName }: ModelOptions,
) {
  const { delayRender, continueRender } = useDelayRender();
  const [assets, setAssets] = useState<Assets | null>(null);
  const hold = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (!modelSrc && !screenSrc && !hdriSrc) return;
    setAssets(null);
    // Remotion reserves two seconds of its own timeout. Leave room to mount the fallback canvas.
    hold.current = delayRender("Loading showcase assets", {
      timeoutInMilliseconds: assetTimeoutMs + 4000,
    });
    const manager = new THREE.LoadingManager();
    const result: Assets = {};
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (result.model && result.screen && screenMeshName) {
        applyScreen(result.model, result.screen, screenMeshName);
      }
      setAssets(result);
    };
    const timeout = setTimeout(() => {
      if (modelSrc && !result.model && !result.modelError) {
        result.modelError = "Model loading timed out";
      }
      finish();
      manager.abort();
    }, assetTimeoutMs);

    const modelLoad = modelSrc
      ? loadModel(modelSrc, manager, { dracoDecoderPath, wireColor, enableShadows }).then(
          (model) => {
            if (settled) {
              for (const resource of model.resources) resource.dispose();
            } else {
              result.model = model;
            }
          },
          (error: unknown) => {
            if (!settled) result.modelError = modelErrorMessage(error, Boolean(dracoDecoderPath));
          },
        )
      : undefined;
    const screenLoad = screenSrc
      ? new THREE.TextureLoader(manager).loadAsync(screenSrc).then(
          (texture) => {
            if (settled) {
              texture.dispose();
            } else {
              texture.colorSpace = THREE.SRGBColorSpace;
              result.screen = texture;
            }
          },
          () => undefined,
        )
      : undefined;
    const hdriLoad = hdriSrc
      ? loadHdri(hdriSrc, manager).then(
          (texture) => {
            if (settled) texture.dispose();
            else result.hdri = texture;
          },
          () => undefined,
        )
      : undefined;
    void Promise.all([modelLoad, screenLoad, hdriLoad]).then(finish);

    return () => {
      settled = true;
      clearTimeout(timeout);
      manager.abort();
      if (hold.current !== null) continueRender(hold.current);
      hold.current = null;
      if (result.model) {
        for (const resource of result.model.resources) resource.dispose();
      }
      result.screen?.dispose();
      result.hdri?.dispose();
    };
  }, [
    modelSrc,
    screenSrc,
    hdriSrc,
    dracoDecoderPath,
    wireColor,
    enableShadows,
    screenMeshName,
    delayRender,
    continueRender,
  ]);
  useLayoutEffect(() => {
    if (assets && hold.current !== null) {
      continueRender(hold.current);
      hold.current = null;
    }
  }, [assets, continueRender]);
  return modelSrc || screenSrc || hdriSrc ? assets : {};
}

const lights = {
  studio: { ambient: 1.25, key: "#fff6ea", fill: "#adcaff", rim: "#e6faff", power: 2.1, env: 0.9 },
  dramatic: {
    ambient: 0.28,
    key: "#ffb368",
    fill: "#594276",
    rim: "#c6e5ff",
    power: 4.8,
    env: 0.55,
  },
  cyber: { ambient: 0.72, key: "#95ecff", fill: "#00eaff", rim: "#ff41da", power: 4.2, env: 0.72 },
};

function StudioEnvironment({
  preset,
  resolvedHdriSrc,
  hdriIntensity,
  hdri,
}: {
  preset: Model3DShowcaseProps["lightingPreset"];
  resolvedHdriSrc?: string;
  hdriIntensity?: number;
  hdri?: THREE.DataTexture;
}) {
  const gl = useThree((state) => state.gl);
  const scene = useThree((state) => state.scene);
  useLayoutEffect(() => {
    let pmrem: THREE.PMREMGenerator | undefined;
    let target: THREE.WebGLRenderTarget | undefined;
    const prevEnv = scene.environment;
    const prevIntensity = scene.environmentIntensity;
    let intensity = lights[preset].env;
    try {
      pmrem = new THREE.PMREMGenerator(gl);
      if (resolvedHdriSrc && hdri) {
        try {
          target = pmrem.fromEquirectangular(hdri);
          intensity *= hdriIntensity ?? 1;
        } catch {
          // Fall back to the room if the renderer cannot convert this HDRI.
        }
      }
      if (!target) {
        const room = new RoomEnvironment();
        try {
          target = pmrem.fromScene(room, 0.04);
        } finally {
          room.dispose();
        }
      }
      scene.environment = target.texture;
      scene.environmentIntensity = intensity;
    } catch {
      // Keep directional lighting if PMREM is unsupported by the renderer.
    } finally {
      pmrem?.dispose();
    }
    return () => {
      scene.environment = prevEnv;
      scene.environmentIntensity = prevIntensity;
      target?.dispose();
    };
  }, [gl, scene, preset, resolvedHdriSrc, hdri, hdriIntensity]);
  return null;
}

function AnimatedModel({
  model,
  animationClip,
  animationSpeed,
}: {
  model: NonNullable<Assets["model"]>;
  animationClip: Model3DShowcaseProps["animationClip"];
  animationSpeed: number;
}) {
  const frame = useCurrentFrame();
  const { fps } = useVideoConfig();
  const { root, animations } = model;
  const playing = animationSpeed > 0;
  const clip = useMemo(() => {
    if (!playing) return undefined;
    if (typeof animationClip === "number") return animations[animationClip];
    if (typeof animationClip === "string") {
      const name = animationClip.toLowerCase();
      return (
        animations.find((candidate) => candidate.name.toLowerCase().includes(name)) ?? animations[0]
      );
    }
    return animations[0];
  }, [animations, animationClip, playing]);
  const mixer = useMemo(() => (clip ? new THREE.AnimationMixer(root) : undefined), [root, clip]);
  useLayoutEffect(() => {
    if (!mixer) return;
    return () => {
      mixer.stopAllAction();
      mixer.uncacheRoot(root);
    };
  }, [mixer, root]);
  useLayoutEffect(() => {
    if (!mixer || !clip) return;
    // Reset repeat state so seeking backwards matches rendering the frame in isolation.
    mixer.clipAction(clip).reset().play();
    mixer.setTime(clip.duration > 0 ? (Math.max(0, frame) / fps) * animationSpeed : 0);
  }, [mixer, clip, frame, fps, animationSpeed]);
  return <primitive object={root} />;
}

function Orbit({ angle, props }: { angle: number; props: Model3DShowcaseProps }) {
  const camera = useThree((state) => state.camera);
  const { cameraDistance, cameraElevation, lightingPreset } = props;
  useLayoutEffect(() => {
    camera.position.set(
      Math.sin(angle) * cameraDistance,
      cameraElevation,
      Math.cos(angle) * cameraDistance,
    );
    camera.lookAt(0, 0, 0);
    camera.updateMatrixWorld();
  }, [camera, angle, cameraDistance, cameraElevation]);
  const light = lights[lightingPreset];
  return (
    <group rotation-y={angle}>
      <hemisphereLight args={["#f0f6ff", "#62728d", light.ambient]} />
      <directionalLight
        position={[-3, 5, 3]}
        intensity={3.5}
        color={light.key}
        castShadow={props.enableShadows}
        shadow-mapSize={[1024, 1024]}
        shadow-normalBias={0.025}
      />
      <directionalLight position={[5, 1, 2]} intensity={light.ambient * 1.5} color={light.fill} />
      <directionalLight position={[2, 3, -4]} intensity={light.power} color={light.rim} />
    </group>
  );
}

const plates = [
  { y: -0.52, width: 2.38, height: 0.18, color: "#93a4be" },
  { y: -0.32, width: 2.26, height: 0.24, color: "#182238" },
  { y: -0.19, width: 2.32, height: 0.04, color: "#728097" },
  { y: 0.04, width: 2.46, height: 0.38, color: "#536680" },
  { y: 0.26, width: 2.34, height: 0.08, color: "#0c1627" },
  { y: 0.4, width: 2.42, height: 0.2, color: "#c2cede" },
];

function Hardware({
  accent,
  screen,
  wire,
  shadows,
}: {
  accent: string;
  screen?: THREE.Texture;
  wire: boolean;
  shadows: boolean;
}) {
  // Keep the screen's diagonal inside the illuminated bezel without stretching the image.
  const image = screen?.image as HTMLImageElement | undefined;
  const screenScale = image ? 1.68 / Math.hypot(image.width, image.height) : 1;
  return (
    <group rotation={[0.24, -0.32, -0.48]}>
      {plates.map(({ y, width, height, color }) => (
        <mesh key={y} position-y={y} castShadow={shadows} receiveShadow={shadows}>
          <RoundedBox args={[width, height, width, 3, 0.075]} />
          <meshStandardMaterial color={color} metalness={0.58} roughness={0.32} />
          {wire && (
            <mesh scale={1.002}>
              <boxGeometry args={[width, height, width]} />
              <meshBasicMaterial wireframe color={accent} transparent opacity={0.5} />
            </mesh>
          )}
        </mesh>
      ))}
      {[0, 1, 2, 3].map((side) => (
        <group key={side} rotation-y={(side * Math.PI) / 2}>
          <mesh position={[0.99, 0.507, 0.99]}>
            <cylinderGeometry args={[0.066, 0.066, 0.018, 6]} />
            <meshStandardMaterial color="#283145" metalness={0.6} />
          </mesh>
          {Array.from({ length: 13 }, (_, i) => (
            <mesh key={i} position={[(i - 6) * 0.117, 0.045, 1.23]}>
              <boxGeometry args={[0.042, 0.19, 0.008]} />
              <meshStandardMaterial color="#080f1c" />
            </mesh>
          ))}
          <mesh position={[0, 0.256, 1.18]}>
            <boxGeometry args={[1.98, 0.026, 0.035]} />
            <meshBasicMaterial color={accent} toneMapped={false} />
          </mesh>
        </group>
      ))}
      <mesh position-y={0.53}>
        <cylinderGeometry args={[1, 1.04, 0.075, 96]} />
        <meshStandardMaterial color="#192234" metalness={0.42} roughness={0.23} />
      </mesh>
      <group position-y={0.58} rotation-x={-Math.PI / 2}>
        {[0.022, 0.064, 0.11].map((tube, i) => (
          <mesh key={tube}>
            <torusGeometry args={[0.935, tube, 12, 128]} />
            <meshBasicMaterial
              color={accent}
              transparent
              opacity={[1, 0.18, 0.06][i]}
              depthWrite={false}
              toneMapped={false}
            />
          </mesh>
        ))}
        {screen && image ? (
          <mesh>
            <planeGeometry args={[image.width * screenScale, image.height * screenScale]} />
            <meshBasicMaterial map={screen} toneMapped={false} />
          </mesh>
        ) : (
          <group>
            <mesh>
              <ringGeometry args={[0.69, 0.705, 96]} />
              <meshBasicMaterial color="#61738b" />
            </mesh>
            {[0, 1, 2].map((index) => (
              <mesh key={index} position-x={(index - 1) * 0.22} rotation-z={-0.35}>
                <planeGeometry args={[0.12, 0.56]} />
                <meshBasicMaterial color={index === 2 ? accent : "#dae7f9"} />
              </mesh>
            ))}
          </group>
        )}
      </group>
      {[1.95, 2.15].map((r, i) => (
        <mesh key={r} rotation-x={Math.PI / 2 + (i ? 0.17 : -0.13)}>
          <torusGeometry args={[r, 0.008, 8, 160]} />
          <meshBasicMaterial color={accent} transparent opacity={i ? 0.36 : 0.8} />
        </mesh>
      ))}
    </group>
  );
}

function textUnits(text: string) {
  return [...text].reduce((sum, char) => sum + (/[^\x00-\xff]/u.test(char) ? 1 : 0.56), 0);
}

export const Model3DShowcaseShot: FC<{
  props: Model3DShowcaseProps;
  theme: ThemeTokens;
  resolvedModelSrc?: string;
  resolvedBlueprintSrc?: string;
  resolvedScreenSrc?: string;
  resolvedHdriSrc?: string;
  dracoDecoderPath?: string;
}> = ({
  props,
  theme,
  resolvedModelSrc,
  resolvedBlueprintSrc,
  resolvedScreenSrc,
  resolvedHdriSrc,
  dracoDecoderPath,
}) => {
  const frame = useCurrentFrame();
  const { width, height, durationInFrames, fps } = useVideoConfig();
  const accent = props.accentColor ?? theme.accent;
  const assets = useAssets(resolvedModelSrc, resolvedScreenSrc, resolvedHdriSrc, {
    dracoDecoderPath,
    wireColor: props.wireframeOverlay ? accent : undefined,
    enableShadows: props.enableShadows,
    screenMeshName: props.screenMeshName,
  });
  const scale = Math.min(width, height) / 1080;
  const split = width > height * 1.25;
  const compact = !split && height < width * 1.4;
  const inset = (compact ? 42 : 68) * scale;
  const stageWidth = Math.round(split ? width * 0.54 : width - inset);
  const stageHeight = Math.round(height * (split ? 0.91 : compact ? 0.51 : 0.56));
  const copyWidth = split ? width - stageWidth - inset : width - 2 * inset;
  const titleSize = Math.min(
    (compact ? 65 : 92) * scale,
    (copyWidth * (compact ? 1.75 : 2.45)) / textUnits(props.title),
  );
  const subtitleSize = Math.min(
    (compact ? 23 : 30) * scale,
    (copyWidth * (compact ? 2.2 : 3.4)) / Math.max(1, textUnits(props.subtitle)),
  );
  // Long specs wrap to their own rows instead of shrinking the whole set of pills.
  const labelSize = Math.min(
    (compact ? 17 : 20) * scale,
    copyWidth / (4 + Math.max(0, ...props.calloutSpecs.map(textUnits))),
  );
  const enter = useSpringMotion({
    damping: 22,
    durationInFrames: Math.min(Math.round(fps * 0.65), Math.floor(durationInFrames / 2)),
  });
  const angle = THREE.MathUtils.degToRad(
    interpolate(
      frame,
      [0, Math.max(1, durationInFrames - 1)],
      [props.cameraStartDeg, props.cameraStartDeg + props.cameraOrbitDeg],
      {
        easing: Easing.inOut(Easing.cubic),
        extrapolateLeft: "clamp",
        extrapolateRight: "clamp",
      },
    ),
  );
  // Fit the bounding sphere on the shorter canvas axis even at the closest allowed orbit.
  const distance = Math.hypot(props.cameraDistance, props.cameraElevation);
  const fit = Math.min(1, (distance * 0.55) / radius);
  const halfAngle = Math.asin((radius * fit) / distance);
  const fov = THREE.MathUtils.radToDeg(
    2 * Math.atan(Math.tan(halfAngle) * 1.09 * Math.max(1, stageHeight / stageWidth)),
  );
  return (
    <MotionStage theme={theme} padding={0}>
      <AmbientBackdrop theme={theme} accentColor={accent} />
      <AbsoluteFill
        style={{
          display: "grid",
          alignItems: "center",
          justifyItems: "center",
          boxSizing: "border-box",
          paddingLeft: split ? inset : 0,
          gridTemplateColumns: split ? `1fr ${stageWidth}px` : "1fr",
          gridTemplateRows: split ? "1fr" : `1fr ${stageHeight}px`,
        }}
      >
        <section
          style={{
            width: copyWidth,
            display: "grid",
            gap: (compact ? 15 : 28) * scale,
            alignSelf: "center",
            textAlign: split ? "left" : "center",
          }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: split ? "start" : "center",
              gap: "1em",
              color: accent,
              fontFamily: theme.fontMono,
              fontSize: (compact ? 17 : 20) * scale,
              fontWeight: 700,
              letterSpacing: "0.09em",
            }}
          >
            <span style={{ width: "2em", height: 3 * scale, background: accent, flexShrink: 0 }} />
            <span>{props.kicker}</span>
            {props.badge && (
              <span
                style={{
                  padding: "0.34em 0.65em",
                  border: `1px solid ${accent}`,
                  borderRadius: "0.3em",
                }}
              >
                {props.badge}
              </span>
            )}
          </div>
          <div style={{ letterSpacing: "-0.045em" }}>
            <KineticText
              lines={[props.title]}
              fontSize={titleSize}
              fontFamily={theme.fontDisplay}
              staggerFrames={Math.min(
                fps * 0.07,
                (durationInFrames * 0.18) /
                  Math.max(
                    1,
                    props.title.match(/\p{Script=Han}|[^\s\p{Script=Han}]+/gu)?.length ?? 1,
                  ),
              )}
              align={split ? "left" : "center"}
            />
          </div>
          {props.subtitle && (
            <div
              style={{
                fontSize: subtitleSize,
                lineHeight: 1.38,
                color: theme.textMuted,
                opacity: enter,
                transform: `translateY(${(1 - enter) * 16 * scale}px)`,
              }}
            >
              {props.subtitle}
            </div>
          )}
          {props.calloutSpecs.length > 0 && (
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                justifyContent: split ? "start" : "center",
                gap: 10 * scale,
                opacity: enter,
              }}
            >
              {props.calloutSpecs.map((spec, index) => (
                <span
                  key={index}
                  style={{
                    fontSize: labelSize,
                    fontWeight: 600,
                    border: `1px solid ${theme.border}`,
                    borderRadius: 999,
                    background: theme.surface,
                    padding: "0.5em 0.9em",
                  }}
                >
                  <span style={{ color: accent, marginRight: "0.55em" }}>+</span>
                  {spec}
                </span>
              ))}
            </div>
          )}
        </section>
        <div
          style={{
            position: "relative",
            width: stageWidth,
            height: stageHeight,
            background: `radial-gradient(ellipse closest-side, ${theme.accentSoft}, transparent)`,
          }}
        >
          <BlueprintOverlay src={resolvedBlueprintSrc} tintColor={accent} opacity={0.22} />
          {assets && (
            <ThreeCanvas
              width={stageWidth}
              height={stageHeight}
              camera={{ fov, near: 0.05, far: 50 }}
              gl={{ antialias: true, alpha: true }}
              shadows={props.enableShadows}
            >
              <StudioEnvironment
                preset={props.lightingPreset}
                resolvedHdriSrc={resolvedHdriSrc}
                hdriIntensity={props.hdriIntensity}
                hdri={assets.hdri}
              />
              <Orbit angle={angle} props={props} />
              {props.enableShadows && (
                <mesh rotation-x={-Math.PI / 2} position-y={-2.25} receiveShadow>
                  <planeGeometry args={[14, 14]} />
                  <shadowMaterial transparent opacity={0.24} />
                </mesh>
              )}
              {props.showStageGrid && (
                <gridHelper args={[10, 20, accent, theme.border]} position={[0, -2.26, 0]} />
              )}
              <group scale={fit}>
                {assets.model ? (
                  <AnimatedModel
                    model={assets.model}
                    animationClip={props.animationClip}
                    animationSpeed={props.animationSpeed}
                  />
                ) : (
                  <Hardware
                    accent={accent}
                    screen={assets.screen}
                    wire={props.wireframeOverlay}
                    shadows={props.enableShadows}
                  />
                )}
              </group>
            </ThreeCanvas>
          )}
          {assets?.modelError && (
            <div
              style={{
                position: "absolute",
                right: 12 * scale,
                bottom: 12 * scale,
                left: 12 * scale,
                width: "fit-content",
                maxWidth: `calc(100% - ${24 * scale}px)`,
                boxSizing: "border-box",
                padding: "0.5em 0.75em",
                background: theme.bg,
                border: `1px solid ${theme.border}`,
                borderLeft: `2px solid ${theme.warning}`,
                borderRadius: 4 * scale,
                color: theme.text,
                fontFamily: theme.fontMono,
                fontSize: 16 * scale,
                lineHeight: 1.35,
                pointerEvents: "none",
              }}
            >
              3D load error: {assets.modelError}
            </div>
          )}
        </div>
      </AbsoluteFill>
    </MotionStage>
  );
};
