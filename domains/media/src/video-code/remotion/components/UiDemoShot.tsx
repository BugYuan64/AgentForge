import { type FC, useState } from "react";
import { AbsoluteFill, Easing, Img, interpolate, useCurrentFrame, useVideoConfig } from "remotion";
import type { UiDemoProps } from "../../../shared/contracts/index.js";
import type { ThemeTokens } from "../themes.js";

const easeOut = {
  extrapolateLeft: "clamp",
  extrapolateRight: "clamp",
  easing: Easing.out(Easing.cubic),
} as const;

const Dashboard: FC<{ theme: ThemeTokens; scale: number; compact: boolean }> = ({
  theme,
  scale,
  compact,
}) => (
  <AbsoluteFill
    style={{
      display: "grid",
      gridTemplateColumns: compact ? "1fr" : "24% 1fr",
      background: theme.bgAlt,
      fontSize: 21 * scale,
    }}
  >
    {!compact && (
      <aside
        style={{
          padding: `${28 * scale}px ${20 * scale}px`,
          background: theme.surface,
          borderRight: `1px solid ${theme.border}`,
          minWidth: 0,
        }}
      >
        <div style={{ color: theme.text, fontWeight: 800, overflowWrap: "anywhere" }}>Studio</div>
        <div style={{ display: "grid", gap: 10 * scale, marginTop: 24 * scale }}>
          {["Overview", "Storyboard", "Renders"].map((label, index) => (
            <div
              key={label}
              style={{
                padding: 8 * scale,
                borderRadius: 6 * scale,
                color: index === 0 ? theme.accent : theme.textMuted,
                background: index === 0 ? theme.accentSoft : "transparent",
                overflowWrap: "anywhere",
              }}
            >
              {label}
            </div>
          ))}
        </div>
      </aside>
    )}
    <main
      style={{
        display: "flex",
        flexDirection: "column",
        minWidth: 0,
        minHeight: 0,
        padding: 24 * scale,
        gap: 15 * scale,
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: 8 * scale,
          fontWeight: 750,
        }}
      >
        <span>Render queue</span>
        <span style={{ color: theme.success, fontSize: 16 * scale }}>● Ready</span>
      </div>
      <div
        style={{
          flex: 1,
          minHeight: 0,
          display: "grid",
          gridTemplateRows: "repeat(3, 1fr)",
          gap: 8 * scale,
        }}
      >
        {[
          ["Opening title", "Complete", "100%"],
          ["Product demo", "Rendering", "68%"],
          ["Metrics", "Queued", "0%"],
        ].map(([label, status, value], index) => (
          <div
            key={label}
            style={{
              display: "grid",
              alignContent: "center",
              minHeight: 0,
              gap: 7 * scale,
              padding: `0 ${13 * scale}px`,
              border: `1px solid ${theme.border}`,
              background: theme.surface,
              borderRadius: 8 * scale,
              overflow: "hidden",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "baseline",
                gap: 8 * scale,
                fontSize: 17 * scale,
              }}
            >
              <strong>{label}</strong>
              <span
                style={{
                  color: index === 0 ? theme.success : theme.textMuted,
                  fontSize: 14 * scale,
                }}
              >
                {status}
              </span>
            </div>
            <div style={{ background: theme.surfaceMuted, height: 4 * scale, borderRadius: 9 }}>
              <div
                style={{
                  width: value,
                  height: "100%",
                  background: index === 0 ? theme.success : theme.accent,
                  borderRadius: 9,
                }}
              />
            </div>
          </div>
        ))}
      </div>
    </main>
  </AbsoluteFill>
);

