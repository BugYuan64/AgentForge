# AgentForge / VideoCreator 项目当前架构与功能实现文档

> 本文档基于仓库当前源码实况整理，完整记录 **AgentForge（VideoCreator）** 的系统定位、分层架构、模块边界、6 个 MCP Server 与独立 CLI 接口、平台通用内核、三大独立领域实现、四角色与安全治理体系，以及当前已知的架构演进债。
>
> **技术栈基线**：Node.js `>= 22.0.0`（内置 `node:sqlite`）、TypeScript 5.9、Biome 2.6、Vitest 5.1、MCP SDK 1.32、Zod 3.25、Remotion 4.0.549、React 19、Three.js 0.187、Playwright-core 1.66。

---

## 1. 定位与核心设计原则

**AgentForge / VideoCreator** 是一个**面向外部 AI Agent 的无头多领域创意编排平台（Headless Multi-Domain External-Agent Creative Orchestration Platform）**，覆盖四大创作能力面：**程序化代码视频（Video-Code）与扩散视频（Video-Diffusion）**、**精排与扩散图像（Image）**、**3D 建模与棚拍展示（Modeling）**、**Godot 4.x / GDScript 游戏开发（Game）**。

系统遵循六条核心工程原则：

1. **无内置大脑（External-Brain Only）**：平台不包含内置 LLM 对话大脑，全部规划、决策与终审由外部主脑 Agent（Antigravity / Claude Code / Codex / Cursor 等）经低 Token MCP 或 0-Token CLI 驱动。
2. **三域独立 + 零依赖内核**：`platform/`（`@agentforge/core`）与 `gateway/`（`@agentforge/gateway`）零领域依赖；`domains/media`、`domains/modeling`、`domains/game` 相互完全隔离，跨领域资产流转只通过不可变 CAS 产物或 SHA-256 校验的 `agentforge.handoff.v1` 交接包完成。
3. **风格中立与双入口提示词工程**：不预设强制视觉皮肤（已下线独立 `promptPacks` 池与 `stylePackId`，内置风格仅以 `domains/media/skills/styles/` 下的 `"style"` 标签 Skill 按需调用）；提供跨四领域的 6 维提示词方法论、双入口模式（`ideation_then_refine` / `direct_refine`）、Phase-1 显式 `recommendedTheme` / `themeOverrides` 透传、`compile_storyboard` 双轨分流（`video_code` vs `video_diffusion`）与防膨胀跨引擎 `executionTokens`。
4. **领域优先治理与 Option B 审批锁**：所有外部工具、扩散模型、伴生 MCP、技能与 Worker 均受 `enabled: boolean` 门控；未经用户显式确认禁止开启/变更启用状态，每次获批变更记录到 `registry-audit.jsonl`。
5. **用户工作目录强隔离（`projectDir` Repo Guard）**：所有创建项目、缓存与成品输出强制落在平台仓库之外的用户绝对目录，拒绝符号链接逃逸与仓内写入。
6. **沙箱零越权 + 写渲分离 + 双闭环验收**：Worker 默认 Zero-MCP 沙箱隔离；多路并发编码与单路 GPU 串行终渲通过跨进程文件锁隔离；以确定性门禁（静态校验/像素日志/QC）+ 独立多模态视觉终审双闭环保障交付质量。

---

## 2. 总体分层架构与模块依赖边界

### 2.1 分层架构总览

```mermaid
flowchart TB
    Brain["External AI Brain (Antigravity / Claude Code / Codex / Cursor)"]

    subgraph Entry["接入与路由层 (Entry Surfaces)"]
        GW["gateway/ · @agentforge/gateway<br/>极薄 4 工具 MCP 路由 (~620 tok)"]
        CTRL["adapters/controlMcp.ts<br/>跨领域控制面 MCP (8 工具 / 3 资源)"]
        DCLI["独立 0-Token Domain CLIs<br/>vc:media / vc:modeling / vc:game"]
    end

    subgraph Kernel["平台通用内核 (platform/ · @agentforge/core · 零领域依赖)"]
        KCORE["core/<br/>PlatformStore (17 SQLite 表) · CAS 产物库<br/>handoff.v1 · WorkspaceRegistry · projectRoots"]
        KORCH["orchestration/<br/>DagScheduler · Coordinator · ResourceSetRegistry<br/>WorkflowNodeRegistry (22 节点) · 10 DAG 模板"]
        KPROMPT["prompt/ & skills/<br/>6 维门禁 · executionTokens · Linter<br/>内置 Skill 发现与受控分发"]
        KWORK["workers/ & config/<br/>Zero-MCP 隔离 · SingleInstanceSlotLock<br/>跨进程 RenderLock · CircuitBreaker · 审计"]
        KMCP["mcp/<br/>controlTools · workerTools (4 工具) · companionClient · errorEnvelope"]
    end

    subgraph Domains["三大独立领域子项目 (相互零源码依赖)"]
        MEDIA["domains/media/<br/>Media MCP (15 工具 / 5 资源)<br/>shared · image · video-code · video-diffusion"]
        MODEL["domains/modeling/<br/>Modeling MCP (11 工具)<br/>procedural · Blender 5.3 · sculta-mcp · PBR"]
        GAME["domains/game/<br/>Game MCP (10 工具)<br/>GameEngineRegistry · Godot 4.x · Headless/Visual Check"]
    end

    subgraph External["外部执行器与资源生态 (受 enabled 门控 + 外部进程隔离)"]
        ROLES["角色执行器池<br/>Director (单实例) · Visual Reviewer (单实例多模态)<br/>并行 Coder Workers (agy-cli / codex-cli / claude-cli)"]
        TOOLS["外部工具与服务<br/>FFmpeg · Chromium · Blender 5.3 · Sculta MCP · Godot 4<br/>TTS/ASR · Image/Video Providers · ComfyUI MCP · Kling CLI"]
    end

    Brain --> GW
    Brain --> CTRL
    Brain --> DCLI
    GW -.懒加载/热复用子进程.-> MEDIA
    GW -.懒加载/热复用子进程.-> MODEL
    GW -.懒加载/热复用子进程.-> GAME
    GW -.懒加载/热复用子进程.-> CTRL
    CTRL --> KORCH
    CTRL --> KCORE
    MEDIA --> Kernel
    MODEL --> Kernel
    GAME --> Kernel
    DCLI --> Domains
    KORCH --> ROLES
    Domains --> TOOLS
    MEDIA -.handoff.v1 / CAS.-> MODEL
    MODEL -.handoff.v1 / CAS.-> GAME
```

### 2.2 NPM Workspaces 与目录职责

仓库根 [package.json](../package.json) 声明了 5 个 npm workspace，配合 `adapters/`、`host/`、`examples/` 组成完整工程：

