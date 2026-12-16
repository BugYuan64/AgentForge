import { useState } from "react";
import {
  type AssetRecord,
  type ComponentId,
  type Shot,
  type Storyboard,
  type ThemeId,
  TransitionTypeSchema,
  VideoClipPropsSchema,
} from "../../../video/contracts/index.js";
import { THEMES } from "../../../video/remotion/themes.js";
import { errorMessage } from "../api.js";

interface StoryboardEditorProps {
  storyboard: Storyboard;
  shot?: Shot;
  revision: number;
  dirty: boolean;
  busy: boolean;
  conflict?: string;
  validationIssue?: string;
  onChange: (storyboard: Storyboard) => void;
  onSave: () => void;
  onReload: () => void;
  onRenderShot: (shotId: string) => void;
  previewUrl?: string;
  assets?: AssetRecord[];
  onRenderStill?: (shotId: string) => void;
  stillUrl?: string;
}

const commonFields = {
  headline: { label: "主标题", max: 120 },
  subtitle: { label: "副标题", max: 240 },
  kicker: { label: "引题", max: 60 },
  metricValue: { label: "指标数值", max: 32 },
  metricLabel: { label: "指标说明", max: 60 },
  ctaText: { label: "行动号召", max: 60 },
  title: { label: "画面标题", max: 100 },
  caption: { label: "画面说明", max: 220 },
  chapter: { label: "章节", max: 40 },
  summary: { label: "画面摘要", max: 240 },
  eyebrow: { label: "海报引题", max: 60 },
  subline: { label: "海报副标题", max: 180 },
};

const componentFields: Record<ComponentId, readonly (keyof typeof commonFields)[]> = {
  title_card: ["headline", "subtitle", "kicker"],
  ui_demo: ["title", "caption"],
  tech_explainer: ["title", "chapter", "summary"],
  data_viz: ["title", "subtitle"],
  motion_poster: ["eyebrow", "subline", "ctaText"],
  marketing_card: ["headline", "metricValue", "metricLabel", "ctaText"],
  model_3d_showcase: ["title", "subtitle", "kicker"],
  video_clip: ["title", "subtitle"],
};

const showcaseAssets: Record<string, { label: string; kinds: AssetRecord["kind"][] }> = {
  modelAssetId: { label: "3D 模型", kinds: ["model_3d"] },
  blueprintAssetId: { label: "SVG 蓝图", kinds: ["svg_blueprint"] },
  screenAssetId: { label: "屏幕画面", kinds: ["image", "ui_capture"] },
  hdriAssetId: { label: "HDRI 环境光", kinds: ["env_hdr"] },
};

function AdvancedProps({
  props,
  onApply,
  disabled,
}: {
  props: Shot["props"];
  onApply: (props: Shot["props"]) => void;
  disabled: boolean;
}) {
  const [text, setText] = useState<string>();
  const [error, setError] = useState("");
  return (
    <details className="advanced-props">
      <summary>高级参数 · JSON</summary>
      <label>
        <span className="sr-only">镜头参数 JSON</span>
        <textarea
          className="mono"
          rows={8}
          value={text ?? JSON.stringify(props, null, 2)}
          onChange={(event) => {
            setText(event.target.value);
            setError("");
          }}
          disabled={disabled}
          spellCheck={false}
        />
      </label>
      {error && (
        <p className="negative" role="alert">
          {error}
        </p>
      )}
      <button
        className="button"
        type="button"
        disabled={disabled || text === undefined}
        onClick={() => {
          try {
            const result: unknown = JSON.parse(text ?? "");
            if (typeof result !== "object" || result === null || Array.isArray(result))
              throw new Error("镜头参数必须是 JSON 对象。");
            onApply(result as Shot["props"]);
            setText(undefined);
            setError("");
          } catch (failure) {
            setError(errorMessage(failure));
          }
        }}
      >
        应用 JSON 到草稿
      </button>
      {text !== undefined && (
        <button
          className="text-button"
          type="button"
          onClick={() => {
            setText(undefined);
            setError("");
          }}
        >
          取消 JSON 编辑
        </button>
      )}
    </details>
  );
}

