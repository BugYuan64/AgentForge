# VideoCreator Platform Architecture

VideoCreator is a multi-domain external-agent creative orchestration platform for video, 3D modeling, and Godot 4.x games. External agents define the brief and review deliverables. The platform executes a versioned task DAG and records artifacts and evidence.

## Module boundaries

| Layer | Responsibility |
| --- | --- |
| `host/` | Composition root and modular MCP surface (`host/mcp/`). Composes domain tool registrars (`catalogTools`, `projectTools`, `resourceTools`, `authoringTools`, `renderAndReviewTools`, `workerDispatchTools`), resource bindings, and `PlatformRuntime` behind `createVideoMcpServer`. |
| `platform/` | Universal kernel for project and task contracts, domain-agnostic configuration/environment (`platform/config/`), worker resilience & isolation primitives (`platform/workers/`), SQLite state, scheduling, artifact and check registries, and transport bindings. It resolves domain behavior through adapter interfaces. |
| `adapters/` | Unidirectional domain integrations for `video`, `modeling`, and `game`. Adapters implement the platform contracts and call their domain runtimes. Host entry points compose adapters with the kernel. |
| `video/` | Existing VideoCreator engine for Remotion rendering, media, workspace management, QC, and headless CLI/MCP entry shims (`video/mcp/server.ts` re-exports `host/mcp/server.ts`). The video adapter reuses it to preserve compatibility. |

## Engineering invariants

1. **SQLite and execution leases.** `control-plane.sqlite` is the source of truth for control-plane state. Each data root has a singleton coordinator lease with `ownerId`, PID, hostname, heartbeat, and expiration. A coordinator can take over a local lease whose PID is dead. A `BEGIN IMMEDIATE` transaction acquires resource claims and executor quota atomically. A busy claim or saturated executor returns immediately without leaving partial claims. SQLite contention follows the database busy timeout.
2. **MCP surfaces and worker runtime.** `control` provides `platform_capabilities`, `creation_project`, `plan_manage`, `run_control`, `artifact_manage`, and `patch_submit`, plus `videocreator://platform-capabilities` and `videocreator://plan-templates`. Linked `direct` operations record immutable outputs and advance `CreationProject.revision`. The `worker` toolset scopes access to an assigned attempt, its contract, allowed inputs, staging, and submission. The host selects the surface with `--toolset`.
3. **Platform-derived write claims and fencing.** `AdapterRegistry.deriveRequiredWriteClaims` and `DagScheduler` derive mandatory workspace, shot, and scene write claims. Workspace keys use `workspace:<kind>:<projectId>:<workspaceId>`. Caller-supplied claims can supplement the platform-derived claims. `PlatformStore.assertAttemptLeaseHeld` fences commits in SQLite, and standalone `patch_submit` acquires cross-process SQLite workspace write locks. Structured patches carry `baseRevision`, and a stale revision yields `revision_conflict`.
4. **Verify candidates before swapping workspaces.** During plan execution, adapters and workers write only to staging. Video showcase and still attachments use isolated shadow workspaces. The coordinator checks artifacts, then applies patch batches for `video`, `modeling`, `game`, and `custom` to isolated candidates under `workspace-candidates/<commitId>/`. Workspace-level checkers run against `workspaceRootOverride` before any formal workspace directory is touched. Only after checks and SQLite fencing succeed does the coordinator atomically swap the candidate directories into place. `workspace_commits` records pending, committed, and rolled-back batches. `recoverPendingWorkspaceCommits` handles recovery from interrupted commits.
5. **Replanning and acceptance.** Task lifecycle persists in SQLite, and the scheduler derives `blocked` readiness from upstream task state. A plan that cannot progress because tasks have failed or are blocked enters recoverable `stalled` status. `append_tasks` extends the DAG and `replace_pending` revises unfinished work while preserving successful tasks. `replacePendingPlan` atomically marks unaccepted outputs from invalidated tasks `superseded`. Late outputs from superseded attempts are also ineligible for acceptance. Acceptance rechecks `planRevision` and `inputArtifactHashes` against current plan, task, and artifact state.
6. **Godot verification.** The audit verified headless checks for import, GDScript parsing, and logic using the Dummy renderer. It also verified graphical context diagnostics and version-matched export preflight. Live graphical rendering requires an installed Godot 4.x binary and a real graphics session. Display or graphics driver initialization failures yield `unavailable`. Scene or script runtime errors yield `failed`. A live `--export-release` run requires the installed binary and exactly matching export templates.
7. **Automated dependency boundary.** `tests-ts/unit/platform_boundary.test.ts` guards against dependencies from `platform/` to `video/` so the kernel can host other domains independently.
8. **Capability resource sets.** The kernel keeps tool and MCP categories as low-level dependencies, then groups interchangeable providers under capability contracts in `ResourceSetRegistry`. A task can request a resource set, provider, required features, preferred providers, and fallback behavior. Selection filters by adapter availability, declared capability, workspace kind, required tool probes, and required features; it writes the chosen provider and reasons to the task attempt and `task.scheduled` event. `platform_capabilities` and `videocreator://platform-capabilities` expose resource sets and per-provider availability. The initial set is `modeling.generate_model` with `builtin-procedural`, `blender-bpy`, and `sculta-parametric` providers; legacy `adapterId` routing remains supported.