| 目录 / 包名 | 职责定位 | 关键依赖与约束 |
| --- | --- | --- |
| `platform/` (`@agentforge/core`) | 零领域依赖的平台微内核：SQLite 控制面、CAS、DAG 调度、工作区原子提交、提示词方法论、**单源 v3 注册表内核**（`registryKernel.ts`）、**Layer-1 `RoleExecutorPlugin` + 统一运行器 `runRoleExecutor`**、**Layer-2A `ToolDriverPlugin` 契约与核心驱动（`ffmpeg` / `ffprobe` / `chromium`）**、**Layer-2B `CapabilityProviderPlugin` 契约**、Worker 沙箱/锁/审计、控制面与 Worker MCP 原语 | 严禁引用 `domains/*`、`adapters/`、`presets/`、`video/`、`studio/` 或 `StoryboardSchema` |
| `gateway/` (`@agentforge/gateway`) | 极薄 4 工具 MCP 路由器；懒启动并保活 4 个子 MCP，原生透传内联 PNG `ImageContent` | 零导入 `domains/*`、`host/`、`adapters/` |
| `adapters/` | 跨领域组装层：`createDefaultPlatformRuntime`、独立控制面 MCP（`controlMcp.ts`）及后台脱离式协调守护进程（`daemon.ts`） | 将三域适配器与五大对称提供者注册表装配到 `PlatformRuntime` |
| `domains/media/` (`@agentforge/media`) | 独立音视频与生图工作室，含 `shared/`（含非破坏性剪辑 `mediaEdit.ts`）、`image/`（`ImageProviderRegistry`）、`video-code/`、`video-diffusion/`、`drivers/`（`asr-whisper`/`imagemagick`/`sox`）、预设库与 16 个领域 Skill（`skills/builtin/` 13 个 + `skills/styles/` 3 个按需风格 Skill） | 承载 Remotion / Playwright / FFmpeg 依赖；不导入 `modeling`/`game`，且严禁硬编码跨领域工具路径 |
| `domains/modeling/` (`@agentforge/modeling`) | 独立 3D 建模与棚拍工作室，含程序化建模、Layer-2A `blender-3d`/`sculta-mcp` 驱动、Python AST 主检 + TS 兜底的统一 Blender 5.3 脚本校验、外置进程 `sculta-mcp`、`assetPacks` 预设解析、PBR 嵌入与 2 个领域 Skill | 零依赖 `media`/`game`；严格外部进程隔离 GPL `sculta-mcp` |
| `domains/game/` (`@agentforge/game`) | 独立游戏工作室，含 `GameEngineRegistry`、Layer-2A `godot`/`godot-export-templates` 驱动、Godot 4.x 工作区驱动、四级验证与 `game-godot-4` Skill | 零依赖 `media`/`modeling`；单工作区单引擎锁定 |
| `host/` | 跨领域平台资产：`host/roles/`（平台级专家角色章程）与 `host/skills/`（3 个跨领域总控与视觉审片技能） | 默认纳入内置技能发现 |
| `examples/style-packs/` | 可选方法论参考目录（`cinematic-motion/` 动作宏与 `static-visual/` 静图布局规范；原 `style-packs/` JSON 与 `skills/` 示例已并入 `domains/media/skills/styles/`） | **默认不自动加载**，仅在显式启用相应编译轨道时按需引用 |

### 2.3 自动化依赖边界守卫

[platform_boundary.test.ts](../tests-ts/unit/platform_boundary.test.ts) 在 CI/单测中自动强制执行以下红线：

- `platform/` 中去注释后的所有源码不得出现对 `video/`、`studio/`、`presets/`、`adapters/`、`domains/` 的路径/引用或 `StoryboardSchema`。
- `platform/` 中禁止使用 `fs.linkSync` / `fs.promises.link`（防止硬链接污染不可变 CAS 产物）。
- `domains/media/src`、`domains/modeling/src`、`domains/game/src` 三者之间严禁相互静态导入，且 `domains/media/src` 严禁硬编码 `domains/modeling/tools/*` 或 `domains/game/tools/*` 字符串路径（须经 `ToolDriverRegistry` 解耦调用）。
- `gateway/src` 严禁静态导入 `domains/`、`host/`、`adapters/`。
- `adapters/` 严禁反向导入 `domains/media/src/shared/pluginRegistry` 或 `contracts/plugins`。
- 历史单体目录 `host/mcp`、`domains/media/src/video-code/mcp` 以及已彻底剥离的 `platform/config/magpieSync.ts` / `gateway/src/syncMagpieCli.ts` 必须保持移除状态。

---

## 3. 入口接入面：6 个 MCP Server 与独立 CLI 体系

按 Server 分别计数，**6 个 MCP Server 共注册 52 个唯一工具与 11 个 `videocreator://*` 资源**。

### 3.1 6 个 MCP Server 拓扑总表

| MCP Server | 启动命令 / 入口 | 工具数 | 资源数 | 职责与特性 |
| --- | --- | ---: | ---: | --- |
| **`agentforge-gateway`** | `npm run mcp:gateway` ([gateway/src/server.ts](../gateway/src/server.ts)) | **4** | 0（代理全部子域资源） | 推荐唯一全局挂载（~620 tok）；懒启动 `media`/`modeling`/`game`/`control`，10 分钟空闲 TTL 自动回收，支持内联 PNG 直出与受禁用门控的进程内直读 Skill |
| **`agentforge-control`** | `npm run mcp:control` ([adapters/controlMcp.ts](../adapters/controlMcp.ts)) | **8** | **3** | 跨领域 DAG 计划、创作项目、脱离式守护运行、CAS 产物验收、工作区乐观锁补丁、Director/Visual Reviewer 平台调度与预检 |
| **`agentforge-worker`** | [platform/mcp/workerCli.ts](../platform/mcp/workerCli.ts) | **4** | 0 | 任务级受限 Worker MCP，启动时硬绑定 `{project, plan, task, attempt, stagingDir, allowedInputs}`，杜绝越权读写 |
| **`agentforge-media`** | `npm run mcp:media` ([domains/media/src/mcp/server.ts](../domains/media/src/mcp/server.ts)) | **15** | **4** | 图像、程序化视频、扩散视频、音频与字幕、用户素材非破坏性剪辑、参考图对照、预览/终渲、独立 QC/审片与媒体域 Worker 编排；常驻保活 Remotion 内存 Bundle |
| **`agentforge-modeling`** | `npm run mcp:modeling` ([domains/modeling/src/mcp/server.ts](../domains/modeling/src/mcp/server.ts)) | **11** | **2** | 程序化/Blender/Sculta GLB 建模、PBR 材质嵌入、Blender 5.3 脚本验证、并行 3D 场景编码、Cycles/EEVEE 棚拍与 `modeling_project` 作业/报告/清理生命周期 |
| **`agentforge-game`** | `npm run mcp:game` ([domains/game/src/mcp/server.ts](../domains/game/src/mcp/server.ts)) | **10** | **2** | Godot 4.x 脚手架、经 GDScript 沙箱校验的原子化补丁、多资产导入、无头与图形验证、可玩切片门控、`godot_export` 打包、交付报告、安全清理与跨领域交接 |

### 3.2 各 Server 工具与资源清单

