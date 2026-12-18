/** A projected orbital path with moving labels and an angular reference. */
import type { FC } from "react";
import { AbsoluteFill, useVideoConfig } from "remotion";
import {
  AtmosphericParticles,
  type CustomShotProps,
  OrbitDiagram,
  VolumetricLightBloom,
} from "videocreator/primitives";

export const CustomShot: FC<CustomShotProps> = ({ shot, theme }) => {
  const { width, height } = useVideoConfig();
  const unit = Math.min(width, height) / 1080;
  const wide = width / height >= 1.25;
  const { title, subtitle, centerLabel, orbitLabel, axialTiltDeg, orbitCyclesPerShot } = shot.props;
  return (
    <AbsoluteFill
      style={{
        background: `linear-gradient(145deg, ${theme.bgAlt}, ${theme.bg})`,
        color: theme.text,
        fontFamily: theme.fontSans,
      }}
    >
      <VolumetricLightBloom
        xPct={67}
        yPct={30}
        radiusPct={62}
        color={theme.accent}
        intensity={0.19}
        rays={3}
      />
      <AtmosphericParticles count={46} seed={17} color={theme.textMuted} opacity={0.35} />
      <div
        style={{
          position: "absolute",
          inset: "7% 7% 21%",
          display: "grid",
          gridTemplateColumns: wide ? "minmax(0, 0.8fr) minmax(0, 1.5fr)" : "minmax(0, 1fr)",
          gridTemplateRows: wide ? "minmax(0, 1fr)" : "auto minmax(0, 1fr)",
          alignItems: "center",
          gap: 20 * unit,
        }}
      >
        <header style={{ alignSelf: wide ? "center" : "end", overflowWrap: "anywhere" }}>
          <h1
            style={{
              fontFamily: theme.fontDisplay,
              fontSize: (wide ? 79 : 66) * unit,
              fontWeight: 740,
              lineHeight: 1.04,
              margin: 0,
            }}
          >
            {typeof title === "string" ? title : "An orbit in motion"}
          </h1>
          <p
            style={{
              fontSize: 26 * unit,
              color: theme.textMuted,
              lineHeight: 1.35,
              margin: `${22 * unit}px 0 0`,
              maxWidth: "28ch",
            }}
          >
            {typeof subtitle === "string" ? subtitle : "Projected view of the Earth–Moon system"}
          </p>
        </header>
        <div style={{ height: "100%", minHeight: 0 }}>
          <OrbitDiagram
            theme={theme}
            durationInFrames={shot.durationInFrames}
            bodies={[{ label: typeof orbitLabel === "string" ? orbitLabel : "Moon", angleDeg: 35 }]}
            centerLabel={typeof centerLabel === "string" ? centerLabel : "Earth"}
            axialTiltDeg={typeof axialTiltDeg === "number" ? axialTiltDeg : 23.4}
            orbitCyclesPerShot={typeof orbitCyclesPerShot === "number" ? orbitCyclesPerShot : 0.8}
            showAngle
            showTicks
          />
        </div>
      </div>
    </AbsoluteFill>
  );
};