const Callout: FC<{
  callout: NonNullable<UiDemoProps["callout"]>;
  theme: ThemeTokens;
  scale: number;
}> = ({ callout, theme, scale }) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const timing = Math.max(1, Math.min(fps, durationInFrames - 1));
  const progress = interpolate(frame, [0.2 * timing, 0.69 * timing], [0, 1], easeOut);
  const x = Math.min(callout.x, 1 - callout.width);
  const y = Math.min(callout.y, 1 - callout.height);
  const anchor = Math.max(3, Math.min(x * 100, 57));
  const below = y < 0.24 && y + callout.height <= 0.72;
  const badgeY = below ? (y + callout.height) * 100 : y * 100;
  const inside = y < 0.24 && !below;
  const gap = 9 * scale;
  return (
    <AbsoluteFill style={{ pointerEvents: "none", opacity: progress }}>
      <div
        style={{
          position: "absolute",
          left: `${x * 100}%`,
          top: `${y * 100}%`,
          width: `${callout.width * 100}%`,
          height: `${callout.height * 100}%`,
          boxSizing: "border-box",
          borderRadius: 10 * scale,
          border: `${Math.max(2, 3 * scale)}px solid ${theme.accent}`,
          boxShadow: `0 0 0 ${2 * scale}px ${theme.bg}, 0 0 ${18 * scale}px ${theme.accent}`,
          scale: 1 + (1 - progress) * 0.13,
        }}
      />
      <div
        style={{
          position: "absolute",
          left: `${anchor}%`,
          top: `${badgeY}%`,
          maxWidth: "40%",
          boxSizing: "border-box",
          borderRadius: 7 * scale,
          padding: `${6 * scale}px ${10 * scale}px`,
          background: theme.accent,
          color: theme.accentText,
          fontSize: 16 * scale,
          lineHeight: 1.15,
          fontWeight: 800,
          overflowWrap: "anywhere",
          translate:
            below || inside
              ? `0 ${gap + (1 - progress) * gap}px`
              : `0 calc(-100% - ${gap + (1 - progress) * gap}px)`,
        }}
      >
        {callout.label}
      </div>
    </AbsoluteFill>
  );
};

const Capture: FC<{
  src?: string;
  callout?: UiDemoProps["callout"];
  theme: ThemeTokens;
  scale: number;
  compact: boolean;
}> = ({ src, callout, theme, scale, compact }) => {
  const [image, setImage] = useState<{ aspect: number; failed: boolean }>({
    aspect: 0,
    failed: false,
  });
  const showImage = src && !image.failed;
  return (
    <div
      style={{
        flex: 1,
        minHeight: 0,
        overflow: "hidden",
        position: "relative",
        display: "grid",
        placeItems: "center",
        containerType: "size",
        background: theme.bg,
      }}
    >
      {showImage ? (
        <div
          style={{
            position: "relative",
            width: image.aspect ? `min(100cqw, ${100 * image.aspect}cqh)` : "100%",
            height: image.aspect ? `min(100cqh, ${100 / image.aspect}cqw)` : "100%",
          }}
        >
          <Img
            src={src}
            alt="Product interface"
            maxRetries={0}
            onLoad={({ currentTarget }) =>
              setImage({
                aspect: currentTarget.naturalWidth / currentTarget.naturalHeight,
                failed: false,
              })
            }
            onError={() => setImage({ aspect: 0, failed: true })}
            style={{ display: "block", width: "100%", height: "100%", objectFit: "contain" }}
          />
          {callout && image.aspect > 0 && <Callout callout={callout} theme={theme} scale={scale} />}
        </div>
      ) : (
        <>
          <Dashboard theme={theme} scale={scale} compact={compact} />
          {callout && <Callout callout={callout} theme={theme} scale={scale} />}
        </>
      )}
    </div>
  );
};