- **Gateway（4 工具）**：
  - `domain_discover`（`list | inspect | evict`）
  - `domain_call`（路由 `media | modeling | game | control`，自动透传 `projectDir` 与 PNG）
  - `domain_resource`（列出或读取子域 `videocreator://*` 资源）
  - `domain_skill`（进程内直接列出/读取内置 `SKILL.md` 及 `references/`、`styles/`，不拉起子进程）
- **Control Plane（8 工具 + 3 资源）**：
  - 工具：`platform_capabilities`、`creation_project`（`create|get|list|update_deliverables`）、`plan_manage`（14 动作，含 `resolve_gate`、`list_workflow_nodes`、`configure_workflow_nodes`、`dispatch_director`、`import_plan_draft`）、`run_control`（8 动作，含 `start|tick|run_until_settled|status|cancel_plan|cancel_task|recover|dispatch_visual_review`）、`artifact_manage`（7 动作：`list|get|inspect|accept|reject|record_review|register_direct`）、`patch_submit`、`get_server_info`（含源码指纹漂移检测）、`preflight_check`（`fast | live`）
  - 资源：`videocreator://platform-capabilities`、`videocreator://workflow-nodes`、`videocreator://plan-templates`
- **Scoped Worker（4 工具）**：
  - `worker_get_task_contract`、`worker_read_input_artifact`（SHA-256 与 pinned hash 校验，默认 512 KiB 上限）、`worker_stage_output`、`worker_submit_result`
- **Media Studio（15 工具 + 4 资源）**：
  - 工具：`media_env`、`media_catalog`、`media_project`、`media_ideation`（含 `dispatch_director`）、`prompt_manage`、`storyboard_manage`、`shot_code`、`asset_manage`（含非破坏性 `trim_video|crop_image|slice_audio|extract_frame`）、`audio_manage`（含 `transcribe_asr`）、`reference_manage`、`web_capture`、`media_produce`、`render_media`、`qc_and_report`（含 `visual_review`）、`worker_and_handoff`
  - 资源：`videocreator://skills`、`videocreator://asset-packs`、`videocreator://resource-library`、`videocreator://tts-voices`
- **Modeling Studio（11 工具 + 2 资源）**：
  - 工具：`modeling_env`、`modeling_catalog`、`modeling_ideation`（含 `dispatch_director`）、`modeling_prompt`、`generate_glb`、`sculta_session`（`list_tools|eval|inspect|export|tx`）、`apply_material`、`inspect_glb`（`glb|verify_blender_script|visual_review`）、`render_studio_still`（`still|author_scene|author_batch|render_scene`）、`modeling_project`（`init|status|job_list|job_status|job_cancel|approve_draft|build_report|show_report|cleanup|clear_cache`）、`handoff_bundle`
  - 资源：`videocreator://skills`、`videocreator://modeling-presets`
- **Game Studio（10 工具 + 2 资源）**
  - `game_env`、`game_skills`、`game_ideation`（含 `dispatch_director`）、`game_prompt`、`godot_scaffold`、`godot_author`、`godot_import_asset`、`godot_verify`（`workspace_lint|headless_check|visual_capture|capture_sheet|batch_check|export_readiness|visual_review|approve_slice|list_jobs|job_status|cancel_job`）、`godot_export`（`export_preset_upsert|export_release|export_debug|build_report|show_report|cleanup`）、`handoff_bundle`
  - 资源：`videocreator://skills`、`videocreator://game-capabilities`

### 3.3 独立 CLI 工具面

| 命令 | 入口文件 | 功能说明 |
| --- | --- | --- |
| `npm run vc:media --` | [domains/media/src/cli.ts](../domains/media/src/cli.ts) | 与 Media MCP 15 工具 1:1 JSON 对等（0 全局 MCP Token） |
| `npm run vc:modeling --` | [domains/modeling/src/cli.ts](../domains/modeling/src/cli.ts) | 与 Modeling MCP 11 工具 1:1 JSON 对等 |
| `npm run vc:game --` | [domains/game/src/cli.ts](../domains/game/src/cli.ts) | 与 Game MCP 10 工具 1:1 JSON 对等 |
| `npm run doctor` | [domains/media/src/video-code/cli.ts](../domains/media/src/video-code/cli.ts) | 环境依赖体检（Node >=22、FFmpeg、FFprobe、Chromium、SQLite 及可选 CLI） |
| `npm run validate:presets` | [domains/media/src/shared/resourceValidator.ts](../domains/media/src/shared/resourceValidator.ts) | 6 道资源入库门禁（许可/安全/路径/语法/工艺元数据/去重同步） |
| `npm run benchmark` | [domains/media/src/video-code/eval/runner.ts](../domains/media/src/video-code/eval/runner.ts) | 6 类场景 × 4 种编排模式的基准回归评估 |

---

## 4. 平台通用内核（`platform/`）核心功能实现

### 4.1 状态存储、不可变产物与原子工作区（`platform/core/`）

- **`PlatformStore`**（[store.ts](../platform/core/store.ts)）：基于 Node 内置 `node:sqlite`，数据落盘 `<dataRoot>/control-plane.sqlite`（WAL 模式、`foreign_keys = ON`、`busy_timeout = 5000ms`），维护 **17 张表**：`creation_projects`、`plans`、`plan_revisions`、`tasks`、`task_dependencies`、`task_attempts`、`workspace_commits`、`artifacts`、`resource_claims`、`executor_leases`、`coordinator_leases`、`check_results`、`platform_events`、`plan_templates`、`prompt_specs`、`prompt_spec_revisions`、`proposal_bundles`。支持嵌套事务、提交后事件发布与乐观锁（`PlatformRevisionConflictError`）。
- **`ArtifactRegistry`（CAS 产物库）**（[artifactRegistry.ts](../platform/core/artifactRegistry.ts)）：内容寻址存放在 `<dataRoot>/artifacts/cas/<sha256[0..2]>/<sha256>`，通过 8 种生命周期状态管理产物：`staged` → `candidate` → `verified` / `recorded` / `conflict` → `accepted` / `rejected` / `superseded`。验收时强校验 SHA-256、字节大小、`planRevision` 与上游 `inputArtifactHashes`。
- **`agentforge.handoff.v1` 跨领域交接**（[handoff.ts](../platform/core/handoff.ts)）：导出与导入独立交接包（`handoff.manifest.json` + `assets/`），导入端强校验 SHA-256、字节长度、路径越界、期望类型与必需检查回执（如 `modeling.glb_verify`）。
- **`WorkspaceRegistry` 候选工作区提交**（[workspaceRegistry.ts](../platform/core/workspaceRegistry.ts)）：执行补丁时先在隔离目录 `workspace-candidates/<commitId>` 应用修改并跑工作区级检查，记录 `workspace_commits` 日志与 `workspace-backups/<commitId>` 备份后再原子替换正式工作区；进程异常中断后由 `recoverPendingWorkspaceCommits` 自动回滚或恢复。
- **`projectRoots` 仓外路径守卫**（[projectRoots.ts](../platform/core/projectRoots.ts)）：所有生成与建项强制校验 `projectDir` 为平台仓库之外的绝对非符号链接路径，并将 `projectId -> projectDir` 映射记录在 `<dataRoot>/project-roots.json`。
- **`glbMaterial.ts`**（[glbMaterial.ts](../platform/core/glbMaterial.ts)）：零外部依赖的二进制 GLB 2.0 PBR 贴图嵌入器（支持 `baseColor` / `normal` / `orm` 及透射扩展）。