export function StoryboardEditor({
  storyboard,
  shot,
  revision,
  dirty,
  busy,
  conflict,
  validationIssue,
  onChange,
  onSave,
  onReload,
  onRenderShot,
  previewUrl,
  assets = [],
  onRenderStill,
  stillUrl,
}: StoryboardEditorProps) {
  const changeShot = (patch: Partial<Shot>) => {
    if (shot)
      onChange({
        ...storyboard,
        shots: storyboard.shots.map((item) =>
          item.id === shot.id ? ({ ...item, ...patch } as Shot) : item,
        ),
      });
  };
  const changeProp = (key: string, value: unknown) => {
    if (shot) changeShot({ props: { ...shot.props, [key]: value } });
  };
  function assetSelect(
    key: string,
    label: string,
    kinds: AssetRecord["kind"][],
    emptyLabel = "未指定",
  ) {
    const options = assets.filter((asset) => kinds.includes(asset.kind));
    const selected = String(shot?.props[key] ?? "");
    return (
      <label key={key}>
        {label} <span className="secondary mono">{key}</span>
        <select
          value={selected}
          onChange={(event) => changeProp(key, event.target.value || undefined)}
        >
          <option value="">{emptyLabel}</option>
          {selected && !options.some((asset) => asset.id === selected) && (
            <option disabled value={selected}>
              素材不可用 · {selected}
            </option>
          )}
          {options.map((asset) => (
            <option key={asset.id} value={asset.id}>
              {asset.id}
            </option>
          ))}
        </select>
      </label>
    );
  }
  function numericProp(key: string, label: string, min: number, max: number, fallback: number) {
    const value = shot?.props[key] ?? fallback;
    return (
      <label>
        {label}
        <input
          type="number"
          min={min}
          max={max}
          step="any"
          value={Number.isNaN(value) ? "" : String(value)}
          onChange={(event) => changeProp(key, event.target.valueAsNumber)}
        />
      </label>
    );
  }
  function toggleProp(key: string, label: string, fallback: boolean) {
    return (
      <label className="checkbox-row">
        <input
          type="checkbox"
          checked={(shot?.props[key] ?? fallback) === true}
          onChange={(event) => changeProp(key, event.target.checked)}
        />
        {label}
      </label>
    );
  }
  function selectProp(key: string, label: string, options: readonly string[], fallback: string) {
    return (
      <label>
        {label}
        <select
          value={String(shot?.props[key] ?? fallback)}
          onChange={(event) => changeProp(key, event.target.value)}
        >
          {options.map((option) => (
            <option key={option}>{option}</option>
          ))}
        </select>
      </label>
    );
  }
  const themeOptions = Object.keys(THEMES) as ThemeId[];
  return (
    <aside className="panel inspector" aria-labelledby="inspector-title">
      <header className="panel-heading">
        <div className="section-heading">
          <span className="surface-label">Inspector</span>
          <span className={`badge ${dirty ? "amber" : ""}`}>
            REV {revision}
            {dirty ? " · 草稿" : ""}
          </span>
        </div>
        <h2 id="inspector-title">分镜检查器</h2>
      </header>
      <div className="inspector-body">
        {conflict && (
          <div className="notice warning" role="alert">
            <strong>分镜版本冲突</strong>
            <p>{conflict}</p>
            <button className="button" type="button" disabled={busy} onClick={onReload}>
              {dirty ? "放弃草稿并载入最新版本" : "载入最新版本"}
            </button>
          </div>
        )}
        <fieldset disabled={busy}>
          <legend>项目设置</legend>
          <label>
            分镜标题
            <input
              maxLength={120}
              value={storyboard.title}
              onChange={(event) => onChange({ ...storyboard, title: event.target.value })}
            />
          </label>
          <div className="field-grid theme-fields">
            <label>
              主题{" "}
              <span
                className="theme-swatch"
                style={{ background: THEMES[storyboard.theme].accent }}
              />
              <select
                value={storyboard.theme}
                onChange={(event) =>
                  onChange({ ...storyboard, theme: event.target.value as ThemeId })
                }
              >
                {themeOptions.map((theme) => (
                  <option key={theme}>{theme}</option>
                ))}
              </select>
            </label>
            <label>
              FPS
              <input
                type="number"
                min={15}
                max={60}
                step={1}
                value={Number.isFinite(storyboard.fps) ? storyboard.fps : ""}
                onChange={(event) => onChange({ ...storyboard, fps: event.target.valueAsNumber })}
              />
            </label>
          </div>
        </fieldset>
        {shot && (
          <fieldset disabled={busy}>
            <legend>当前镜头</legend>
            <div className="inspector-shot-meta">
              <span className="mono">{shot.id}</span>
              <span className={`badge ${shot.kind === "template" ? "cyan" : "amber"}`}>
                {shot.kind === "template" ? shot.componentId : "custom"}
              </span>
            </div>
            <label>
              镜头标题
              <input
                maxLength={100}
                value={shot.title}
                onChange={(event) => changeShot({ title: event.target.value })}
              />
            </label>
            <div className="field-grid">
              <label>
                时长（帧）
                <input
                  type="number"
                  min={15}
                  max={3600}
                  step={1}
                  value={Number.isFinite(shot.durationInFrames) ? shot.durationInFrames : ""}
                  onChange={(event) => changeShot({ durationInFrames: event.target.valueAsNumber })}
                />
              </label>
              <label>
                转场
                <select
                  value={shot.transition}
                  onChange={(event) =>
                    changeShot({ transition: TransitionTypeSchema.parse(event.target.value) })
                  }
                >
                  {TransitionTypeSchema.options.map((transition) => (
                    <option key={transition}>{transition}</option>
                  ))}
                </select>
              </label>
            </div>
            <label>
              字幕
              <textarea
                rows={2}
                maxLength={180}
                value={shot.subtitle ?? ""}
                onChange={(event) => changeShot({ subtitle: event.target.value })}
              />
            </label>
            <label>
              旁白文本
              <textarea
                rows={2}
                maxLength={600}
                value={shot.narrationText ?? ""}
                onChange={(event) => changeShot({ narrationText: event.target.value })}
              />
            </label>
          </fieldset>
        )}
        {shot && (
          <fieldset disabled={busy}>
            <legend>画面参数</legend>
            {shot.kind === "template" &&
              componentFields[shot.componentId].map((key) => {
                const field = commonFields[key];
                const value = shot.props[key];
                return (
                  <label key={key}>
                    {field.label} <span className="secondary mono">{key}</span>
                    <input
                      value={typeof value === "string" ? value : ""}
                      maxLength={
                        key === "headline" && shot.componentId === "marketing_card"
                          ? 100
                          : key === "subtitle" && shot.componentId === "data_viz"
                            ? 180
                            : key === "subtitle" && shot.componentId === "video_clip"
                              ? 220
                              : key === "ctaText" && shot.componentId === "marketing_card"
                                ? 48
                                : field.max
                      }
                      onChange={(event) => changeProp(key, event.target.value)}
                    />
                  </label>
                );
              })}
            {shot.kind === "template" &&
              (shot.componentId === "title_card" || shot.componentId === "motion_poster") &&
              assetSelect("backdropAssetId", "氛围背景图", ["image", "ui_capture"], "无背景图")}
            {shot.kind === "template" && shot.componentId === "marketing_card" && (
              <label>
                卖点（每行一项）
                <textarea
                  rows={3}
                  value={
                    Array.isArray(shot.props.sellingPoints)
                      ? shot.props.sellingPoints.join("\n")
                      : ""
                  }
                  onChange={(event) =>
                    changeProp("sellingPoints", event.target.value.split(/\r?\n/))
                  }
                />
              </label>
            )}
            {shot.kind === "template" && shot.componentId === "data_viz" && (
              <label>
                图表类型
                <select
                  value={String(shot.props.chartType ?? "bar")}
                  onChange={(event) => changeProp("chartType", event.target.value)}
                >
                  <option>bar</option>
                  <option>line</option>
                  <option>leaderboard</option>
                </select>
              </label>
            )}
            {shot.kind === "template" && shot.componentId === "model_3d_showcase" && (
              <>
                <div className="field-grid">
                  <label>
                    灯光预设
                    <select
                      value={String(shot.props.lightingPreset ?? "studio")}
                      onChange={(event) => changeProp("lightingPreset", event.target.value)}
                    >
                      <option>studio</option>
                      <option>dramatic</option>
                      <option>cyber</option>
                    </select>
                  </label>
                  {numericProp("cameraOrbitDeg", "环绕角度 (°)", -360, 360, 120)}
                  {numericProp("cameraStartDeg", "相机起始角度 (°)", -360, 360, 0)}
                  {numericProp("animationSpeed", "动画速度 (倍)", 0, 4, 1)}
                </div>
                {toggleProp("wireframeOverlay", "叠加线框", false)}
                {toggleProp("enableShadows", "启用阴影", true)}
                {toggleProp("showStageGrid", "显示舞台网格", false)}
                {Object.entries(showcaseAssets).map(([key, { label, kinds }]) =>
                  assetSelect(key, label, kinds),
                )}
              </>
            )}
            {shot.kind === "template" && shot.componentId === "video_clip" && (
              <>
                {assetSelect("videoAssetId", "视频素材", ["video"])}
                <div className="field-grid">
                  {selectProp(
                    "frameStyle",
                    "画框样式",
                    VideoClipPropsSchema.shape.frameStyle.removeDefault().options,
                    "fullbleed",
                  )}
                  {selectProp(
                    "overlayPosition",
                    "文字位置",
                    VideoClipPropsSchema.shape.overlayPosition.removeDefault().options,
                    "bottom_left",
                  )}
                  {selectProp(
                    "fit",
                    "画面适配",
                    VideoClipPropsSchema.shape.fit.removeDefault().options,
                    "cover",
                  )}
                  {numericProp("trimStartSec", "剪裁起点 (秒)", 0, 3600, 0)}
                </div>
                {toggleProp("muted", "静音", true)}
              </>
            )}
            <AdvancedProps
              key={shot.id}
              props={shot.props}
              onApply={(props) => changeShot({ props })}
              disabled={busy}
            />
          </fieldset>
        )}
        {validationIssue && (
          <p className="notice error" role="alert">
            {validationIssue}
          </p>
        )}
        {stillUrl && (
          <a className="text-button" href={stillUrl} target="_blank" rel="noreferrer">
            打开镜头静帧 PNG ↗
          </a>
        )}
        {previewUrl && (
          <a className="text-button" href={previewUrl} target="_blank" rel="noreferrer">
            打开已渲染的单镜 MP4 ↗
          </a>
        )}
      </div>
      <footer className="inspector-actions">
        <button
          className="button primary"
          type="button"
          onClick={onSave}
          disabled={!dirty || busy || !!validationIssue}
        >
          保存分镜 (带版本乐观锁)
        </button>
        <div className="button-row">
          {onRenderStill && (
            <button
              type="button"
              className="button active-button"
              disabled={!shot || busy || dirty}
              title={dirty ? "请先保存分镜草稿" : "渲染当前帧静帧"}
              onClick={() => shot && onRenderStill(shot.id)}
            >
              快速出静帧 (PNG)
            </button>
          )}
          <button
            className="button"
            type="button"
            onClick={() => {
              if (shot) onRenderShot(shot.id);
            }}
            disabled={!shot || busy || dirty}
            title={dirty ? "请先保存分镜草稿" : undefined}
          >
            单镜预览渲染
          </button>
        </div>
      </footer>
    </aside>
  );
}
