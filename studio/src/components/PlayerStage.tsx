import { Player, type PlayerRef } from "@remotion/player";
import { type ComponentType, type ReactNode, useEffect, useRef, useState } from "react";
import type { AnyZodObject } from "remotion";
import {
  computeShotTimeline,
  type ProjectState,
  type RenderArtifactRecord,
  type Shot,
  type Storyboard,
  totalStoryboardFrames,
} from "../../../video/contracts/index.js";
import type { StoryboardCompositionProps } from "../../../video/remotion/components/StoryboardComposition.js";

type PlayerInputProps = Pick<StoryboardCompositionProps, keyof StoryboardCompositionProps>;

export type StudioTab = "preview" | "qc" | "batch" | "plans";
const tabs: { id: StudioTab; label: string }[] = [
  { id: "preview", label: "实时预览 (Remotion Player)" },
  { id: "qc", label: "QC 关键帧拼图 & 报告" },
  { id: "batch", label: "批量模板 (Batch)" },
  { id: "plans", label: "计划编排 (Plans)" },
];

interface PlayerStageProps {
  composition: ComponentType<StoryboardCompositionProps>;
  project?: ProjectState;
  storyboard?: Storyboard;
  assetDataUris?: Record<string, string>;
  selectedShot?: Shot;
  validationIssue?: string;
  recentShotRender?: RenderArtifactRecord;
  shotsDisabled: boolean;
  tab: StudioTab;
  onTabChange: (tab: StudioTab) => void;
  onSelectShot: (id: string) => void;
  onRerunShot: (shotId: string, instruction: string) => void;
  qcPanel: ReactNode;
  batchPanel: ReactNode;
  plansPanel: ReactNode;
  empty: ReactNode;
}