### 4.2 DAG 编排、能力集、工作流节点与双创作模式（`platform/orchestration/`）

- **协调器与脱离式守护进程**：[coordinator.ts](../platform/orchestration/coordinator.ts)、[scheduler.ts](../platform/orchestration/scheduler.ts)、[taskRunner.ts](../platform/orchestration/taskRunner.ts) 与 [adapters/daemon.ts](../adapters/daemon.ts) 配合，通过 SQLite `coordinator_leases`（含 PID 存活检测与过期接管）保证单活跃协调器、`BEGIN IMMEDIATE` 原子抢占资源写锁（`workspace:<kind>:<projectId>:<workspaceId>`）与执行器配额，并支持重规划（`append_tasks`、`replace_pending` 自动将失效产物标为 `superseded`）。
- **能力资源集（`ResourceSetRegistry`）**（[resourceSetRegistry.ts](../platform/orchestration/resourceSetRegistry.ts)）：按能力契约（如 `modeling.generate_model`、`audio.tts_synthesize`、`image.generate_reference`、`video.generate_diffusion`、`game.godot.*`）而非工具类别组织可互换 Provider，按适配器可用性、`enabled` 实时叠加态、所需特性与优先级自动选型并记录决策理由。
- **可扩展工作流节点与双创作模式**（[workflowNodeRegistry.ts](../platform/orchestration/workflowNodeRegistry.ts)）：
  - 内置 **22 个工作流节点**（11 个可控节点：7 个 `decision_gate` + 4 个 `hybrid`；11 个 `task` 节点），横跨 8 个创作阶段（`ideation` / `setup` / `reference` / `authoring` / `audio` / `preview` / `render` / `qc`），支持通过 `agentforge.workflows.local.json` 扩展并受 Option B 锁保护。
  - **双创作模式**：`direct_generate`（按各门控 `autoStrategy` 仅从 `enabled: true` 候选中自动解析并端到端执行）与 `guided_debug`（在每个待定可控节点暂停计划并抛出 `plan.decision_gate_paused`，即使仅 1 个可用选项也按 Option A 停审，待用户通过 `plan_manage(resolve_gate)` 拍板后继续）。
- **内置 DAG 计划模板**覆盖 Track A 系列静图（`dag-series-contact-sheet`）、Track B 关键帧混合视频（`dag-tension-keyframe-hybrid`）、场景参考驱动代码视频（`dag-scene-reference-to-code`）、元提示词转代码视频（`dag-meta-prompt-to-code-video`）、扩散视频流水线（`dag-diffusion-video-pipeline`）、叙事故事片（`dag-narrative-story-film`）、科普讲解（`dag-science-knowledge-explainer`）、3D 棚拍与海报（`dag-3d-product-studio`）、Godot 4 可玩切片（`dag-godot-4-playable-slice`）、Godot 4 发布导出（`dag-godot-4-release-export`）以及 3D 模型一键分发视频与游戏的跨领域扇出模板（`dag-cross-domain-3d-to-video-and-game`）。 [planTemplates.ts](../platform/orchestration/planTemplates.ts)

### 4.3 风格中立提示词方法论、6 维清晰度评估与跨引擎编译（`platform/prompt/`）

- **6 维清晰度入口评估与零截断护栏**（[methodology.ts](../platform/prompt/methodology.ts)）：
  - `assessPromptEntryClarity` 按 6 个中英双语正交维度（主体核心、视觉美学、色彩光影、镜头构图、结构节奏、硬约束与交付）评估用户原始提示词，输出透明的 `entryAssessment` 与原意锁定清单 `preservedUserConstraints`，将入口细分为三档：`direct_refine`（用户已给清美学+结构+关键细节，直接原样精修）、`guided_ideation`（锚定用户已有约束不变，仅在留白维度上展开差异化丰富）、`open_ideation`（开放发散）。
  - **Media 一阶段 3~4 全维度方案与无损交接**（[proposals.ts](../platform/contracts/proposals.ts)）：Media（`video`/`image`）聚焦输出 **3~4 个**高区分度方案，支持 `userIntentAnchor`、`preservedUserConstraints`、`visualWorld`、`lookAndCraft`、`cinematography`、`audioDirection` 及 `roleModelPlan`（推荐角色+模型），经 `evaluateProposalBundleRichness` 评估，并在锁稿后无损继承到二阶段 `prompt_manage(expand_contract)`；输入容量放宽至 `userMetaPrompt <= 16000`、`userStyleNotes <= 4000`。
  - 对 `video`、`image`、`modeling`、`game` 四领域实行差异化六维评分（`scene_richness`、`color_richness`、`shot_arrangement`、`pacing_rhythm`、`camera_angles`、`reference_isolation`），严格门禁要求总分 `>= 60` 且单维均 `>= 40`。
- **编译与防截断 `immutable` 保护**（[compiler.ts](../platform/prompt/compiler.ts)）：按 `low -> normal -> critical -> immutable` 分级裁剪，优先保护用户核心意图块不被平台套话挤出上限（触发极端截断时显式记录 `user_intent_truncated`）；自动注入参考图角色隔离与防泄露子句，并输出按目标引擎定向路由的 `executionTokens`（`forDiffusion` / `forRemotion` / `forBlender` / `forGodot` / `forVisualReviewer`）与 `antiDriftNegatives`。
- **结构化静态 Linter**（[linter.ts](../platform/prompt/linter.ts)）：拦截参考图角色冲突、裸图号引用（如“图1”）、镜头时间重叠/缺口、非动作语法混入高强度动作词、隐藏字幕残留正文、未知跨镜交接实体、3D 尺度约束缺失、游戏验证项缺失等 15 类缺陷。

### 4.4 顶层独立四角色、外置适配器层、`lastUsed` 选择与 Worker 并发分配集（`platform/workers/` & `platform/skills/`）

