import { useEffect, useId, useRef, useState } from "react";
import type {
  Artifact,
  CheckResult,
  CreationProject,
  PlanTaskView,
  TaskAttempt,
} from "../../../platform/contracts/index.js";
import {
  ApiError,
  api,
  errorMessage,
  type PlatformArtifactDecisionInput,
  type PlatformCapabilitiesResponse,
  type PlatformPlanView,
  type PlatformProjectDetailResponse,
} from "../api.js";

const expectedAdapters = ["video", "modeling", "game-godot"];
const checkGroups = [
  { kind: "automatic", label: "Automatic" },
  { kind: "creative", label: "Creative Review" },
] as const;

function Badge({ value }: { value: string }) {
  return (
    <span className="plans-badge" data-status={value}>
      {value}
    </span>
  );
}

function Environment({ environment }: { environment?: PlatformCapabilitiesResponse }) {
  const adapters = [
    ...new Set([
      ...expectedAdapters,
      ...(environment?.adapters.map(({ adapterId }) => adapterId) ?? []),
    ]),
  ];
  return (
    <section className="plans-section" aria-label="Capabilities & Environment">
      <header className="plans-heading">
        <h3>Capabilities &amp; Environment</h3>
        <div className="plans-row plans-muted">
          <span>{environment?.claims.length ?? "—"} active resource claims</span>
          <span>{environment?.executorLeases.length ?? "—"} active executor leases</span>
        </div>
      </header>
      <div className="plans-probes">
        {adapters.map((id) => {
          const adapter = environment?.adapters.find(({ adapterId }) => adapterId === id);
          const status = environment
            ? adapter?.available
              ? "available"
              : "unavailable"
            : "unknown";
          return (
            <article className="plans-card" key={id}>
              <div className="plans-heading">
                <strong className="mono">{id}</strong> <Badge value={status} />
              </div>
              {environment && !adapter && <p className="plans-muted">No adapter probe returned.</p>}
              {adapter?.notes && <p className="plans-muted">{adapter.notes}</p>}
              {adapter?.tools.map((tool) => {
                const exportMismatch =
                  !tool.available &&
                  (tool.toolId === "godot-export-templates" ||
                    /export|template/i.test(tool.detail)) &&
                  (/mismatch|does not match|incompatible/i.test(tool.detail) ||
                    /^Expected template '.+', found \[[^\]]+\]/i.test(tool.detail));
                return (
                  <div className="plans-tool" key={tool.toolId}>
                    <div className="plans-heading">
                      <code>
                        {tool.toolId}
                        {tool.version && ` ${tool.version}`}
                      </code>
                      <Badge
                        value={
                          exportMismatch
                            ? "export version mismatch"
                            : tool.available
                              ? "available"
                              : "unavailable"
                        }
                      />
                    </div>
                    {tool.detail && <p className="plans-muted">{tool.detail}</p>}
                  </div>
                );
              })}
              {!!adapter?.capabilities.length && (
                <details>
                  <summary>{adapter.capabilities.length} capabilities</summary>
                  <ul>
                    {adapter.capabilities.map(({ capability, description }) => (
                      <li key={capability}>
                        <code>{capability}</code> · {description}
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </article>
          );
        })}
      </div>
    </section>
  );
}

function taskLayers(tasks: PlanTaskView[]) {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const depths = new Map<string, number>();
  const visiting = new Set<string>();
  function depth(id: string): number {
    const known = depths.get(id);
    if (known !== undefined) return known;
    const task = byId.get(id);
    if (!task || visiting.has(id)) return -1;
    visiting.add(id);
    let level = 0;
    for (const upstream of task.dependsOn) level = Math.max(level, depth(upstream) + 1);
    visiting.delete(id);
    depths.set(id, level);
    return level;
  }
  const layers: PlanTaskView[][] = [];
  for (const task of tasks) {
    const level = depth(task.id);
    const layer = layers[level] ?? [];
    layer.push(task);
    layers[level] = layer;
  }
  return layers;
}

function TaskGraph({
  view,
  disabled,
  onAction,
}: {
  view: PlatformPlanView;
  disabled: boolean;
  onAction: (action: () => Promise<unknown>) => void;
}) {
  const prefix = useId();
  const { plan, tasks, attempts } = view;
  const taskIds = new Set(tasks.map(({ id }) => id));
  const latestAttempts = new Map<string, TaskAttempt>();
  for (const attempt of attempts) {
    const previous = latestAttempts.get(attempt.taskId);
    if (!previous || attempt.startedAt > previous.startedAt)
      latestAttempts.set(attempt.taskId, attempt);
  }
  const canCancel = plan.status === "draft" || plan.status === "active" || plan.status === "paused";
  return (
    <section className="plans-section" aria-label="Plan Task Graph">
      <header className="plans-heading">
        <div>
          <h3>{plan.title}</h3>
          <div className="plans-row">
            <code>
              {plan.id} / Rev {plan.revision}
            </code>
            <Badge value={plan.status} />
          </div>
        </div>
        <div className="plans-row">
          <button
            type="button"
            className="button primary"
            disabled={disabled || (plan.status !== "draft" && plan.status !== "active")}
            onClick={() => onAction(() => api.platformStartPlan(plan.id))}
          >
            Start
          </button>
          <button
            type="button"
            className="button"
            disabled={disabled || !canCancel}
            onClick={() => onAction(() => api.platformCancelPlan(plan.id))}
          >
            Cancel Plan
          </button>
        </div>
      </header>
      {tasks.length === 0 && <p className="plans-muted">This plan has no tasks.</p>}
      <div className="plans-graph">
        {taskLayers(tasks).map((layer, depth) => (
          <div className="plans-layer" key={depth}>
            <h4>Layer {depth}</h4>
            <div className="plans-cards">
              {layer.map((task) => {
                const attempt = latestAttempts.get(task.id);
                const policy = task.executorPolicy;
                const executor = attempt?.executorId ?? policy.executorId;
                const adapter = attempt?.adapterId ?? policy.adapterId;
                return (
                  <article
                    className="plans-card plans-task"
                    key={task.id}
                    id={`${prefix}-${task.id}`}
                    tabIndex={-1}
                  >
                    <div className="plans-heading">
                      <strong>{task.title}</strong>
                      <div className="plans-row" aria-label="Lifecycle and readiness">
                        <Badge value={task.status} />
                        <Badge value={task.readiness} />
                      </div>
                    </div>
                    <code>
                      {task.id} · {task.capability}
                    </code>
                    {!!task.dependsOn.length && (
                      <p className="plans-dependencies" aria-label="Upstream dependencies">
                        <span aria-hidden="true">← </span>
                        {task.dependsOn.map((id, index) => (
                          <span key={id}>
                            {index > 0 && ", "}
                            {taskIds.has(id) ? (
                              <a href={`#${prefix}-${id}`}>{id}</a>
                            ) : (
                              <code>{id}</code>
                            )}
                          </span>
                        ))}
                      </p>
                    )}
                    <dl className="plans-fields">
                      <div>
                        <dt>Write claims</dt>
                        <dd>{task.writeClaims.join(", ") || "None"}</dd>
                      </div>
                      <div>
                        <dt>Attempts</dt>
                        <dd>
                          {task.attemptCount} / {task.budget.maxAttempts}
                        </dd>
                      </div>
                      <div>
                        <dt>Executor</dt>
                        <dd>
                          {executor ?? policy.mode}
                          {adapter && ` · ${adapter}`}
                        </dd>
                      </div>
                    </dl>
                    {task.lastError && <p className="plans-error">{task.lastError}</p>}
                    {(task.status === "queued" || task.status === "running") && (
                      <button
                        type="button"
                        className="button"
                        disabled={disabled}
                        onClick={() => onAction(() => api.platformCancelTask(plan.id, task.id))}
                      >
                        Cancel
                      </button>
                    )}
                    {(task.status === "failed" || task.status === "cancelled") && (
                      <button
                        type="button"
                        className="button"
                        disabled={disabled}
                        onClick={() => onAction(() => api.platformRetryTask(plan.id, task.id))}
                      >
                        Retry
                      </button>
                    )}
                  </article>
                );
              })}
            </div>
          </div>
        ))}
      </div>
    </section>
  );
}

function AttemptEvidence({ attempts, checks }: { attempts: TaskAttempt[]; checks: CheckResult[] }) {
  return (
    <section className="plans-section" aria-label="Attempts, Logs & Evidence">
      <h3>Attempts, Logs &amp; Evidence</h3>
      <div className="plans-cards">
        {attempts.map((attempt) => {
          const elapsed =
            Date.parse(attempt.finishedAt ?? new Date().toISOString()) -
            Date.parse(attempt.startedAt);
          return (
            <article className="plans-card" key={attempt.attemptId}>
              <div className="plans-heading">
                <strong>
                  {attempt.taskId} · Attempt {attempt.attemptNumber}
                </strong>
                <Badge value={attempt.status} />
              </div>
              <p className="plans-muted">
                {attempt.executorId}
                {attempt.adapterId && ` · ${attempt.adapterId}`} ·{" "}
                {Number.isFinite(elapsed)
                  ? `${(Math.max(0, elapsed) / 1000).toFixed(1)} s`
                  : "Duration unknown"}
              </p>
              {attempt.summary && <p>{attempt.summary}</p>}
              {attempt.error && <p className="plans-error">{attempt.error}</p>}
              {attempt.logPath && (
                <p className="plans-muted">
                  Log <code>{attempt.logPath}</code>
                </p>
              )}
            </article>
          );
        })}
      </div>
      {attempts.length === 0 && <p className="plans-muted">No attempts recorded.</p>}
      <div className="plans-cards">
        {checkGroups.map(({ kind, label }) => {
          const results = checks.filter((check) => check.kind === kind);
          return (
            <div className="plans-check-group" key={kind}>
              <h4>{label}</h4>
              {results.length === 0 && <p className="plans-muted">No checks recorded.</p>}
              {results.map((check) => (
                <article className="plans-card" key={check.id}>
                  <div className="plans-heading">
                    <strong>{check.checkerId}</strong>
                    <Badge value={check.verdict} />
                  </div>
                  <p>{check.summary}</p>
                  {!!check.evidence.length && (
                    <ul>
                      {check.evidence.map((item, index) => (
                        <li key={index}>
                          <strong>{item.label}</strong>
                          {item.detail && ` · ${item.detail}`}
                          {item.relativePath && <code>{item.relativePath}</code>}
                          {item.artifactId && <code>Artifact {item.artifactId}</code>}
                          {item.sha256 && <code>SHA-256 {item.sha256}</code>}
                        </li>
                      ))}
                    </ul>
                  )}
                </article>
              ))}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function ArtifactRow({
  artifact,
  deliverables,
  disabled,
  onDecision,
}: {
  artifact: Artifact;
  deliverables: CreationProject["deliverables"];
  disabled: boolean;
  onDecision: (id: string, input: PlatformArtifactDecisionInput) => void;
}) {
  const [deliverableId, setDeliverableId] = useState("");
  return (
    <tr>
      <td>
        <strong>{artifact.filename}</strong>
        <code>{artifact.id}</code>
      </td>
      <td>
        {artifact.kind}
        <code title={artifact.sha256}>{artifact.sha256.slice(0, 12)}</code>
      </td>
      <td>
        {artifact.sourceMode}
        <code>{artifact.producerTaskId ?? "—"}</code>
      </td>
      <td>
        <div className="plans-row">
          <Badge value={artifact.status} />
          {artifact.verified && <Badge value="verified" />}
        </div>
      </td>
      <td>
        {["candidate", "verified", "recorded", "conflict"].includes(artifact.status) && (
          <div className="plans-decision">
            {!!deliverables.length && (
              <select
                aria-label={`Deliverable for ${artifact.filename}`}
                value={deliverableId}
                disabled={disabled}
                onChange={(event) => setDeliverableId(event.target.value)}
              >
                <option value="">No deliverable binding</option>
                {deliverables.map(({ id, title }) => (
                  <option key={id} value={id}>
                    {title}
                  </option>
                ))}
              </select>
            )}
            <div className="plans-row">
              <button
                type="button"
                className="button"
                disabled={disabled}
                onClick={() =>
                  onDecision(artifact.id, {
                    decision: "accept",
                    deliverableId: deliverableId || undefined,
                    expectedPlanRevision: artifact.planRevision,
                  })
                }
              >
                Accept
              </button>
              <button
                type="button"
                className="button"
                disabled={disabled}
                onClick={() => onDecision(artifact.id, { decision: "reject" })}
              >
                Reject
              </button>
            </div>
          </div>
        )}
      </td>
    </tr>
  );
}

export function PlanWorkbenchPanel() {
  const [environment, setEnvironment] = useState<PlatformCapabilitiesResponse>();
  const [projects, setProjects] = useState<CreationProject[]>();
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [selectedPlanId, setSelectedPlanId] = useState("");
  const [snapshot, setSnapshot] = useState<PlatformProjectDetailResponse>();
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(false);
  const pendingAction = useRef(false);
  const [environmentError, setEnvironmentError] = useState("");
  const [projectsError, setProjectsError] = useState("");
  const [detailError, setDetailError] = useState("");
  const [actionError, setActionError] = useState("");
  const projectId = projects?.find(({ id }) => id === selectedProjectId)?.id ?? projects?.[0]?.id;
  const detail = snapshot?.project.id === projectId ? snapshot : undefined;
  const view =
    detail?.plans.find(({ plan }) => plan.id === selectedPlanId) ??
    detail?.plans.find(({ plan }) => plan.id === detail.project.activePlanId) ??
    detail?.plans[0];

  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh restarts polling immediately.
  useEffect(() => {
    if (busy) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function loadEnvironment() {
      try {
        const result = await api.platformCapabilities(controller.signal);
        if (!controller.signal.aborted) {
          setEnvironment(result);
          setEnvironmentError("");
        }
      } catch (error) {
        if (!controller.signal.aborted) setEnvironmentError(`Environment · ${errorMessage(error)}`);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(loadEnvironment, 15_000);
      }
    }
    void loadEnvironment();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [busy, refresh]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh reloads the project list.
  useEffect(() => {
    const controller = new AbortController();
    api
      .platformProjects(controller.signal)
      .then(({ projects }) => {
        if (controller.signal.aborted) return;
        setProjects(projects);
        setProjectsError("");
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setProjectsError(`Projects · ${errorMessage(error)}`);
      });
    return () => controller.abort();
  }, [refresh]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: Refresh restarts polling immediately.
  useEffect(() => {
    if (!projectId || busy) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function loadProject(id: string) {
      try {
        const result = await api.platformProjectDetail(id, controller.signal);
        if (!controller.signal.aborted) {
          setSnapshot(result);
          setDetailError("");
        }
      } catch (error) {
        if (!controller.signal.aborted) setDetailError(`Project detail · ${errorMessage(error)}`);
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(() => void loadProject(id), 3_000);
      }
    }
    void loadProject(projectId);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [projectId, busy, refresh]);

  async function runAction(action: () => Promise<unknown>) {
    if (pendingAction.current) return;
    pendingAction.current = true;
    setBusy(true);
    setActionError("");
    try {
      await action();
    } catch (error) {
      const message = errorMessage(error);
      setActionError(
        error instanceof ApiError && error.status === 409
          ? `Conflict (409) · ${message}. Project state will refresh.`
          : message,
      );
    } finally {
      pendingAction.current = false;
      setRefresh((current) => current + 1);
      setBusy(false);
    }
  }

  return (
    <section className="plan-workbench" aria-label="Plan Workbench" aria-busy={busy}>
      <header className="plans-heading">
        <h2>Plan Workbench</h2>
        <button
          type="button"
          className="button"
          disabled={busy}
          onClick={() => {
            setActionError("");
            setRefresh((current) => current + 1);
          }}
        >
          Refresh
        </button>
      </header>
      {[environmentError, projectsError, detailError, actionError]
        .filter(Boolean)
        .map((message) => (
          <p className="notice error" role="alert" key={message}>
            {message}
          </p>
        ))}
      <Environment environment={environment} />
      <section className="plans-section" aria-label="Creation Project">
        <div className="plans-heading">
          <h3>Creation Project</h3>
          {!!projects?.length && (
            <select
              aria-label="Creation Project"
              value={projectId ?? ""}
              disabled={busy}
              onChange={(event) => {
                setSelectedProjectId(event.target.value);
                setSelectedPlanId("");
                setSnapshot(undefined);
                setActionError("");
                setDetailError("");
              }}
            >
              {projects.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name} · {id}
                </option>
              ))}
            </select>
          )}
        </div>
        {projects?.length === 0 && (
          <p className="plans-muted">
            No creation projects yet. Ask an external Agent to create a project with the MCP tool{" "}
            <code>creation_project</code> and submit a plan with <code>plan_manage</code>. Then
            select Refresh.
          </p>
        )}
        {!projects && !projectsError && (
          <p className="plans-muted" role="status">
            Loading creation projects…
          </p>
        )}
        {projectId && !detail && !detailError && (
          <p className="plans-muted" role="status">
            Loading project details…
          </p>
        )}
        {detail && (
          <>
            <div className="plans-row">
              <code>Rev {detail.project.revision}</code>
              {detail.project.workspaceKinds.map((kind) => (
                <Badge key={kind} value={kind} />
              ))}
            </div>
            <p>{detail.project.goal}</p>
            <h4>Deliverables</h4>
            {detail.project.deliverables.length ? (
              <ul className="plans-deliverables">
                {detail.project.deliverables.map((item) => (
                  <li key={item.id}>
                    <strong>{item.title}</strong> <span className="plans-muted">· {item.kind}</span>
                    <code>{item.selectedArtifactId ?? "Unbound"}</code>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="plans-muted">No deliverables defined.</p>
            )}
          </>
        )}
      </section>
      {detail && (
        <>
          {detail.plans.length > 1 && (
            <label className="plans-heading plans-selector">
              Plan
              <select
                value={view?.plan.id ?? ""}
                disabled={busy}
                onChange={(event) => setSelectedPlanId(event.target.value)}
              >
                {detail.plans.map(({ plan }) => (
                  <option key={plan.id} value={plan.id}>
                    {plan.title} · {plan.id}
                  </option>
                ))}
              </select>
            </label>
          )}
          {view ? (
            <TaskGraph view={view} disabled={busy} onAction={(action) => void runAction(action)} />
          ) : (
            <p className="plans-muted">No plans submitted for this project.</p>
          )}
          <AttemptEvidence
            attempts={view?.attempts ?? []}
            checks={detail.checks.filter(
              ({ planId }) => planId === undefined || planId === view?.plan.id,
            )}
          />
          <section className="plans-section" aria-label="Immutable Artifacts">
            <h3>Immutable Artifacts</h3>
            {detail.artifacts.length ? (
              <div className="plans-table-scroll">
                <table>
                  <thead>
                    <tr>
                      <th scope="col">File / ID</th>
                      <th scope="col">Kind / SHA-256</th>
                      <th scope="col">Source / Task</th>
                      <th scope="col">Status</th>
                      <th scope="col">Decision</th>
                    </tr>
                  </thead>
                  <tbody>
                    {detail.artifacts.map((artifact) => (
                      <ArtifactRow
                        key={artifact.id}
                        artifact={artifact}
                        deliverables={detail.project.deliverables}
                        disabled={busy}
                        onDecision={(id, input) =>
                          void runAction(() => api.platformArtifactDecision(id, input))
                        }
                      />
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="plans-muted">No artifacts registered.</p>
            )}
          </section>
        </>
      )}
    </section>
  );
}
