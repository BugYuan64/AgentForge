/** A machined handset turns from its camera plate to an optional UI capture in a lit Three.js scene. */
import { extend, useLoader } from "@react-three/fiber";
import { ThreeCanvas } from "@remotion/three";
import { type FC, useEffect, useMemo } from "react";
import { AbsoluteFill, Easing, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import { CanvasTexture, SRGBColorSpace, TextureLoader } from "three";
import { RoundedBoxGeometry } from "three/examples/jsm/geometries/RoundedBoxGeometry.js";
import type { ThemeTokens } from "videocreator/primitives";

const defaults = {
  title: "Arc One",
  subtitle: "Made of titanium",
  accent: "#d8b797",
  screenAssetId: "",
};
type Input = {
  shot: { durationInFrames: number; props: Partial<typeof defaults> };
  theme: ThemeTokens;
  assetDataUris?: Record<string, string>;
};
const RoundedBox = extend(RoundedBoxGeometry);

// Procedural wallpaper remains available for the first render with no imported assets.
const Wallpaper: FC<{ accent: string }> = ({ accent }) => {
  const texture = useMemo(() => {
    const canvas = document.createElement("canvas");
    canvas.width = 512;
    canvas.height = 1080;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#100e13";
    ctx.fillRect(0, 0, 512, 1080);
    for (let i = 0; i < 14; i++) {
      const x = 110 + 198 * Math.sin(i * 0.46);
      const y = i * 81;
      const grad = ctx.createRadialGradient(x, y, 25, x, y, 363);
      grad.addColorStop(0, "#131113");
      grad.addColorStop(0.65, "#2d2022");
      grad.addColorStop(0.92, accent);
      grad.addColorStop(1, "#fff3d7");
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(x, y, 363, 0, Math.PI * 2);
      ctx.fill();
    }
    const map = new CanvasTexture(canvas);
    map.colorSpace = SRGBColorSpace;
    return map;
  }, [accent]);
  useEffect(() => () => texture.dispose(), [texture]);
  return <meshBasicMaterial map={texture} toneMapped={false} />;
};

const Screen: FC<{ src: string }> = ({ src }) => {
  const texture = useLoader(TextureLoader, src);
  texture.colorSpace = SRGBColorSpace;
  return <meshBasicMaterial map={texture} toneMapped={false} />;
};

export const CustomShot: FC<Input> = ({ shot, theme, assetDataUris }) => {
  const frame = useCurrentFrame();
  const { width, height } = useVideoConfig();
  const { title, subtitle, accent, screenAssetId } = { ...defaults, ...shot.props };
  const screen = assetDataUris?.[screenAssetId];
  const p = frame / Math.max(1, shot.durationInFrames - 1);
  const wide = width > height;
  const rotation = interpolate(p, [0, 0.7, 1], [-3.56, 0.28, 0.07], {
    easing: Easing.bezier(0.7, 0, 0.19, 1),
  });
  const unit = Math.min(width, height) / 1080;
  const px = wide ? 1.84 : 0;
  const py = wide ? 0 : height > width ? 0.48 : 0.61;
  const scale = wide ? 1 : 0.789;
  return (
    <AbsoluteFill
      style={{
        background: "radial-gradient(ellipse at 66% 46%,#514843,#181719 58%,#0c0c0e)",
        color: "#fff7ef",
      }}
    >
      <div
        style={{
          position: "absolute",
          left: wide ? "9%" : "6%",
          width: wide ? "39%" : "88%",
          top: wide ? "40%" : "74%",
          textAlign: wide ? "left" : "center",
        }}
      >
        <div
          style={{
            fontFamily: theme.fontDisplay,
            fontWeight: 600,
            fontSize: Math.min(158, (wide ? 910 : 1000) / Math.max(1, title.length)) * unit,
            letterSpacing: "-.06em",
            lineHeight: 1.07,
          }}
        >
          {title}
        </div>
        <div
          style={{
            fontFamily: theme.fontSans,
            fontSize: 39 * unit,
            color: accent,
            marginTop: 20 * unit,
          }}
        >
          {subtitle}
        </div>
      </div>
      <ThreeCanvas
        width={width}
        height={height}
        camera={{ position: [0, 0, 8], fov: 39 }}
        gl={{ antialias: true, alpha: true }}
      >
        <ambientLight intensity={1.5} />
        <directionalLight position={[5, 5, 6]} intensity={3.5} />
        <directionalLight position={[-4, 2, -4]} color="#fff8ed" intensity={7} />
        <pointLight position={[px - 2, -2, 3]} color="#cceeff" intensity={28} />
        <group
          position={[px, py + 0.083 * Math.sin(p * 5.6), -0.4 * Math.cos(p * 6.28)]}
          rotation={[0.12 * Math.sin(p * 6.28), rotation, -0.32 + 0.23 * p]}
          scale={scale}
        >
          <mesh>
            <RoundedBox args={[2.12, 4.33, 0.31, 7, 0.153]} />
            <meshStandardMaterial color={accent} roughness={0.25} metalness={0.52} />
          </mesh>
          <mesh position={[0, 0, 0.14]}>
            <RoundedBox args={[2.04, 4.24, 0.094, 6, 0.045]} />
            <meshStandardMaterial color="#100f11" roughness={0.19} />
          </mesh>
          <mesh position={[0, 0, 0.19]}>
            <planeGeometry args={[1.93, 4.1]} />
            {screen ? <Screen src={screen} /> : <Wallpaper accent={accent} />}
          </mesh>
          <mesh position={[0, 1.903, 0.197]}>
            <RoundedBox args={[0.5, 0.119, 0.075, 6, 0.037]} />
            <meshBasicMaterial color="#08090d" />
          </mesh>
          <mesh position={[0.34, 1.42, -0.16]}>
            <RoundedBox args={[1.18, 1.22, 0.16, 7, 0.08]} />
            <meshStandardMaterial color={accent} roughness={0.36} metalness={0.36} />
          </mesh>
          {[
            [0.58, 1.66],
            [0.58, 1.17],
            [0.105, 1.42],
          ].map(([x, y], i) => (
            <group key={i} position={[x!, y!, -0.275]} rotation={[Math.PI / 2, 0, 0]}>
              <mesh>
                <cylinderGeometry args={[0.217, 0.217, 0.103, 48]} />
                <meshStandardMaterial color="#2f2825" metalness={0.31} />
              </mesh>
              <mesh position={[0, -0.058, 0]}>
                <cylinderGeometry args={[0.167, 0.167, 0.02, 48]} />
                <meshStandardMaterial color="#0a1424" roughness={0.09} />
              </mesh>
              <mesh position={[0, -0.083, 0]}>
                <sphereGeometry args={[0.082, 24, 16]} />
                <meshStandardMaterial color="#25324d" roughness={0.12} metalness={0.3} />
              </mesh>
            </group>
          ))}
          <mesh position={[-1.06, 0.74, 0]}>
            <RoundedBox args={[0.056, 0.61, 0.12, 4, 0.027]} />
            <meshStandardMaterial color={accent} metalness={0.51} />
          </mesh>
        </group>
      </ThreeCanvas>
    </AbsoluteFill>
  );
};
