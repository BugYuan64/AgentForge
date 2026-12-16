import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useCurrentFrame } from "remotion";
import {
  computeShotTimeline,
  type ProjectState,
  type ReferenceDelegation,
  type RenderArtifactRecord,
  type Storyboard,
  StoryboardSchema,
  TEMPLATE_PRESETS,
} from "../../video/contracts/index.js";
import {
  StoryboardComposition,
  type StoryboardCompositionProps,
} from "../../video/remotion/components/StoryboardComposition.js";
import {
  ApiError,
  api,
  type ConnectionStatus,
  errorMessage,
  mediaUrl,
  type PluginRegistryDetail,
  type ProjectDetail,
  subscribeToEvents,
} from "./api.js";
import { BatchPanel } from "./components/BatchPanel.js";
import { PlanWorkbenchPanel } from "./components/PlanWorkbenchPanel.js";
import { PlayerStage, type StudioTab } from "./components/PlayerStage.js";
import { PluginRegistryModal } from "./components/PluginRegistryModal.js";
import { QcAndReportPanel } from "./components/QcAndReportPanel.js";
import { ReferenceComparePanel } from "./components/ReferenceComparePanel.js";
import { ResourceLibraryModal } from "./components/ResourceLibraryModal.js";
import { StoryboardEditor } from "./components/StoryboardEditor.js";
import { StudioDialog } from "./components/StudioDialog.js";

type Notice = { text: string; tone: "success" | "error" | "warning" };
const delegationNotice: Notice = {
  tone: "success",
  text: "已生成大脑内部生图任务指引 · 请由外部大脑生图后导入节点",
};
type Draft = { storyboard: Storyboard; revision: number };
const projectActions = [
  { id: "audio", label: "同步音频" },
  { id: "render", label: "渲染成片" },
  { id: "qc", label: "机器 QC" },
  { id: "report", label: "生成报告" },
] as const;
type ProjectAction = (typeof projectActions)[number]["id"];

function CreateProjectDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (project: ProjectState) => void;
}) {
  const [name, setName] = useState("");
  const [templateId, setTemplateId] = useState(TEMPLATE_PRESETS[0]!.id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <StudioDialog title="新建项目" onClose={onClose} busy={busy}>
      <form
        className="dialog-body"
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy || !name.trim()) return;
          setBusy(true);
          setError("");
          try {
            onCreated((await api.createProject({ name: name.trim(), templateId })).project);
          } catch (failure) {
            setError(errorMessage(failure));
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          项目名称
          <input
            autoFocus
            required
            maxLength={120}
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="例如 · 四月产品发布"
            disabled={busy}
          />
        </label>
        <fieldset disabled={busy}>
          <legend>模板预设</legend>
          <div className="preset-grid">
            {TEMPLATE_PRESETS.map((template) => (
              <label className="preset-card" key={template.id}>
                <input
                  type="radio"
                  name="template"
                  value={template.id}
                  checked={templateId === template.id}
                  onChange={() => setTemplateId(template.id)}
                />
                <span>
                  <strong>{template.name}</strong>
                  <small>{template.description}</small>
                  <span className="mono secondary">
                    {template.theme} · {template.fps} FPS
                  </span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        {error && (
          <p className="notice error" role="alert">
            {error}
          </p>
        )}
        <footer className="dialog-actions">
          <button className="button" type="button" onClick={onClose} disabled={busy}>
            取消
          </button>
          <button className="button primary" type="submit" disabled={busy || !name.trim()}>
            {busy ? "正在创建…" : "创建项目"}
          </button>
        </footer>
      </form>
    </StudioDialog>
  );
}

function useProjectDetail(
  projectId: string | undefined,
  refreshProjects: () => Promise<void>,
  refreshPlugins: () => Promise<void>,
) {
  const [snapshot, setSnapshot] = useState<ProjectDetail>();
  const [loadError, setLoadError] = useState("");
  const [connection, setConnection] = useState<ConnectionStatus>("connecting");

  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    setSnapshot(undefined);
    setLoadError("");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let queued = false;
    const load = async () => {
      if (!projectId || controller.signal.aborted) return;
      if (running) {
        queued = true;
        return;
      }
      running = true;
      try {
        const detail = await api.project(projectId, controller.signal);
        if (controller.signal.aborted) return;
        setSnapshot((current) =>
          current &&
          current.project.id === projectId &&
          current.project.revision > detail.project.revision
            ? current
            : detail,
        );
        setLoadError("");
      } catch (failure) {
        if (!controller.signal.aborted) setLoadError(errorMessage(failure));
      } finally {
        running = false;
        if (queued) {
          queued = false;
          schedule();
        }
      }
    };
    const schedule = () => {
      if (controller.signal.aborted || timer !== undefined) return;
      timer = setTimeout(() => {
        timer = undefined;
        void load();
      }, 120);
    };
    refresh.current = schedule;
    // Registry updates carry the global _system id. Filter project changes locally.
    const disconnect = subscribeToEvents(
      undefined,
      (event) => {
        if (event.type === "plugins.updated") void refreshPlugins();
        if (event.type === "project.created") void refreshProjects();
        if (event.projectId === projectId) schedule();
      },
      (status) => {
        setConnection(status);
        if (status === "live") {
          schedule();
          void refreshPlugins();
        }
      },
    );
    const onFocus = () => {
      schedule();
      void refreshProjects();
    };
    // External tools can write project files without appending a control-plane event.
    const interval = setInterval(() => {
      if (document.visibilityState === "visible") onFocus();
    }, 15_000);
    window.addEventListener("focus", onFocus);
    void load();
    return () => {
      controller.abort();
      disconnect();
      if (timer !== undefined) clearTimeout(timer);
      clearInterval(interval);
      window.removeEventListener("focus", onFocus);
    };
  }, [projectId, refreshProjects, refreshPlugins]);

  return {
    detail: snapshot?.project.id === projectId ? snapshot : undefined,
    setSnapshot,
    loadError,
    connection,
    refresh,
  };
}

const PlayheadContext = createContext<{ current: number } | null>(null);

// Track committed Remotion frames without re-rendering the workbench on every tick.
function PreviewComposition(props: StoryboardCompositionProps) {
  const playhead = useContext(PlayheadContext);
  const frame = useCurrentFrame();
  useLayoutEffect(() => {
    if (playhead) playhead.current = frame;
  }, [playhead, frame]);
  return <StoryboardComposition {...props} />;
}

export function App() {
  const [projects, setProjects] = useState<ProjectState[]>();
  const [projectId, setProjectId] = useState<string>();
  const [selectedShotId, setSelectedShotId] = useState<string>();
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [conflict, setConflict] = useState<string>();
  const [tab, setTab] = useState<StudioTab>("preview");
  const [plugins, setPlugins] = useState<PluginRegistryDetail>();
  const [delegation, setDelegation] = useState<ReferenceDelegation>();
  const activeShot = useRef<string | undefined>(undefined);
  const [dialog, setDialog] = useState<"create" | "plugins" | "library">();

  const [notice, setNotice] = useState<Notice>();
  const [indexError, setIndexError] = useState("");
  const [busy, setBusy] = useState<string>();
  const pluginsRequest = useRef(0);
  const playhead = useRef(0);
  const [lastShotRender, setLastShotRender] = useState<{
    projectId: string;
    artifact: RenderArtifactRecord;
  }>();
  const projectsRequest = useRef(0);

  const refreshProjects = useCallback(async () => {
    const requestId = ++projectsRequest.current;
    try {
      const result = await api.projects();
      if (requestId !== projectsRequest.current) return;
      setProjects(result.projects);
      setProjectId((current) => current ?? result.projects[0]?.id);
      setIndexError("");
    } catch (failure) {
      if (requestId === projectsRequest.current) setIndexError(errorMessage(failure));
    }
  }, []);
  const refreshPlugins = useCallback(async () => {
    const requestId = ++pluginsRequest.current;
    try {
      const result = await api.plugins();
      if (pluginsRequest.current === requestId) setPlugins(result);
    } catch {
      // Keep the last registry and any open editor intact during a transient outage.
    }
  }, []);
  function acceptPlugins(updated: PluginRegistryDetail) {
    ++pluginsRequest.current;
    setPlugins(updated);
  }
  const { detail, setSnapshot, loadError, connection, refresh } = useProjectDetail(
    projectId,
    refreshProjects,
    refreshPlugins,
  );

  useEffect(() => {
    void refreshProjects();
    void refreshPlugins();
  }, [refreshProjects, refreshPlugins]);

  const enabled = plugins?.probes.filter((probe) => probe.enabled) ?? [];
  const readyCount = enabled.filter((probe) => probe.status === "ready").length;
  const totalEnabled = enabled.length;

  const project = detail?.project;
  const draft = projectId && Object.hasOwn(drafts, projectId) ? drafts[projectId] : undefined;
  const storyboard = draft?.storyboard ?? project?.storyboard;
  const shot = storyboard?.shots.find(({ id }) => id === selectedShotId) ?? storyboard?.shots[0];
  // A generation response can arrive after the user has moved to another shot.
  const shotKey = `${projectId}:${shot?.id}`;
  useLayoutEffect(() => {
    activeShot.current = shotKey;
    setDelegation(undefined);
    setNotice((current) => (current === delegationNotice ? undefined : current));
  }, [shotKey]);
  const validation = draft ? StoryboardSchema.safeParse(draft.storyboard) : undefined;
  const validationIssue =
    validation && !validation.success
      ? validation.error.issues
          .map(({ path, message }) => `${path.join(".")} · ${message}`)
          .join(" / ")
      : undefined;
  const observedConflict =
    draft && project && draft.revision !== project.revision
      ? `本地草稿基于 REV ${draft.revision}，服务端当前为 REV ${project.revision}。草稿已保留。`
      : undefined;
  const shotRender =
    shot && project && Object.hasOwn(project.shotRenders, shot.id)
      ? project.shotRenders[shot.id]
      : undefined;
  const shotStill =
    shot && project && Object.hasOwn(project.shotStills, shot.id)
      ? project.shotStills[shot.id]
      : undefined;
  const liveShotRender =
    lastShotRender &&
    lastShotRender.projectId === project?.id &&
    lastShotRender.artifact.renderId === shotRender?.renderId
      ? lastShotRender.artifact
      : undefined;
  const locked = Boolean(detail?.lock && Date.parse(detail.lock.expiresAt) > Date.now());
  const actionDisabled = !project || !!busy || locked;

  function switchProject(id: string) {
    setProjectId(id);
    setSelectedShotId(undefined);
    setConflict(undefined);
    setNotice(undefined);
    setTab("preview");
  }

  // The API expects a shot-local frame. Off-shot references use the renderer's default.
  function currentFrame(shotId: string) {
    if (!project) return;
    const entry = computeShotTimeline(project.storyboard).find(({ shot }) => shot.id === shotId);
    if (!entry) return;
    const frame = playhead.current - entry.startFrame;
    return frame >= 0 && frame < entry.shot.durationInFrames ? frame : undefined;
  }

  function clearDraft(id: string) {
    setDrafts((current) => {
      const updated = { ...current };
      delete updated[id];
      return updated;
    });
    setConflict(undefined);
  }

  async function perform(
    label: string,
    operation: () => Promise<string | Notice | undefined> | Promise<void>,
    onError?: (error: unknown) => boolean,
  ) {
    if (busy) return;
    setBusy(label);
    setNotice(undefined);
    try {
      const result = await operation();
      if (result)
        setNotice(typeof result === "string" ? { tone: "success", text: result } : result);
    } catch (failure) {
      if (!onError?.(failure)) setNotice({ text: errorMessage(failure), tone: "error" });
    } finally {
      setBusy(undefined);
      refresh.current();
    }
  }

  function acceptProject(updated: ProjectState) {
    setSnapshot((current) =>
      current?.project.id === updated.id && current.project.revision <= updated.revision
        ? { ...current, project: updated }
        : current,
    );
  }

  function save() {
    if (!project || !draft || !validation?.success) return;
    void perform(
      "保存分镜",
      async () => {
        const { project: updated } = await api.saveStoryboard(
          project.id,
          validation.data,
          draft.revision,
        );
        acceptProject(updated);
        clearDraft(project.id);
        return `分镜已保存 · REV ${updated.revision}`;
      },
      (failure) => {
        if (
          !(failure instanceof ApiError) ||
          failure.status !== 409 ||
          !/revision conflict/i.test(failure.message)
        )
          return false;
        setConflict(`服务端分镜已更新，可能来自外部 MCP Agent。草稿已保留。${failure.message}`);
        return true;
      },
    );
  }

  async function runAction(action: ProjectAction) {
    if (!project) return;
    const label = projectActions.find(({ id }) => id === action)!.label;
    await perform(label, async () => {
      switch (action) {
        case "audio": {
          const result = await api.syncAudio(project.id);
          acceptProject(result.project);
          return `音频已同步 · ${result.syncedShots.length} 个镜头 · REV ${result.project.revision}`;
        }
        case "render": {
          const { artifact } = await api.renderFinal(project.id);
          setTab("qc");
          return artifact.cacheHit ? "成片已就绪 · 缓存命中" : "成片渲染完成";
        }
        case "qc": {
          const { qc } = await api.qc(project.id);
          setTab("qc");
          return {
            text: `机器 QC 完成 · ${qc.state}`,
            tone: qc.state === "passed" ? "success" : "warning",
          };
        }
        case "report": {
          const { report } = await api.report(project.id);
          setTab("qc");
          return `审阅报告已生成 · ${report.effectiveState}`;
        }
      }
    });
  }

  const projectSelect =
    projectId && !projects?.some(({ id }) => id === projectId)
      ? [...(projects ?? []), { id: projectId, name: project?.name ?? projectId }]
      : projects;
  const emptyStage = (
    <div className="stage-empty">
      <span className="empty-mark" aria-hidden>
        <span />
      </span>
      <h2>{projectId && !loadError ? "正在载入分镜…" : "选择项目以预览分镜"}</h2>
      {!projectId && <p>从模板预设中选择一个，开始编辑。</p>}
      {!projectId && (
        <button className="button primary" type="button" onClick={() => setDialog("create")}>
          + 新建项目
        </button>
      )}
      {loadError && (
        <button className="button" type="button" onClick={() => refresh.current()}>
          重新载入
        </button>
      )}
    </div>
  );
  const setupNotice: ReactNode = (indexError || loadError) && (
    <div className="notice error" role="alert">
      <span>{loadError || indexError}</span>
      {indexError && (
        <button className="text-button" type="button" onClick={() => void refreshProjects()}>
          重试项目列表
        </button>
      )}
    </div>
  );

  return (
    <div className="studio-shell">
      <header className="studio-header">
        <div className="header-row">
          <div className="brand">
            <div className="brand-mark" aria-hidden>
              <span />
              <span />
            </div>
            <div>
              <strong>
                VideoCreator <span>Studio</span>
              </strong>
            </div>
          </div>
          <div className="project-controls">
            <label className="sr-only" htmlFor="project-switcher">
              切换项目
            </label>
            <select
              id="project-switcher"
              value={projectId ?? ""}
              disabled={!!busy || !projectSelect?.length}
              onChange={(event) => switchProject(event.target.value)}
            >
              <option value="" disabled>
                {projects ? "选择项目" : "载入项目…"}
              </option>
              {projectSelect?.map(({ id, name }) => (
                <option value={id} key={id}>
                  {name}
                  {Object.hasOwn(drafts, id) ? " · 草稿" : ""}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="button"
              disabled={!!busy}
              onClick={() => setDialog("create")}
            >
              + 新建项目
            </button>
          </div>
          <div className="header-tools">
            <span className="badge recommendation">无头 MCP 引擎 · 外部大脑操控</span>
            <span className="badge cyan">
              {plugins ? `插件就绪 · ${readyCount}/${totalEnabled}` : "插件状态未知"}
            </span>
            <button
              type="button"
              className="button"
              disabled={!!busy}
              onClick={() => {
                if (plugins) setDialog("plugins");
                else
                  void perform("载入插件配置", async () => {
                    acceptPlugins(await api.plugins());
                    setDialog("plugins");
                  });
              }}
            >
              插件与资源管理
            </button>
            <button
              type="button"
              className="button"
              disabled={!!busy}
              onClick={() => setDialog("library")}
            >
              资源库
            </button>
          </div>
        </div>
        <div className="header-row toolbar-row">
          <div className="connection-tools">
            <span className={`badge ${connection === "live" ? "green" : "amber"}`} role="status">
              <span className="status-dot" />
              {connection === "live"
                ? "Live SSE"
                : connection === "reconnecting"
                  ? "SSE 重连中"
                  : "SSE 连接中"}
            </span>
            <button
              type="button"
              className={`button ${tab === "batch" ? "active-button" : ""}`}
              aria-pressed={tab === "batch"}
              onClick={() => setTab(tab === "batch" ? "preview" : "batch")}
            >
              批量模板渲染
            </button>
          </div>
          <div className="header-actions">
            {projectActions.map(({ id, label }) => (
              <button
                key={id}
                type="button"
                className={`button ${id === "render" ? "primary" : ""}`}
                disabled={actionDisabled || (!!draft && (id === "audio" || id === "render"))}
                title={
                  draft && (id === "audio" || id === "render") ? "请先保存分镜草稿" : undefined
                }
                onClick={() => void runAction(id)}
              >
                {id === "render" && <span aria-hidden>▸</span>}
                {label}
              </button>
            ))}
          </div>
        </div>
      </header>
      <main className="studio-main">
        <header className="workspace-heading">
          <div>
            <h1>{project?.name ?? "视频工作台"}</h1>
            {project && (
              <p className="mono secondary">
                {project.id} <span> / </span> REV {project.revision}
              </p>
            )}
          </div>
          <div className="workspace-status">
            {draft && <span className="badge amber">分镜草稿</span>}
            {project && <span className="badge">{project.status}</span>}
            {locked && (
              <span className="badge amber" title={detail?.lock?.owner}>
                项目锁定
              </span>
            )}
          </div>
        </header>
        {setupNotice}
        {busy && (
          <div className="notice operation-notice" role="status">
            <span className="status-dot" />
            {busy}进行中…
          </div>
        )}
        {notice && (
          <div
            className={`notice operation-notice ${notice.tone}`}
            role={notice.tone === "error" ? "alert" : "status"}
          >
            <span>{notice.text}</span>
            <button
              className="text-button"
              type="button"
              aria-label="关闭提示"
              onClick={() => setNotice(undefined)}
            >
              ×
            </button>
          </div>
        )}
        <div className="studio-grid">
          <ReferenceComparePanel
            key={projectId}
            project={project}
            shot={shot}
            plugins={plugins}
            delegation={delegation}
            busy={actionDisabled || !!draft}
            onGenerate={(input) => {
              if (project)
                void perform("生成扩散参考", async () => {
                  const result = await api.generateReference(project.id, input);
                  if (result.status === "delegate_to_brain") {
                    if (activeShot.current !== shotKey || result.shotId !== input.shotId) return;
                    setDelegation(result);
                    return delegationNotice;
                  }
                  setDelegation(undefined);
                  acceptProject(result.project);
                  return result.boundShotProp
                    ? `已通过 ${result.providerId} 生成并绑定到 ${result.boundShotProp}`
                    : `已通过 ${result.providerId} 生成参考 · ${result.reference.id}`;
                });
            }}
            onImport={(input) => {
              if (project)
                void perform("导入参考", async () => {
                  const result = await api.importReference(project.id, input);
                  setDelegation(undefined);
                  acceptProject(result.project);
                  return result.reference.boundShotProp
                    ? `参考已导入并绑定到 ${result.reference.boundShotProp}`
                    : `参考已导入 · ${result.reference.id}`;
                });
            }}
            onPromote={(refId, input) => {
              if (project)
                void perform("提升为镜头素材", async () => {
                  const result = await api.promoteReference(project.id, refId, input);
                  acceptProject(result.project);
                  return result.boundShotProp
                    ? `素材 ${result.asset.id} 已绑定到 ${result.boundShotProp}`
                    : `已入库: ${result.asset.id}`;
                });
            }}
            onCompare={(shotId, referenceId) => {
              if (project)
                void perform("渲染静帧并排对照", async () => {
                  const result = await api.compareReference(project.id, {
                    shotId,
                    referenceId,
                    frame: currentFrame(shotId),
                  });
                  acceptProject(result.project);
                  setSelectedShotId(shotId);
                  return `对照已生成 · ${shotId} · 第 ${result.comparison.frame} 帧`;
                });
            }}
          />
          <PlayheadContext.Provider value={playhead}>
            <PlayerStage
              composition={PreviewComposition}
              project={project}
              storyboard={storyboard}
              assetDataUris={detail?.assetDataUris}
              selectedShot={shot}
              validationIssue={validationIssue}
              shotsDisabled={actionDisabled || !!draft || !plugins?.config.workers.enabled}
              tab={tab}
              onTabChange={setTab}
              onSelectShot={setSelectedShotId}
              empty={emptyStage}
              recentShotRender={liveShotRender}
              onRerunShot={(shotId, instruction) => {
                if (project && plugins?.config.workers.enabled)
                  void perform("单镜重跑", async () => {
                    const result = await api.rerunShot(project.id, {
                      shotId,
                      instruction,
                      expectedRevision: project.revision,
                    });
                    acceptProject(result.project);
                    return `单镜重跑完成 · ${shotId}`;
                  });
              }}
              qcPanel={<QcAndReportPanel detail={detail} />}
              plansPanel={<PlanWorkbenchPanel />}
              batchPanel={
                <BatchPanel
                  templates={TEMPLATE_PRESETS}
                  onFinished={() => void refreshProjects()}
                  onOpenProject={(id) => {
                    if (!busy) switchProject(id);
                  }}
                />
              }
            />
          </PlayheadContext.Provider>
          {project && storyboard ? (
            <StoryboardEditor
              key={`${project.id}-${draft?.revision ?? project.revision}`}
              storyboard={storyboard}
              shot={shot}
              revision={draft?.revision ?? project.revision}
              dirty={!!draft}
              busy={!!busy || locked}
              conflict={conflict ?? observedConflict}
              validationIssue={validationIssue}
              onChange={(changed) =>
                setDrafts((current) => ({
                  ...current,
                  [project.id]: {
                    storyboard: changed,
                    revision: Object.hasOwn(current, project.id)
                      ? current[project.id]!.revision
                      : project.revision,
                  },
                }))
              }
              onSave={save}
              onReload={() =>
                void perform("载入最新分镜", async () => {
                  const latest = await api.project(project.id);
                  setSnapshot(latest);
                  clearDraft(project.id);
                  return `已载入 REV ${latest.project.revision}`;
                })
              }
              assets={project.assets}
              stillUrl={
                shotStill
                  ? mediaUrl(project.id, shotStill.relativePath, shotStill.sha256)
                  : undefined
              }
              onRenderStill={(shotId) =>
                void perform("渲染当前帧静帧", async () => {
                  const { artifact } = await api.renderStill(project.id, {
                    shotId,
                    frame: currentFrame(shotId),
                  });
                  setSnapshot((current) =>
                    current?.project.id === project.id &&
                    current.project.revision === project.revision
                      ? {
                          ...current,
                          project: {
                            ...current.project,
                            shotStills: { ...current.project.shotStills, [shotId]: artifact },
                          },
                        }
                      : current,
                  );
                  return `静帧已就绪 · ${shotId}${artifact.frame !== undefined ? ` · 第 ${artifact.frame} 帧` : ""}`;
                })
              }
              onRenderShot={(id) =>
                void perform("单镜预览渲染", async () => {
                  const { artifact } = await api.renderShot(project.id, id);
                  setLastShotRender({ projectId: project.id, artifact });
                  return artifact.cacheHit ? "单镜预览已就绪 · 缓存命中" : "单镜预览渲染完成";
                })
              }
              previewUrl={
                shotRender
                  ? mediaUrl(project.id, shotRender.relativePath, shotRender.sha256)
                  : undefined
              }
            />
          ) : (
            <aside className="panel inspector">
              <header className="panel-heading">
                <span className="surface-label">Inspector</span>
                <h2>分镜检查器</h2>
              </header>
              <p className="empty-inline">打开项目后可编辑主题、镜头和画面参数。</p>
            </aside>
          )}
        </div>
      </main>
      {dialog === "create" && (
        <CreateProjectDialog
          onClose={() => setDialog(undefined)}
          onCreated={(created) => {
            setProjects((current) => [
              created,
              ...(current ?? []).filter(({ id }) => id !== created.id),
            ]);
            switchProject(created.id);
            setDialog(undefined);
            void refreshProjects();
          }}
        />
      )}
      {dialog === "library" && (
        <ResourceLibraryModal
          projectId={project?.id}
          importDisabled={locked}
          onClose={() => setDialog(undefined)}
          onImported={({ project: updated, asset }) => {
            acceptProject(updated);
            refresh.current();
            setNotice({ text: `素材 ${asset.id} 已导入项目「${updated.name}」`, tone: "success" });
          }}
        />
      )}
      {dialog === "plugins" && plugins && (
        <PluginRegistryModal
          detail={plugins}
          onClose={() => setDialog(undefined)}
          onProbed={acceptPlugins}
          onSaved={(updated) => {
            acceptPlugins(updated);
            setDialog(undefined);
            setNotice({ text: "插件与资源配置已保存。", tone: "success" });
          }}
        />
      )}
    </div>
  );
}