| 角色 | 配置位置 | 并发度 | 定位与核心职责 | 调度入口与关键约束 |
| --- | --- | --- | --- | --- |
| **External Brain** | `roles.brain` | 1（宿主） | 总制片 / 唯一审批者 | 掌握用户意图、Option B 开关审批、门控决策、最终交付验收 |
| **Director** | `roles.director` | `maxConcurrency: 1` | 平台级独立艺术总监与规划草案专家 | 独立于 `roles.workers.enabled`；支持 `ideation` / `refine` / `plan` / `storyboard` 4 模式；Zero-MCP + `SingleInstanceSlotLock`；通过统一角色接口挂载适配器（`adapters`）并记录单元素 **`lastUsed`**，不依赖平台自定 `priority` 比重（[roleSlots.ts](../platform/workers/roleSlots.ts)、[expertDispatch.ts](../platform/orchestration/expertDispatch.ts)） |
| **Coder Workers** | `roles.workers` | 高并发（由分配集长度决定，默认 4） | 并行技术美术与领域编码员 | `roles.workers.enabled` 仅控制编码工兵（`shot_coder` / `template_filler` / `blender_scene_coder`），绝不影响 `director` / `visualReviewer`；角色接口记录 **`lastUsed.allocationSet`**（并发 4 即 4 个显式槽位元素，每元素标注 `adapterId` + `model` + `effort`，驱动同构或异构并发槽位池） |
| **Visual Reviewer** | `roles.visualReviewer` | `maxConcurrency: 1` | 平台级独立多模态视觉质检官 | 独立于 `roles.workers.enabled`；Zero-MCP + `SingleInstanceSlotLock` + **多模态硬门禁**；角色接口记录 **`lastUsed`**；按真实**模型家族**（`inferModelFamily`）做异构审片校验（[visualReview.ts](../platform/orchestration/visualReview.ts)） |

关键安全与插件底座（外置适配器层 + 角色统一接口）：
- **外置适配器层 + 角色接口 `lastUsed` 粘性切换**（[executorPlugin.ts](../platform/workers/executorPlugin.ts)、[roleSlots.ts](../platform/workers/roleSlots.ts)、[runner.ts](../platform/workers/runner.ts)、`platform/workers/executors/`）：5 个内置执行器适配器（`codex_cli`、`agy_cli`、`claude_cli`、`builtin_api`、`deterministic_local`）与自定义适配器均独立于内核，调用时严格通过单次会话 CLI 参数传递模型与思考强度（绝不改写本机默认模型），统一实现 `listModels()` + `validateModel()`（含 `supportedEfforts` 校验）。通过 `platform_capabilities` 或 `{media,modeling,game}_env` 的 `action="list_models"|"switch_model"`（支持 `executor` / `role_candidate` / `role_last_used` / `worker_allocation_set` 四种作用域）显式切换时，**先运行实时探针校验，全部通过即原子落盘 `currentModel` / `currentEffort` / `lastUsed` 到 `agentforge.plugins.local.json`**（失败绝不覆盖旧值）；方案阶段通过 `roleExecutionRoster` 自动向用户展示三个内置角色的启用情况与上次使用默认选择。
- **Zero-MCP 隔离与 `agentforge-worker.config.toml` 自动建档**（[isolation.ts](../platform/workers/isolation.ts)）：Codex 通过 `syncCodexWorkerProfile` / `ensureCodexWorkerProfile` 在 `$CODEX_HOME` 下自动创建并同步 `agentforge-worker.config.toml`（新用户首次使用自动生成；`approval_policy="never"`、`features.memories=false`、`omit_skill_descriptions=true`、显式禁用宿主机全部第三方 MCP/插件，且覆盖 `codexImage.ts`）；Claude 在任务目录生成 `--mcp-config <workDir>/claude-mcp-config.json --strict-mcp-config --no-session-persistence --disable-slash-commands --permission-mode dontAsk`；Agy 使用 `--sandbox --disable-slash-commands` 及内联只读 `--settings` 拒绝列表。
- **环境脱敏与进程清理**（[processUtils.ts](../platform/workers/processUtils.ts)）：`sanitizeWorkerEnv` 默认剥离 23 个敏感键及匹配 `*_API_KEY`/`*_TOKEN`/`*_SECRET` 等后缀的环境变量，仅放行显式 `passEnv`；`buildSafeSpawnInvocation` 安全包装 Windows `.cmd`/`.bat` 避免 `shell: true` 注入；`terminateProcessTree` 跨平台清理整棵子进程树。
- **跨进程 GPU / 预览互斥锁**（[renderLock.ts](../platform/workers/renderLock.ts)）：在系统临时目录下维护带心跳与死进程回收的文件槽位锁，`gpu_render` 默认并发 1（串行化 Blender 终渲与 Remotion 全片合成）、`preview_render` 默认并发 2。
- **熔断器与行为审计**（[circuitBreaker.ts](../platform/workers/circuitBreaker.ts)、[audit.ts](../platform/workers/audit.ts)）：按 `(executorId, model)` 捕获上游 HTTP 403（300s 冷却）/ 429（60s 冷却）即时切备选；`auditWorkerRun` + 目录快照比对捕获越权写入、访问记忆/审计文件、拉起浏览器或未授权 MCP。
- **精选内置 Skill 托管分发**（[loader.ts](../platform/skills/loader.ts)、[staging.ts](../platform/skills/staging.ts)）：全仓内置根目录共 **22 个 built-in Skill**（`host/skills` 3 个、`domains/media/skills/builtin` 13 个、`domains/media/skills/styles` 3 个风格 Skill、`domains/modeling/skills` 2 个、`domains/game/skills` 1 个），仅将编排器点名的 1~3 个 Skill 及其受限文档（单文件 ≤64 KiB、总计 ≤512 KiB、符号链接仓内约束）复制到 Worker 隔离目录。

---

## 5. 三大独立领域子项目实现详情

### 5.1 媒体域（`domains/media/`）

内部划分为四个清晰子模块：`shared/`（工作区、音频、参考图、预设目录、注册表）、`image/`（网页截屏录屏、静图精排、图像生成驱动）、`video-code/`（Remotion 代码视频、沙箱、预览/终渲、QC、报告、批渲染、Worker 编排）、`video-diffusion/`（扩散视频提供者）。

1. **图像、参考锚点与 Layer-2B `ImageProviderRegistry`（`image/` + `shared/reference.ts`）**
   - Playwright-core 驱动的确定性 UI 截图（`captureUiPage`）与网页/WebGL 录屏（`recordWebScene`），统一复用 `platform/drivers/chromiumDriver.ts` 的 ANGLE/GPU 启动参数。
   - Track A 精排静图模板引擎（18 套 Safe-Zone HTML 模板）+ 反坍塌/配额编译（`staticVisual.ts`）。
   - Layer-2B [imageProviderRegistry.ts](../domains/media/src/image/imageProviderRegistry.ts) 将 8 类图像 Provider 模块与 `reference.ts` 解耦，统一复用 `platform/mcp/companionClient.ts` 与 [mcpTemplateUtils.ts](../domains/media/src/shared/mcpTemplateUtils.ts)（支持 `external-brain-image-gen`、`agy-image` 含 429/配额错误分类、`codex-image`、`comfyui-mcp` 及零侵入自定义注册），向 `ResourceSetRegistry` 投影真实 `requiredTools` 与受限探针；支持 `render_reference_sheet`、`compare_with_reference` 与 `promote_reference_to_asset`。