## Capability sets

Resource sets are selected by capability rather than by tool category alone. Each set identifies one contract and one or more interchangeable providers. The default built-ins cover:

- `modeling.generate_model` for GLB generation: `builtin-procedural`, `blender-bpy`, and `sculta-parametric`.
- Video clip, image, composition, and final-render sets with FFmpeg and Remotion providers.
- Godot scaffold, asset import, script authoring, headless check, graphical capture, and export sets.

A plan task may set `resourceSetId`, `providerId`, `requiredFeatures`, `preferredProviders`, and `allowFallback`. The scheduler filters providers by declared capability, workspace kind, adapter availability, required tools, and features. It records the chosen provider and reasons in the task attempt and `task.scheduled` event. `platform_capabilities` lists sets with provider tool availability so an Agent can inspect candidates before creating a plan.

## Coordinator and worker execution

- For MCP, `run_control({ action: "start" })` launches or reuses the detached coordinator in `adapters/daemon.ts` by default. It returns after confirming an active lease in SQLite `coordinator_leases`, so a short-lived MCP host can exit after the coordinator is ready. The daemon exits when idle.
- The default worker runtime, `createCliWorkerExecutor`, validates `submission.json` and terminates worker process trees on abort. `cancelTask` and `cancelPlan` use persisted `workerPid` and `ownerHostname` to terminate same-host worker process trees directly. Heartbeat polling carries cancellation as a fallback, including across hosts. If a cross-host worker cannot be reached through polling, lease expiry is the fallback.
- **Worker resilience & environment isolation.** `platform/workers/circuitBreaker.ts` (`WorkerCircuitBreaker`) classifies upstream HTTP 403 / 429 / auth-block failures and trips immediately to skip blind retries and switch to `fallbackExecutorId`; `preflight_check({ targets, probeMode: "live" })` optionally runs a bounded read-only CLI handshake to detect upstream blocks before batch dispatch. `sanitizeWorkerEnv` strips sensitive host secret env vars (`*_API_KEY`, `*_TOKEN`, `*_SECRET`, etc.) by default across CLI workers and external MCP subprocesses unless explicitly forwarded via per-executor or per-plugin `passEnv`.
- **Dual-store convergence & shared config.** `platform/config/` (`PlatformConfigContext`, `loadProjectEnv`, `runEnvChecks`) holds domain-agnostic configuration and runtime context so `adapters/` no longer leak into `video/` for config state. Legacy `ControlPlaneStore` pipeline events mirror into `PlatformStore` (`platform_events`, `legacy_video.*`) via `attachPlatformMirror`.
- Codex runs in an isolated, ephemeral session with the dedicated `videocreator_worker` MCP key to avoid collisions with user `config.toml`. It disables unrelated user MCP servers and explicitly approves only `worker_get_task_contract`, `worker_read_input_artifact`, `worker_stage_output`, and `worker_submit_result` on that server. Claude runs with `--strict-mcp-config`, `--tools ""`, and `--permission-mode dontAsk`. Its `--allowedTools` list contains only those same four tools with the `mcp__videocreator__` prefix.
- `platform_capabilities` reports `enforced: ["timeoutSec", "maxAttempts", "maxOutputBytes"]` and `advisory: ["maxMemoryMb"]`. `maxMemoryMb` is reserved for future OS enforcement and remains advisory in v1.

## Artifact verification lifecycle

The content-addressable store (CAS) keeps payloads under `artifacts/cas/<aa>/<sha256>`, where `aa` is the first two hex digits of the digest. Input staging uses copy-on-write clones or ordinary copies to protect CAS blobs from writes.

| Status | Meaning |
| --- | --- |
| `staged` | Output is in attempt staging pending coordinator processing. |
| `candidate` | Submitted output awaits verification. |
| `verified` | Planned output cleared verification and carries `verified: true`. |
| `recorded` | A linked direct operation recorded the output with `sourceMode: "direct"` and `verified: false`. Acceptance is a separate state. |
| `conflict` | A workspace patch conflicted. The CAS output is preserved so the patch can be rebased without recreating the payload. |
| `accepted` | The artifact has been approved as a deliverable. |
| `rejected` | The artifact failed verification or was declined during review. |
| `superseded` | The producing work was invalidated and the artifact is ineligible for acceptance. |

A cross-domain plan can run `modeling.generate_glb`, then fan out the same immutable GLB to `video.import_model_showcase` and `game.godot.import_asset`. Each branch stages a copy, uses its own workspace, and produces its own deliverables and check evidence.

### Capability selection example

A task selects a modeling provider by requesting `resourceSetId: "modeling.generate_model"` and optional `requiredFeatures` such as `"organic"` or `"hard_surface"`. The selected `providerId` and concise selection reasons appear in the attempt and scheduled event. If `allowFallback` is false, the requested provider must be eligible and available; otherwise the scheduler records a selection failure instead of silently choosing another provider. A provider's required tool probe must be available before it can be selected.