const Device: FC<{
  props: UiDemoProps;
  theme: ThemeTokens;
  scale: number;
  src?: string;
  compact: boolean;
}> = ({ props, theme, scale, src, compact }) => {
  const frame = useCurrentFrame();
  const { fps, durationInFrames } = useVideoConfig();
  const timing = Math.max(1, Math.min(fps * 0.46, (durationInFrames - 1) * 0.55));
  const reveal = interpolate(frame, [0, timing], [0, 1], easeOut);
  const mobile = props.device === "mobile";
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignSelf: "center",
        height: "100%",
        maxHeight: mobile ? 990 * scale : undefined,
        justifySelf: "center",
        width: "100%",
        maxWidth: mobile ? 535 * scale : undefined,
        minWidth: 0,
        minHeight: 0,
        overflow: "hidden",
        boxSizing: "border-box",
        border: `${mobile ? 6 * scale : 1}px solid ${theme.border}`,
        borderRadius: (mobile ? 32 : 16) * scale,
        background: theme.surface,
        boxShadow: `0 ${20 * scale}px ${60 * scale}px #0003`,
        translate: `0 ${(1 - reveal) * 20 * scale}px`,
        opacity: reveal,
      }}
    >
      <div
        style={{
          minHeight: 0,
          display: "flex",
          alignItems: "center",
          gap: 14 * scale,
          padding: `${10 * scale}px ${15 * scale}px`,
          borderBottom: `1px solid ${theme.border}`,
        }}
      >
        {mobile ? (
          <span
            aria-hidden
            style={{
              width: 28 * scale,
              height: 5 * scale,
              borderRadius: 99,
              background: theme.textMuted,
              flexShrink: 0,
            }}
          />
        ) : (
          <div aria-hidden style={{ display: "flex", gap: 5 * scale, flexShrink: 0 }}>
            {[theme.warning, theme.textMuted, theme.success].map((color) => (
              <span
                key={color}
                style={{
                  width: 7 * scale,
                  height: 7 * scale,
                  borderRadius: "50%",
                  background: color,
                }}
              />
            ))}
          </div>
        )}
        <div
          style={{
            flex: 1,
            minWidth: 0,
            padding: `${5 * scale}px ${9 * scale}px`,
            fontFamily: theme.fontMono,
            fontSize: 15 * scale,
            textAlign: props.device === "desktop" ? "center" : "left",
            background: theme.bgAlt,
            color: theme.textMuted,
            borderRadius: props.device === "browser" ? 99 : 5 * scale,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {props.urlBar}
        </div>
      </div>
      <Capture
        key={src}
        src={src}
        callout={props.callout}
        theme={theme}
        scale={scale}
        compact={compact}
      />
      {mobile && (
        <div
          aria-hidden
          style={{
            alignSelf: "center",
            width: "26%",
            height: 4 * scale,
            margin: `${9 * scale}px 0`,
            borderRadius: 99,
            background: theme.textMuted,
          }}
        />
      )}
    </div>
  );
};

export const UiDemoShot: FC<{
  props: UiDemoProps;
  theme: ThemeTokens;
  resolvedImageSrc?: string;
}> = ({ props, theme, resolvedImageSrc }) => {
  const { width, height } = useVideoConfig();
  const scale = Math.min(width, height) / 1080;
  const wide = width / height > 1.25;
  const compact = props.device === "mobile";
  const inset = 62 * scale;
  return (
    <AbsoluteFill
      style={{
        overflow: "hidden",
        boxSizing: "border-box",
        display: "grid",
        gridTemplateColumns: wide ? (compact ? "1fr 0.9fr" : "0.8fr 1.55fr") : "minmax(0, 1fr)",
        gridTemplateRows: wide ? "minmax(0, 1fr)" : "auto minmax(0, 1fr)",
        gap: 36 * scale,
        padding: inset,
        background: `linear-gradient(145deg, ${theme.bg}, ${theme.bgAlt})`,
        color: theme.text,
        fontFamily: theme.fontSans,
      }}
    >
      <div
        style={{
          alignSelf: "center",
          minWidth: 0,
          display: "grid",
          gap: 20 * scale,
          overflowWrap: "anywhere",
        }}
      >
        <div
          aria-hidden
          style={{ width: 54 * scale, height: 4 * scale, background: theme.accent }}
        />
        <h1
          style={{
            margin: 0,
            fontFamily: theme.fontDisplay,
            fontSize: (wide ? 66 : 62) * scale,
            fontWeight: 850,
            lineHeight: 1.05,
            letterSpacing: "-0.04em",
          }}
        >
          {props.title}
        </h1>
        {props.caption && (
          <p style={{ margin: 0, fontSize: 26 * scale, lineHeight: 1.35, color: theme.textMuted }}>
            {props.caption}
          </p>
        )}
        {props.highlights.length > 0 && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 * scale }}>
            {props.highlights.map((label, index) => (
              <span
                key={index}
                style={{
                  maxWidth: "100%",
                  boxSizing: "border-box",
                  background: theme.accentSoft,
                  color: theme.text,
                  padding: `${7 * scale}px ${12 * scale}px`,
                  borderRadius: 999,
                  fontWeight: 700,
                  fontSize: 16 * scale,
                }}
              >
                {label}
              </span>
            ))}
          </div>
        )}
      </div>
      <Device
        props={props}
        src={resolvedImageSrc || props.imageSrc}
        theme={theme}
        scale={scale}
        compact={compact}
      />
    </AbsoluteFill>
  );
};