2. **Remotion 代码视频引擎（`video-code/`）**
   - **渲染基座**：2 个 Composition（`StoryboardVideo` / `SingleShotPreview`）、**8 个内置镜头组件**（`title_card`、`ui_demo`、`tech_explainer`、`data_viz`、`motion_poster`、`marketing_card`、`model_3d_showcase`、`video_clip`）、**10 套项目模板**（覆盖产品/UI/科普/数据/海报/营销/3D 硬件/叙事/电影短片/文化解说）、**5 套主题**与 **21 个动效原语**（`videocreator/primitives`：2 Hooks + 19 动效/镜头/氛围组件）。
   - **TSX 自定义镜头沙箱**（[customShotSandbox.ts](../domains/media/src/video-code/customShotSandbox.ts)）：AST 静态扫描（64 KiB 上限、导入白名单、`./_shared/*` 支持 `.ts`/`.tsx` 自动 JSX 识别、禁 `eval`/`fetch`/`fs`/`process` 等）+ 进程内缓存 TypeScript 类型检查 + 原子批量回滚。
   - **两级预览与有界自修**（[renderer.ts](../domains/media/src/video-code/renderer.ts)、[previewInspect.ts](../domains/media/src/video-code/previewInspect.ts)、[orchestrator.ts](../domains/media/src/video-code/orchestration/orchestrator.ts)）：
     - 一级：`shot_coder` 开启 `smokePreview` 时，宿主侧抽取 3~5 个节拍关键帧拼成 0.5× `preview-strip.png` 并检测纯黑/纯白/死帧告警，触发至多 1 次带图自修。
     - 二级：`preview_sheet(seam)` 生成相邻镜头 `prev.lastFrame | next.firstFrame` 接缝拼图；对高动态/3D/扩散镜头按风险分级抽检动态预览。
   - **成片渲染、异步队列与清理**：支持分段缓存（>24 镜自动合片分块）、禁用 Webpack 持久化磁盘缓存防数 GB 膨胀、LUT 调色、双遍 EBU R128 响度归一化（`-14 LUFS` / `-1.5 dBTP`）、跨进程 `gpu_render` 串行锁、非阻塞异步作业（`async: true` + `status`/`cancel`）、CSV 并发批渲染（`batch.ts`）以及安全构建清理（`cleanup.ts`）。
   - **独立机器验收与防篡改报告**（[qc.ts](../domains/media/src/video-code/qc.ts)、[clipVerify.ts](../domains/media/src/shared/clipVerify.ts)、[report.ts](../domains/media/src/video-code/report.ts)）：`ffprobe` + `blackdetect` + `silencedetect` + `ebur128` + 精确帧数对齐 + 强制片尾定格帧 + 复用 `analyzeTemporalMetrics`（`freezedetect`/`scdet`/`tblend+signalstats` 频闪/抖动/冻帧非阻塞告警）+ 3×2/分镜联系表；`render_media(final)` 支持可选 `requireVerifiedPreview` / `expectedPreviewHash`（校验 `renders/stills/latest-verified-preview.json`），`render_media(shot)` 支持 `lutId` 预览调色；基于 SHA-256 与实时 `contentHash` 防止过时/篡改验收通过。
   - **风格体系实况**：平台默认风格中立，按 **2 个平面 · 7 项机制** 运作——提示词/意图平面（中立方法论与 Phase-1 方案、`StyleBible`/`ProjectBible` 与 `executionTokens`、`domains/media/skills/styles/` 按需风格 Skill、参考图角色隔离与 `assetPacks`）及确定性渲染/后期平面（5 套主题 + `themeOverrides` + 字体/字幕、10 种 `atmospherePreset` / 7 种 `cameraPreset` / HDRI、H.264 3D LUT）。`storyboard.styleBible` 不被 Remotion 直接读取，而通过提示词编译与 Worker 上下文生效。
3. **扩散视频子域（`video-diffusion/`）**
   - 由 `VideoGenProviderRegistry`（[videoGenRegistry.ts](../domains/media/src/video-diffusion/videoGenRegistry.ts)）、共享安全服务 [diffusionService.ts](../domains/media/src/video-diffusion/diffusionService.ts)、跨进程加锁账本 [jobLedger.ts](../domains/media/src/video-diffusion/jobLedger.ts) 与 `VideoDiffusionDomainAdapter` 管理 2 个默认关闭的扩散视频 Provider（`kling-cli`、`comfyui-video-mcp`），支持 `t2v` / `i2v` / `first_last` / `full_ref` 四模式与 `480p`/`720p`/`1080p` 分辨率参数；MCP 与 Control Plane DAG 路径统一复用同一套 `durationRangeSec`/`supportedResolutions`/`supportsDraftToFinal` 校验、`auto` 选型后再剥离 `negativePrompt`、角色+哈希防撞暂存、`draft_clip` 晋升元数据提取（禁将 MP4 传为 `--image`）、防多宫格参考图混入、本地 `mcp_tool` `gpu_render` 互斥锁、MP4/WebM 容器头校验、`cancelled` 防覆盖与实时 `AbortController` 取消、`approve_draft` 必经 `verifySummary.passed` 校验、`kling-cli` `who_am_i` 探针、结构化错误分类 + `WorkerCircuitBreaker` 熔断退避 + 项目预算上限；`kling-cli` 严禁读取 `~/.kling/.credentials`。Track B `cinematicMotion.ts` 完整渲染 `StyleBible` 13 项扩充字段（`soundPalette` 仅在 `supportsNativeAudio: true` 时注入），并优先从 `domains/media/presets/methodology-packs/` 解析可选方法论包；`directorAdvisories.ts` 新增 5 条扩散规则并修正 `diffusion_t2v` 与动态扩散镜头误报。Media MCP 内部已拆出 [produceHandlers.ts](../domains/media/src/mcp/handlers/produceHandlers.ts)，保持 15 工具面与 50 总工具不变。
   - **480p Draft → Verify → 1080p Final 硬闭环**：`<projectDir>/diffusion/jobs.json` 原子台账（敏感键与签名 URL 自动脱敏）支持 `computeDiffusionCacheKey` 幂等缓存与失败/超时 `providerJobId`/`workRef` 回收；`media_produce` 内聚提供 `verify_clip`（`clipVerify.ts` 严格 `ffprobe` + 冻帧/突变/抖动/频闪 + 首尾锚点对齐 + 抽帧条）、`approve_draft`、`diffusion_list`、`diffusion_status`（`poll=true` 调 `queryKlingTaskStatus`）与 `diffusion_cancel`；晋级 1080p 终版强制通过 `assertCanPromoteDraft` 并在完成后自动执行 `verifyDraftFinalConsistency`；`dag-diffusion-video-pipeline` 已拆分为 `stage5a-generate-draft` → `stage5b-draft-qc-gate`（`node.video.review_diffusion_draft`）→ `stage5c-promote-final` → `stage6-bind-clips-to-timeline`；`cleanup.ts` 支持 `rejectedDraftClips` 安全回收已拒草稿。