export function PlayerStage({
  composition: StoryboardComposition,
  project,
  storyboard,
  assetDataUris,
  selectedShot,
  validationIssue,
  recentShotRender,
  shotsDisabled,
  tab,
  onTabChange,
  onSelectShot,
  onRerunShot,
  qcPanel,
  batchPanel,
  plansPanel,
  empty,
}: PlayerStageProps) {
  const player = useRef<PlayerRef>(null);
  useEffect(() => {
    if (tab !== "preview") player.current?.pause();
  }, [tab]);
  const [rerun, setRerun] = useState<{ projectId?: string; shotId: string; instruction: string }>();
  const totalFrames = storyboard ? totalStoryboardFrames(storyboard) : 0;
  const renderable = storyboard && Number.isFinite(totalFrames) && Number.isFinite(storyboard.fps);
  const timeline = storyboard
    ? computeShotTimeline(storyboard).map(({ shot, startFrame }) => ({ shot, start: startFrame }))
    : undefined;
  const seek = (shot: Shot, start: number) => {
    onSelectShot(shot.id);
    if (rerun?.shotId !== shot.id) setRerun(undefined);
    player.current?.seekTo(start + Math.max(0, Math.min(5, shot.durationInFrames - 1)));
  };

  return (
    <section className="panel stage" aria-label="视频工作区">
      <nav className="tabs" aria-label="视频工作区视图">
        {tabs.map(({ id, label }) => (
          <button key={id} type="button" aria-pressed={tab === id} onClick={() => onTabChange(id)}>
            {label}
          </button>
        ))}
      </nav>
      <div hidden={tab !== "preview"}>
        {storyboard ? (
          <>
            <header className="stage-meta">
              <span className="surface-label">
                <span className="status-dot" /> Composition
              </span>
              <span className="mono">
                {storyboard.width} × {storyboard.height} <span className="meta-divider">/</span>{" "}
                {Number.isFinite(storyboard.fps) ? storyboard.fps : "—"} FPS
              </span>
            </header>
            <div className="player-wrap">
              {!validationIssue && renderable ? (
                <div
                  className="player-size"
                  style={{ maxWidth: `calc(52vh * ${storyboard.width / storyboard.height})` }}
                >
                  <Player<AnyZodObject, PlayerInputProps>
                    key={project?.id}
                    ref={player}
                    component={StoryboardComposition}
                    inputProps={{ storyboard, assetDataUris }}
                    compositionWidth={storyboard.width}
                    compositionHeight={storyboard.height}
                    fps={storyboard.fps}
                    durationInFrames={totalFrames}
                    initialFrame={Math.min(5, totalFrames - 1)}
                    controls
                    errorFallback={({ error }) => (
                      <div className="player-error">预览失败 · {error.message}</div>
                    )}
                    style={{ width: "100%", maxHeight: "52vh" }}
                  />
                </div>
              ) : (
                <div className="player-error" role="status">
                  修正分镜字段后可恢复实时预览。
                  {validationIssue && <small>{validationIssue}</small>}
                </div>
              )}
            </div>
            {storyboard.shots.some(({ kind }) => kind === "custom") && (
              <p className="stage-note">
                自定义镜头在实时合成中显示占位。可通过单镜预览渲染查看实际画面。
              </p>
            )}
            <section className="timeline" aria-label="镜头时间线">
              <div className="section-heading">
                <div>
                  <h2>镜头时间线</h2>
                  <span className="secondary">Shot Timeline</span>
                </div>
                <span className="mono secondary">
                  {storyboard.shots.length} SHOTS ·{" "}
                  {renderable ? (totalFrames / storyboard.fps).toFixed(2) : "—"}s
                </span>
              </div>
              <div className="shot-strip">
                {timeline?.map(({ shot, start }, index) => {
                  const stored =
                    project && Object.hasOwn(project.shotRenders, shot.id)
                      ? project.shotRenders[shot.id]
                      : undefined;
                  const artifact = recentShotRender?.shotId === shot.id ? recentShotRender : stored;
                  const selected = selectedShot?.id === shot.id;
                  return (
                    <article className={`shot-card${selected ? " selected" : ""}`} key={shot.id}>
                      <button
                        className="shot-select"
                        type="button"
                        aria-pressed={selected}
                        onClick={() => seek(shot, start)}
                      >
                        <span className="shot-top">
                          <span className="mono shot-index">
                            {String(index + 1).padStart(2, "0")}
                          </span>
                          <span className={`badge ${shot.kind === "custom" ? "amber" : "cyan"}`}>
                            {shot.kind}
                          </span>
                        </span>
                        <strong title={shot.title}>{shot.title || shot.id}</strong>
                        <span className="mono secondary">
                          {Number.isFinite(shot.durationInFrames) ? shot.durationInFrames : "—"}f ·{" "}
                          {Number.isFinite(shot.durationInFrames / storyboard.fps)
                            ? (shot.durationInFrames / storyboard.fps).toFixed(2)
                            : "—"}
                          s
                        </span>
                      </button>
                      <footer className="shot-footer">
                        <span className={artifact?.cacheHit ? "positive" : "secondary"}>
                          {artifact ? (artifact.cacheHit ? "缓存命中" : "已有渲染") : "无缓存记录"}
                        </span>
                        {selected && (
                          <button
                            className="text-button"
                            type="button"
                            disabled={shotsDisabled}
                            onClick={() =>
                              setRerun({ projectId: project?.id, shotId: shot.id, instruction: "" })
                            }
                          >
                            单镜重跑
                          </button>
                        )}
                      </footer>
                    </article>
                  );
                })}
              </div>
              {rerun && rerun.projectId === project?.id && selectedShot?.id === rerun.shotId && (
                <form
                  className="rerun-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (shotsDisabled || !rerun.instruction.trim()) return;
                    onRerunShot(rerun.shotId, rerun.instruction.trim());
                    setRerun(undefined);
                  }}
                >
                  <label>
                    重跑指令 · <span className="mono">{rerun.shotId}</span>
                    <textarea
                      required
                      rows={2}
                      value={rerun.instruction}
                      onChange={(event) => setRerun({ ...rerun, instruction: event.target.value })}
                      placeholder="描述此镜头需要调整的画面或节奏"
                    />
                  </label>
                  <div className="button-row">
                    <button
                      className="button primary"
                      type="submit"
                      disabled={shotsDisabled || !rerun.instruction.trim()}
                    >
                      派发 Worker
                    </button>
                    <button className="button" type="button" onClick={() => setRerun(undefined)}>
                      取消
                    </button>
                  </div>
                </form>
              )}
            </section>
          </>
        ) : (
          empty
        )}
      </div>
      {tab === "qc" && qcPanel}
      <div hidden={tab !== "batch"}>{batchPanel}</div>
      {tab === "plans" && plansPanel}
    </section>
  );
}