4. **音频、字幕、用户素材非破坏性剪辑与生产资源库（`shared/` + `drivers/` + `presets/`）**
   - `TtsProviderRegistry`（[ttsRegistry.ts](../domains/media/src/shared/ttsRegistry.ts)）统一接入 `edge-tts`、`kokoro-local`、`openai-tts` 及自定义 CLI TTS，支持节拍/停顿检测（`audio_manage(analyze)`）、旁白时长对齐、人声自动闪避与词级字幕生成；Layer-2A 驱动（`domains/media/src/drivers/`）将 `asr-whisper`、`imagemagick`、`sox` 晋升为真实已适配工具。
   - **非破坏性用户素材剪辑引擎**（[mediaEdit.ts](../domains/media/src/shared/mediaEdit.ts)）：在不扩展 15 工具面的前提下，在 `asset_manage` 内提供 `trim_video`、`crop_image`、`slice_audio`、`extract_frame`，在 `audio_manage` 内提供 `transcribe_asr`；所有物化派生文件写入 `<projectDir>/assets/derived/*` 并记录源血缘（`derivedFromAssetId` / `editOperation` / `editParams`），保持用户原素材严格只读；同时 `VideoClipPropsSchema`（`trimEndSec`/`cropRect`/`focalPoint`）与 `MusicTrackSchema`（`sourceTrimStartSec`/`sourceTrimEndSec`/`fadeInSec`/`fadeOutSec`）支持时间线非破坏性裁切与 FFmpeg `atrim` 混音。
   - 本地预设资源（均经 `npm run validate:presets` 6 道门禁校验）：69 条音频（44 SFX + 25 BGM）、8 套 OFL 字体、18 套精排静图模板、18 张风格锚点、20 套自定义 TSX 镜头模板、17 个 GLSL 着色器、24 个矢量 SVG、8 个 Manim 数学场景、30 份 ComfyUI 工作流依赖映射，以及 Top 40 五大领域精选参考工程库（本机可选安装）。

### 5.2 3D 建模域（`domains/modeling/`）

- **多引擎建模能力与 Layer-2A 驱动**（[modelingAdapter.ts](../domains/modeling/src/modelingAdapter.ts)、[providerRegistry.ts](../domains/modeling/src/providerRegistry.ts)、`domains/modeling/src/drivers/`）：支持 `builtin-procedural`（无外部依赖程序化几何）、`blender-bpy`（由 `blenderToolDriver` 统一封装 5.3+ 探针、`gpu_render` 棚拍调用与避坑 Skill 自动注入）与 `sculta-parametric`（由 `scultaToolDriver` 标注 `licenseBoundary: "external_gpl_process"`，通过 [scultaClient.ts](../domains/modeling/src/scultaClient.ts) 经 `companionClient.ts` 调用外部进程 `sculta-mcp`，保持 GPL 严格解耦）。
- **GLB 2.0 校验与 PBR 贴图嵌入**：内置二进制 GLB 结构/几何边界检验（`inspectGlbFile`）与 PBR 材质嵌入（`apply_material`）。
- **Blender 5.3+ 全面适配、统一校验器与写渲分离并行**（[blender_helper.py](../domains/modeling/tools/blender_helper.py)、[blenderVerify.ts](../domains/modeling/src/blenderVerify.ts)、[blender_script_verify.py](../domains/modeling/tools/blender_script_verify.py)、[blenderWorker.ts](../domains/modeling/src/blenderWorker.ts)）：
  - 封装 Blender 5.3 合成器节点组（`compositing_node_group` + `NodeGroupOutput`）、`CompositorNodeGlare` 新枚举、EEVEE 阴影池防溢出安全基线、Cycles GPU 自动探测回退；`blenderVerify.ts` 以 Python AST 校验器为主引擎、TS 扫描器为无 Python 环境降级兜底，像素校验经 `platform/drivers/ffmpegDriver.ts` 受 `enabled` 门控。
  - `modeling.author_blender_scene` 支持并行派发 Zero-MCP 3D 场景脚本编写 Worker（通过 `assembleWorkerBundle({ toolDriverIds: ["blender-3d"] })` 自动注入 `3d-blender-modeling` Skill + `blender-5.3-eevee-compat.md` 与共享 `common_3d.py`），先经 `blender_script_verify` 和 640×360 低清冒烟自修（`preview_render` 锁），通过后再进 `gpu_render` 串行队列跑 1080p 正式渲染。
- **可拔插 `assetPacks` 预设目录**（[modelingPresets.ts](../domains/modeling/src/modelingPresets.ts)）：`listModelingPresets` / `findModelingPreset` / `resolveModelingPresetFile` 按 `priority` 读取 `getActiveAssetPacks` 挂载的外部 3D 资产包并回退内置 15 个 GLB、30 套 PBR、14 张 HDRI、5 套 Blender Rig。

### 5.3 游戏域（`domains/game/`）

- **可扩展游戏引擎注册表与 Layer-2A 驱动**（[engineRegistry.ts](../domains/game/src/engineRegistry.ts)、[godotDriver.ts](../domains/game/src/drivers/godotDriver.ts)）：将主引擎（`godot`，`engineId: "godot4"`）与附属组件（`godot-export-templates`，`parentToolId: "godot"`）封装为 Layer-2A 驱动，统一复用 [platform/config/envCheck.ts](../platform/config/envCheck.ts) 中的 `normalizeGodotVersion`；父引擎禁用时自动级联阻断全部能力（含纯文件脚手架）；`GameEngineWorkspaceRouter` 锁定单工作区仅绑定单一引擎，跨引擎补丁直接报 `scope_violation`。
- **Godot 4.x 原子开发与四级验证**（[gameWorkspace.ts](../domains/game/src/gameWorkspace.ts)、[gameAdapter.ts](../domains/game/src/gameAdapter.ts)）：
  1. `workspace_lint`：静态检查 `project.godot`（`config_version=5`）、场景与 GDScript 语法及路径 Containment。
  2. `headless_check`：使用 `--headless` Dummy 渲染器执行资产导入、解析与逻辑测试。
  3. `visual_capture`：检测真实图形会话（`DisplayServer.get_name() != "headless"`）；无图形会话时诚实返回 `unavailable`（绝不伪报 `passed`），运行期脚本崩溃返回 `failed`。
  4. `export_readiness`：核验本地导出模板与 Godot 二进制版本精确一致。

---

## 6. 端到端典型工作流

```mermaid
flowchart LR
    U["用户需求与素材"] --> P1["1. 策划与提示词门禁<br/>ideation / prompt_manage<br/>expand_contract -> evaluate>=60 -> compile"]
    P1 --> P2["2. 资产与共享底座<br/>参考图锚点 / 3D GLB (handoff.v1)<br/>音频节拍表 / 共享模块 (.tsx / common_3d.py)"]
    P2 --> P3["3. 并行编码 + 一级宿主自修<br/>Zero-MCP Codex/Agy Workers (4~6 路)<br/>静态检查 + 0.5x 节拍拼图 -> 最多 1 次自修"]
    P3 --> P4["4. 二级全局检视 + 串行终渲<br/>接缝拼图 seam + 高动态预览<br/>gpu_render 互斥锁串行 1080p 渲染/合片"]
    P4 --> P5["5. 独立终检与交付<br/>verify_qc (帧数/ebur128/尾帧)<br/>单实例多模态 Visual Reviewer -> 交付报告"]
```

---

## 7. 微内核 + 双层适配器重构进展与后续路线

基于全仓源码审计，平台正按分阶段方案向“微内核 + 双层插件适配器”演进：

### 已落地（Phase 0 – Phase 4）
1. **单源注册表内核与彻底去 Magpie（Phase 0）**：已将 v3 注册表 Schema、v2→v3 迁移、明文密钥扫描、Option B 双向锁、审计日志与域切片投影上提至 [platform/contracts/pluginRegistry.ts](../platform/contracts/pluginRegistry.ts) 与 [platform/config/registryKernel.ts](../platform/config/registryKernel.ts)，消除 `adapters/` 对 `domains/media` 注册表的反向依赖；彻底移除 `magpie` 同步与状态入口；全部独立 MCP 启动时自动水合 `PlatformConfigContext`；统一 [errorEnvelope.ts](../platform/mcp/errorEnvelope.ts) 错误码；清理未适配的 L0 空壳工具（手动加回时诚实回报 `unimplemented_slot` / `blocked`）。
2. **Layer-1 角色执行器插件化与统一运行器（Phase 1）**：新建 `RoleExecutorPlugin`、`RoleExecutorRegistry`、6 个内置执行器插件（含 Claude/Gemini 真实附件透传与 Anthropic Messages API 支持）、`runRoleExecutor` 统一运行器与 `assembleWorkerBundle`；将平台级专家调度（`expertDispatch`、`visualReview` 含自动候选回退）与 Modeling `blenderWorker`（`blender_scene_coder` 晋升为可扩展布尔门控槽位并读取根注册表）全部接入统一插件运行器，并使 Media `ExecutorFactory` 与 Control DAG `cliWorkerExecutor` 无缝兼容自定义 `RoleExecutorPlugin` 扩展；同步补齐 `codexImage.ts` 隔离、Gemini Zero-MCP 空允许表与 `terminateProcessTree` 进程树清理。
3. **Layer-2A 5 要素工具驱动插件与跨界解耦（Phase 2）**：新建 [toolDriver.ts](../platform/plugins/toolDriver.ts)、核心驱动 [ffmpegDriver.ts](../platform/drivers/ffmpegDriver.ts) / [chromiumDriver.ts](../platform/drivers/chromiumDriver.ts) 与领域驱动（`blender-3d`、`sculta-mcp`、`godot`、`godot-export-templates`）；统一 `blenderVerify.ts` + `blender_script_verify.py`（Python AST 主检 + TS 降级兜底 + 禁用 FFmpeg 守卫）；将 FFmpeg 8.x `-/filter_complex` 垫片与 Chromium ANGLE 参数收口至平台驱动；彻底解除 `productionPresets.ts` 对 `domains/modeling/tools/blender_helper.py` 的硬编码耦合（改经 `ToolDriverRegistry.invoke("blender-3d", ...)` + `gpu_render` 锁）并在 `platform_boundary.test.ts` 中加锁禁绝回流；统一 `normalizeGodotVersion` 至 `platform/config/envCheck.ts`；在 `assembleWorkerBundle` 中自动注入驱动声明的 `workerSkillRefs`。
4. **Layer-2B 图像与五大提供者注册表对称收口（Phase 3）**：新建 [capabilityProvider.ts](../platform/plugins/capabilityProvider.ts)、[mcpTemplateUtils.ts](../domains/media/src/shared/mcpTemplateUtils.ts) 与 [imageProviderRegistry.ts](../domains/media/src/image/imageProviderRegistry.ts)，将 `reference.ts` 瘦身约 400 行并复用 `platform/mcp/companionClient.ts`；修复 `videoGenRegistry.ts` 对 Windows `.cmd` 的 `shell: true` 风险并恢复 `buildDefaultPluginRegistry` 中的 `videoProviders`；为 `image.generate_reference` 与 `video.generate_diffusion` 补齐真实 `requiredTools`，并在三大域适配器中实现按需受限 `probe({ requiredTools })`；五大能力提供者注册表全面对称收口并瘦身 `adapters/index.ts`。
5. **诚实 L0 驱动、Modeling `assetPacks` 与媒体域非破坏性用户素材剪辑（Phase 4）**：在 `domains/media/src/drivers/` 中为 `asr-whisper`、`imagemagick`、`sox` 实现真实 Layer-2A 驱动（`UNADAPTED_L0_TOOL_IDS` 仅余 3 个诚实空壳：`playwright-mcp`、`yt-dlp`、`python-audio`）；升级 [modelingPresets.ts](../domains/modeling/src/modelingPresets.ts) 与 `modeling_catalog` 支持 `assetPacks` 优先级解析；扩展 `VideoClipPropsSchema` / `VideoClipShot.tsx` 与 `MusicTrackSchema` / `renderer.ts` 非破坏性裁切；实现 [mediaEdit.ts](../domains/media/src/shared/mediaEdit.ts) 并在现有 `asset_manage`（`trim_video` / `crop_image` / `slice_audio` / `extract_frame`）与 `audio_manage`（`transcribe_asr`）中暴露派生不可变物化（写入 `assets/derived/*`、源素材只读），严格保持 6 个 MCP Server 共 50 工具零膨胀。

6. **Stage 1–3 深度演进（顶层独立四角色、多模型持久化切换、Media 一阶段深化与 14 个 Layer-2A 驱动全闭环）**：在 [agentforge.plugins.json](../agentforge.plugins.json) 与 [registryKernel.ts](../platform/config/registryKernel.ts) 中拆出顶层共享 `executors` 与平级 `roles.{brain, director, visualReviewer, workers}`（向下自动兼容 v3）；为全部 6 个 Layer-1 执行器插件补齐 `listModels()`/`validateModel()` 与显式探针切换即持久化 `currentModel`（含按模型家族异构校验与防降级漏传模型）；升级 6 维入口清晰度评估、Media 3~4 全维度提案（含 `roleModelPlan`、`userIntentAnchor` 无损继承）及编译期 `immutable` 护栏；补齐 `manim`、`edge-tts`、`kokoro-local`、`openai-tts` 4 个 Layer-2A 驱动与 `chromium`/`godot`/`blender-3d` 完整 `invoke()`，显式纳管 `asr-whisper`/`sox`/`imagemagick`/`builtin-api`（默认 `enabled: false`），并清零 `sync_timeline` 默认 TTS、`delegate_to_brain` 适配器传递、`referenceUrls` 数组与 `comfyui-mcp` HTTP 探针等全部已知缺陷。

### 可选后续演进（Phase 5 · 按需）
7. **Phase 5（可选插件 SDK / 外部声明式扩展包封装）**：如需将第三方独立工具/提供者以外部 npm 包或声明式清单热插拔，可在现有 Layer-1 / Layer-2A / Layer-2B 接口之上增加外部插件清单加载器与 SDK 导出，不影响当前 50 工具契约与核心微内核边界。
