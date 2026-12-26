# AgentForge / VideoCreator 项目当前架构与功能实现文档

> 本文档基于仓库当前源码实况完整同步，记录 **AgentForge（VideoCreator）** 的系统定位、7 个 NPM Workspaces 分层边界、7 个 MCP Server（60 工具 / 13 资源）与 4 套 0-Token CLI、平台微内核与统一四角色闭环架构（`Brain` / `Director` / `Visual Reviewer` / `Worker`）、解耦统一资源池（`resources/` v5）、四大独立创作域实现（`image` / `video` / `modeling` / `game`）、四域统一评分卡与双轨验收门禁，以及 63 个三层内置技能体系。
>
> **技术栈基线**：Node.js `>= 22.0.0`（内置 `node:sqlite`）、TypeScript 5.9、Biome 2.6、Vitest 5.1、MCP SDK 1.32、Zod 3.25、Remotion 4.0.549、React 19、Three.js 0.187、Playwright-core 1.66。

---

## 1. 定位与核心设计原则

**AgentForge / VideoCreator** 是一个**面向外部 AI Agent 的无头多领域创意编排平台（Headless Multi-Domain External-Agent Creative Orchestration Platform）**，覆盖四大完全独立的创作域：
1. **图像域（`domains/image`）**：扩散生图、HTML/CSS/SVG 精排、非破坏性编辑（含视差分层/抠图/拼图）、多页系列与 5 轴视觉审片。
2. **视频域（`domains/video`）**：纯代码 Procedural Theater 3.0 叙事与音乐视频（`code_motion`，0% 2.5D 容忍）、锚点锁定扩散视频（`diffusion_cinema`）、音频母带/歌词同步与 7 轴视觉审片（含 `narrativeArc`）。
3. **3D 建模域（`domains/modeling`）**：程序化 GLB、Blender 5.3+ 写渲分离并行、外部进程隔离 GPL `sculta-mcp`、PBR 贴图嵌入与 6 轴视觉审片。
4. **游戏域（`domains/game`）**：Godot 4.x / GDScript 非破坏脚手架、GDScript/场景着色器并行编码、无头与图形双轨验证、5 轴视觉审片与版本匹配发布导出。

系统遵循六条核心工程原则：

1. **无内置大脑（External-Brain Only）**：平台不包含内置 LLM 对话大脑，全部用户交互、Option B 审批、方案确认门禁与最终验收由外部主脑 Agent（Antigravity / Claude Code / Codex / Cursor 等）经极薄 Gateway MCP、独立域 MCP、控制面 MCP 或 0-Token CLI 驱动。
2. **四域独立 + 零依赖内核 + 解耦资源池**：`platform/`（`@agentforge/core`）不依赖 `domains/*` 或 `resources/*`；`resources/`（`@agentforge/resources`）与 `gateway/`（`@agentforge/gateway`）不依赖 `domains/*`；`domains/{image,video,modeling,game}` 相互零源码依赖，跨领域资产流转只通过不可变 CAS 产物或 SHA-256 校验的 `agentforge.handoff.v1` 交接包完成。
3. **三大内置角色统一闭环微内核 + 薄适配器 + 实例级 Skill 注入**：`Director`、`Visual Reviewer`、`Worker` 均收敛到同一套零领域逻辑闭环内核（`platform/roles/shared/roleKernel.ts` + `bundleAssembler.ts`），彻底取消全局静态 `roles.workers.slots` 硬编码；各域通过**薄适配器 + `<baseRole>:<instance>` Skill 路由 + 只读 Context 载荷 + 硬产物校验器**动态切换不同专业角色实例。
4. **默认风格中立 + 6 维清晰度入口门禁 + 一阶段强制确认**：默认 `styleMode: "neutral_prompt_driven"` 不注入任何预设审美皮肤；风格技能按需挂在 `domains/{image,video,modeling,game}/skills/styles/`（`loadPolicy: on_demand`），支持零代码扩展；任何新创意启动均经一阶段 3–4 差异化方案与 `roleExecutionRoster` 展示并等待用户显式选稿（除非用户明确豁免）。
5. **统一单源资源治理与 Option B 审批锁**：所有外部工具、扩散模型、伴生 MCP、技能与执行器均受 `enabled: boolean` 门控；未经用户显式确认（`userApprovedEnableToggle: true` + `approvalNote`）禁止开启或变更启用状态，每次获批变更落盘至 `registry-audit.jsonl`。
6. **仓外用户目录强隔离（`projectDir`）+ 0% 2.5D 纯代码门禁 + 双闭环交付门**：所有项目、构建缓存（含 Remotion `.cache/bundles` / `.cache/segments`）与成品强制隔离在仓库之外的用户绝对目录；代码视频物理删除一切 2.5D 静图幻灯片路径；四域均实行“确定性机器 QC + 独立异构多模态评分卡（任一轴 `< 6/10` 阻断 `approve`）”双闭环交付。

---

## 2. 总体分层架构与模块依赖边界

### 2.1 分层架构总览

```mermaid
flowchart TB
    Brain["External AI Brain (Antigravity / Claude Code / Codex / Cursor)"]

    subgraph Entry["接入与路由层 (7 MCP Servers · 60 Tools · 13 Resources · 4 CLIs)"]
        GW["gateway/ · @agentforge/gateway<br/>极薄 4 工具 MCP 路由 (<=800 tok)"]
        CTRL["adapters/controlMcp.ts<br/>跨领域控制面 MCP (8 工具 / 3 资源)"]
        DCLI["4 套独立 0-Token Domain CLIs<br/>vc:image / vc:video(media) / vc:modeling / vc:game"]
    end

    subgraph Kernel["平台零依赖微内核 (platform/ · @agentforge/core)"]
        KCORE["core/<br/>PlatformStore (17 SQLite 表) · CAS 产物库<br/>handoff.v1 · WorkspaceRegistry · projectRoots"]
        KROLES["roles/ (统一四角色微内核)<br/>BrainGatePort · DirectorRolePort · VisualReviewerRolePort · WorkerPoolRolePort<br/>roleKernel.ts (executePlatformRoleTask) · bundleAssembler.ts"]
        KEXEC["executors/ (正交 Layer-1 执行器)<br/>codex_cli · agy_cli · claude_cli · builtin_api · deterministic_local<br/>Zero-MCP 隔离 · 熔断器 · 进程树清理 · 目录 diff 审计"]
        KORCH["orchestration/ & prompt/ & skills/ & resources/<br/>DagScheduler · ResourceSetRegistry · 22 WorkflowNodes · 6 维提示词方法论<br/>SkillResolver (&lt;baseRole&gt;:&lt;instance&gt;) · 统一资源池引擎 (v3↔v5)"]
    end

    subgraph ResPool["解耦外部资源池 (resources/ · @agentforge/resources)"]
        RCAT["agentforge.resources.json (schemaVersion 5 · 37 资源)<br/>ResourceAdapterPlugin + 权威 canonicalTags"]
    end

    subgraph Domains["四大独立领域子项目 (相互零源码依赖)"]
        IMG["domains/image/ (@agentforge/image)<br/>Image MCP (8 工具 / 2 资源)<br/>imageWorkers · imageEdit(含视差分层) · 5 轴 imageScorecard"]
        VID["domains/video/ (@agentforge/video)<br/>Video MCP (15 工具 / 4 资源)<br/>Procedural Theater 3.0 (0% 2.5D) · Diffusion · videoWorkers · 7 轴 aestheticScorecard"]
        MOD["domains/modeling/ (@agentforge/modeling)<br/>Modeling MCP (11 工具 / 2 资源)<br/>Blender 5.3 · Sculta(隔离进程) · blenderWorker/scultaWorker · 6 轴 modelingScorecard"]
        GAME["domains/game/ (@agentforge/game)<br/>Game MCP (10 工具 / 2 资源)<br/>Godot 4.x · gameWorkers · 双轨验证 · 5 轴 gameScorecard"]
    end

    Brain --> GW
    Brain --> CTRL
    Brain --> DCLI
    GW -.懒加载/热复用子进程.-> IMG
    GW -.懒加载/热复用子进程.-> VID
    GW -.懒加载/热复用子进程.-> MOD
    GW -.懒加载/热复用子进程.-> GAME
    GW -.懒加载/热复用子进程.-> CTRL
    CTRL --> Kernel
    IMG --> Kernel
    VID --> Kernel
    MOD --> Kernel
    GAME --> Kernel
    IMG -.resourceSubscription.-> ResPool
    VID -.resourceSubscription.-> ResPool
    MOD -.resourceSubscription.-> ResPool
    GAME -.resourceSubscription.-> ResPool
    ResPool --> Kernel
    IMG -.handoff.v1 / CAS.-> VID
    MOD -.handoff.v1 / CAS.-> VID
    MOD -.handoff.v1 / CAS.-> GAME
    IMG -.handoff.v1 / CAS.-> GAME
```

### 2.2 7 个 NPM Workspaces 与目录职责

仓库根 [package.json](../package.json) 声明 7 个 npm workspace，配合 `adapters/`、`host/`、`examples/` 组成完整工程：

| 目录 / 包名 | 职责定位 | 关键依赖与边界约束 |
| --- | --- | --- |
| `platform/` (`@agentforge/core`) | 零领域依赖微内核：SQLite `PlatformStore`、CAS、`handoff.v1`、DAG 调度、工作区原子提交、**统一四角色微内核 (`platform/roles/`)**、**Layer-1 执行器 (`platform/executors/`)**、**统一资源池引擎 (`platform/resources/`)**、单源注册表内核 (`registryKernel.ts`)、Layer-2A/2B 插件契约、核心驱动（`ffmpeg` / `ffprobe` / `chromium`）、`SkillResolver`、提示词方法论与控制面/Worker MCP 原语 | 严禁引用 `domains/*`、`resources/*`、`adapters/`、`presets/`、`video/`、`studio/` 或 `StoryboardSchema` |
| `resources/` (`@agentforge/resources`) | 解耦外部资源池工作区：具体 `ResourceAdapterPlugin` 实现（托管传输/二进制探针与权威 `canonicalTags`）以及规范 `schemaVersion: 5` 统一目录（[agentforge.resources.json](../resources/registry/agentforge.resources.json)，共 37 项资源，折叠 9 大功能池 + `category:role_executor`） | 零导入 `domains/*`、`adapters/`、`gateway/` |
| `gateway/` (`@agentforge/gateway`) | 极薄 4 工具 MCP 路由器；懒启动并热保活 `image`/`video`(`media`)/`modeling`/`game`/`control`，10 分钟空闲 TTL 自动回收，原生透传内联 PNG `ImageContent`，进程内直读受禁用门控保护的 `SKILL.md` | 零导入 `domains/*`、`host/`、`adapters/` |
| `adapters/` | 跨领域组装层：`createDefaultPlatformRuntime`、独立控制面 MCP（`controlMcp.ts`）与后台脱离式协调守护进程（`daemon.ts`） | 装配四域适配器与五大提供者注册表，不反向泄漏域内部注册表 |
| `domains/image/` (`@agentforge/image`) | 独立图像工作室：多源生图台账与幂等缓存、HTML/CSS/SVG 与模板精排（`imageWorkers.ts` / `image_template_coder`）、非破坏性图像编辑（含独立保留的 `extract_parallax_layers`、抠图、裁剪、拼图、对比）、多页系列、机器 QC、5 轴 `imageScorecard` 审片、交付报告与 `handoff.v1` | 零依赖 `video`/`modeling`/`game`；11 个域内 Skill（`domain/` + `styles/`） |
| `domains/video/` (`@agentforge/video`) | 独立视频工作室：`video-code/`（Remotion + Procedural Theater 3.0 + 0% 2.5D 门禁）、`video-diffusion/`（480p 草稿→核验→1080p 终片）、`videoWorkers.ts`（`video_world_architect`/`video_shot_coder`/`video_template_filler`）、非破坏性剪辑、音频母带与歌词同步、7 轴 `aestheticScorecard`（含 `narrativeArc`）与 23 个域内 Skill | 零依赖 `image`/`modeling`/`game`；物理清除 2.5D 与重复 `extract_parallax_layers` |
| `domains/modeling/` (`@agentforge/modeling`) | 独立 3D 建模工作室：程序化 GLB、Blender 5.3+ 统一 AST/冒烟校验与并行编码（`blenderWorker.ts`）、外部进程隔离 GPL `sculta-mcp` 与 `scultaWorker.ts`（`modeling_sculta_coder`）、PBR 贴图、`assetPacks` 预设、6 轴 `modelingScorecard` 审片与 14 个域内 Skill | 零依赖 `image`/`video`/`game`；GPL `sculta-mcp` 严格外部 OS 进程隔离 |
| `domains/game/` (`@agentforge/game`) | 独立游戏工作室：`GameEngineRegistry`、Godot 4.x 工作区驱动、`gameWorkers.ts`（`game_script_coder` / `game_scene_coder`）、GDScript 沙箱、无头与图形双轨验证、5 轴 `gameScorecard` 审片、切片门禁、发布导出与 8 个域内 Skill | 零依赖 `image`/`video`/`modeling`；单工作区单引擎锁定 |
| `host/` | 平台级资产：`host/roles/{director,visual_reviewer,worker}.AGENTS.md` 章程 + `host/skills/`（4 角色定位核心 Skill + 3 份跨领域平台/审片/编排指南，共 7 个） | 纳入内置技能发现 |
| `examples/style-packs/` | 可选方法论参考目录（`cinematic-motion/` 与 `static-visual/`） | **默认不自动加载**；风格技能均位于各域 `skills/styles/` |

### 2.3 自动化依赖边界守卫

[platform_boundary.test.ts](../tests-ts/unit/platform_boundary.test.ts) 在单测中自动强制守卫：
- `platform/` 严禁引用 `domains/*`、`resources/*`、`adapters/`、`presets/`、`video/`、`studio/` 或 `StoryboardSchema`，严禁 `fs.linkSync`/`fs.promises.link`。
- `resources/` 与 `gateway/` 严禁静态导入 `domains/*`、`adapters/`（`gateway/` 亦严禁导入 `host/`）。
- 四大域 `domains/{image,video,modeling,game}/src` 相互零源码依赖，且严禁硬编码跨领域工具路径（跨领域调用统一经 `ToolDriverRegistry`、`CAS` 或 `agentforge.handoff.v1`）。
- 历史单体入口（`host/mcp`、`domains/video/src/video-code/mcp` 等）保持物理清除状态。

---

## 3. 入口接入面：7 个 MCP Server、60 工具、13 资源与 4 套独立 CLI

### 3.1 7 个 MCP Server 拓扑总表

| MCP Server | 启动命令 / 入口 | 工具数 | 资源数 | 职责与特性 |
| --- | --- | ---: | ---: | --- |
| **`agentforge-gateway`** | `npm run mcp:gateway` ([gateway/src/server.ts](../gateway/src/server.ts)) | **4** | 代理全部 | 推荐唯一全局挂载（<=800 tok）；懒启动并热复用 `image`/`video`(`media`)/`modeling`/`game`/`control`，10 分钟空闲 TTL 回收，支持内联 PNG 直出与进程内直读 Skill |
| **`agentforge-control`** | `npm run mcp:control` ([adapters/controlMcp.ts](../adapters/controlMcp.ts)) | **8** | **3** | 跨领域 DAG 计划、创作项目、脱离式守护运行、CAS 产物验收、工作区乐观锁补丁、Director/Visual Reviewer 调度、源码指纹漂移检测与预检 |
| **`agentforge-worker`** | [platform/mcp/workerCli.ts](../platform/mcp/workerCli.ts) | **4** | **0** | 任务级受限 Worker MCP，启动时硬绑定 `{project, plan, task, attempt, stagingDir, allowedInputs}`，杜绝越权读写 |
| **`agentforge-image`** | `npm run mcp:image` ([domains/image/src/mcp/server.ts](../domains/image/src/mcp/server.ts)) | **8** | **2** | 独立图像生图/批生图/导入、HTML/模板精排与 `image_template_coder` 并行编码、9 种非破坏性编辑（含 `extract_parallax_layers`）、多页系列、机器 QC、5 轴视觉审片与 `handoff.v1` |
| **`agentforge-video`** | `npm run mcp:video` / `mcp:media` ([domains/video/src/mcp/server.ts](../domains/video/src/mcp/server.ts)) | **15** | **4** | Procedural Theater 3.0 代码视频（0% 2.5D）、扩散视频、音频母带/歌词、非破坏性剪辑、参考图对照、预览/终渲（保活 Remotion Bundle）、严格 QC、7 轴视觉审片与视频 Worker |
| **`agentforge-modeling`** | `npm run mcp:modeling` ([domains/modeling/src/mcp/server.ts](../domains/modeling/src/mcp/server.ts)) | **11** | **2** | 程序化/Blender 5.3/Sculta 建模、PBR 嵌入、Blender/Sculta 并行编码、棚拍/转台/批渲、6 轴视觉审片、`modeling_project` 生命周期与 `handoff.v1` |
| **`agentforge-game`** | `npm run mcp:game` ([domains/game/src/mcp/server.ts](../domains/game/src/mcp/server.ts)) | **10** | **2** | Godot 4.x 脚手架、GDScript 沙箱补丁与并行编码、多资产导入、无头/图形双轨验证、5 轴视觉审片、切片门禁、导出、交付报告与安全清理 |

**合计**：**7 个 MCP Server · 60 个唯一工具 · 13 个 `videocreator://*` 资源**。

### 3.2 各 Server 工具与资源清单

- **Gateway（4 工具）**：`domain_discover`（`list|inspect|evict`）、`domain_call`（路由 `image|video|media|modeling|game|control`）、`domain_resource`、`domain_skill`（支持 `tier` 与 `matchBrief`）。
- **Control Plane（8 工具 + 3 资源）**：`platform_capabilities`、`creation_project`、`plan_manage`（含 `resolve_gate`/`list_workflow_nodes`/`configure_workflow_nodes`/`dispatch_director`/`import_plan_draft`）、`run_control`（含 `dispatch_visual_review`）、`artifact_manage`、`patch_submit`、`get_server_info`、`preflight_check`；资源：`videocreator://platform-capabilities`、`videocreator://workflow-nodes`、`videocreator://plan-templates`。
- **Scoped Worker（4 工具）**：`worker_get_task_contract`、`worker_read_input_artifact`、`worker_stage_output`、`worker_submit_result`。
- **Image Studio（8 工具 + 2 资源）**：`image_env`、`image_catalog`、`image_project`、`image_ideation`、`image_prompt`、`image_generate`（`generate|batch_generate|import|render_html|render_template|author_batch`）、`image_edit`（`crop|upscale|fit_aspect|trim_border|remove_background|composite|extract_parallax_layers|contact_sheet|compare`）、`image_qc_and_handoff`（`inspect_tokens|verify_qc|visual_review|submit_review|approve_asset|export_handoff|import_handoff`）；资源：`videocreator://skills`、`videocreator://image-capabilities`。
- **Video Studio（15 工具 + 4 资源）**：`media_env`、`media_catalog`、`media_project`、`media_ideation`、`prompt_manage`、`storyboard_manage`、`shot_code`、`asset_manage`、`audio_manage`、`reference_manage`、`web_capture`、`media_produce`、`render_media`、`qc_and_report`、`worker_and_handoff`；资源：`videocreator://skills`、`videocreator://asset-packs`、`videocreator://resource-library`、`videocreator://tts-voices`。
- **Modeling Studio（11 工具 + 2 资源）**：`modeling_env`、`modeling_catalog`、`modeling_ideation`、`modeling_prompt`、`generate_glb`、`sculta_session`（`list_tools|eval|inspect|export|tx|author_batch`）、`apply_material`、`inspect_glb`（`glb|info|mesh_budget|sculta_verify|verify_blender_script|preview_sheet|verify_preview_receipt|qc|show_qc|visual_review`）、`render_studio_still`（`still|author_scene|author_batch|render_scene|turntable|convert|render_batch`）、`modeling_project`、`handoff_bundle`；资源：`videocreator://skills`、`videocreator://modeling-presets`。
- **Game Studio（10 工具 + 2 资源）**：`game_env`、`game_skills`、`game_ideation`、`game_prompt`、`godot_scaffold`、`godot_author`（`patch|author_batch`）、`godot_import_asset`、`godot_verify`（`workspace_lint|headless_check|visual_capture|capture_sheet|batch_check|export_readiness|visual_review|approve_slice|list_jobs|job_status|cancel_job`）、`godot_export`（`export_preset_upsert|export_release|export_debug|build_report|show_report|cleanup`）、`handoff_bundle`；资源：`videocreator://skills`、`videocreator://game-capabilities`。

### 3.3 独立 CLI 工具面

| 命令 | 入口文件 | 功能说明 |
| --- | --- | --- |
| `npm run vc:image --` | [domains/image/src/cli.ts](../domains/image/src/cli.ts) | 与 Image MCP 8 工具 1:1 JSON 对等（0 全局 MCP Token） |
| `npm run vc:video --` (`vc:media`) | [domains/video/src/cli.ts](../domains/video/src/cli.ts) | 与 Video MCP 15 工具 1:1 JSON 对等 |
| `npm run vc:modeling --` | [domains/modeling/src/cli.ts](../domains/modeling/src/cli.ts) | 与 Modeling MCP 11 工具 1:1 JSON 对等 |
| `npm run vc:game --` | [domains/game/src/cli.ts](../domains/game/src/cli.ts) | 与 Game MCP 10 工具 1:1 JSON 对等 |
| `npm run doctor` | [domains/video/src/video-code/cli.ts](../domains/video/src/video-code/cli.ts) | 环境依赖体检（Node >=22、FFmpeg、FFprobe、Chromium、SQLite 及可选工具） |
| `npm run validate:presets` | [domains/video/src/shared/resourceValidator.ts](../domains/video/src/shared/resourceValidator.ts) | 6 道资源入库门禁校验 |
| `npm run benchmark` | [domains/video/src/video-code/eval/runner.ts](../domains/video/src/video-code/eval/runner.ts) | 多类场景基准回归评估 |

---

## 4. 平台微内核（`platform/`）与统一四角色闭环实现

### 4.1 统一四角色微内核（`platform/roles/`）与三要素动态特化

平台将三大内置执行角色（`Director`、`Visual Reviewer`、`Worker`）全部收敛到零领域逻辑微内核，并与外部大脑门禁端口 `BrainGatePort` 共同构成四角色体系：

- **单一闭环执行内核**：[platform/roles/shared/roleKernel.ts](../platform/roles/shared/roleKernel.ts) 提供 `executePlatformRoleTask<TTask, TArtifact>`，统一执行：
  1. `1 + maxRepairAttempts` 有界尝试循环；
  2. 每轮执行成功后自动调用硬产物校验器（`validator.validate`）；
  3. 校验不通过时将阻断问题列表、修复提示（`repairPromptHint`）及可选视觉证据附件（`repairAttachments`）回流到下一轮 prompt；
  4. 零域内硬编码分支。
- **单一隔离包装配器**：[platform/roles/shared/bundleAssembler.ts](../platform/roles/shared/bundleAssembler.ts) 统一为 `Director`、`Visual Reviewer`、`Worker` 组装 `AGENTS.md`（默认对应 `host/roles/{director,visual_reviewer,worker}.AGENTS.md`）、`TASK_BRIEF.md`、`context/*`（支持 `inline` 与只读 `copy`）、经视觉优化预处理的 `attachments/*`（`REF_*` / `CAND_*`）、`skills/*` 与空 `mcp-config.json`。
- **全角色 `<baseRole>:<instance>` Skill 路由**：[platform/skills/resolver.ts](../platform/skills/resolver.ts) 支持对四类角色按 `baseRole:instance`（如 `director:video_story_ideator`、`worker:video_world_architect`、`visual_reviewer:video_story_critic`）精确匹配 `SKILL.md` 的 `targetRoles`（并自动兼容通用基角色 `director` / `worker` / `visual_reviewer`）。
- **四角色 × 四域完整映射矩阵**：

| 域 | Director 实例（`roles.director`） | Worker 实例（薄适配器 + 硬校验器） | Visual Reviewer 实例（`roles.visualReviewer`） | 结构化评分卡（任一轴 `< 6` 阻断） |
| --- | --- | --- | --- | --- |
| **Video** | `video_story_ideator`（ideation）<br/>`video_storyboard_architect`（refine/plan/storyboard） | `video_world_architect`（并发 1，`shots/_shared/<world>.tsx`）<br/>`video_shot_coder`（并行，0% 2.5D + 工艺密度 + `tsc`）<br/>`video_template_filler`（模板 props JSON） | `video_story_critic`（code_motion）<br/>`video_diffusion_critic`（diffusion） | **7 轴 `aestheticScorecard`**<br/>`openingHook`, `compositionDepth`, `identityCohesion`, `motionBeatEnergy`, `typographyIntegration`, `lightingFinish`, **`narrativeArc`** |
| **Image** | `image_art_director` | `image_template_coder`（自包含 HTML/CSS/SVG，禁外网脚本/样式） | `image_critic` | **5 轴 `imageScorecard`**<br/>`framingAspect`, `typographyAccuracy`, `materialLighting`, `seriesContinuity`, `cutoutCleanliness` |
| **Modeling** | `modeling_lead` | `blender_scene_coder`（Blender 5.3 AST + 640×360 冒烟自修）<br/>`modeling_sculta_coder`（Sculta 参数化脚本，经 `sculta_session(author_batch)`） | `modeling_lookdev_critic` | **6 轴 `modelingScorecard`**<br/>`geometryCraft`, `referenceFidelity`, `opticalSharpness`, `materialLighting`, `groundingCleanEdges`, `deliveryParity` |
| **Game** | `game_designer` | `game_script_coder`（`game-gdscript-logic` + GDScript 沙箱）<br/>`game_scene_coder`（`game-scene-shader` + TSCN/Shader 沙箱） | `game_playability_critic` | **5 轴 `gameScorecard`**<br/>`figureGroundReadability`, `hudSafeZones`, `hitboxAlignment`, `stateClarity`, `visualCohesion` |

### 4.2 正交 Layer-1 角色执行器层（`platform/executors/`）

- 5 个内置执行器适配器（`codex_cli`、`agy_cli`、`claude_cli`、`builtin_api`、`deterministic_local`）+ 可扩展 `RoleExecutorRegistry`，统一走 [runner.ts](../platform/executors/runner.ts) `runRoleExecutor`：
  - 单次会话 CLI 参数传递模型与思考强度（绝不篡改宿主机默认配置）；统一实现 `listModels()` + `validateModel()`（含 `supportedEfforts`）；
  - 通过 `{image,media,modeling,game}_env` 或 `platform_capabilities` 的 `list_models` / `switch_model`（4 种作用域：`executor` / `role_candidate` / `role_last_used` / `worker_allocation_set`）先实测探针、通过后立即原子落盘至 `agentforge.plugins.local.json`；
  - 全局配置彻底移除静态 `roles.workers.slots` 硬编码，保留读取历史 `.local.json` 向后兼容；`roles.director` 与 `roles.visualReviewer` 记录单元素 `lastUsed`，`roles.workers` 记录并发 `lastUsed.allocationSet` 驱动槽位池；
  - Zero-MCP 隔离（Codex 自动同步 `$CODEX_HOME/agentforge-worker.config.toml`，Claude 使用 `--strict-mcp-config --no-session-persistence --permission-mode dontAsk`，Agy 使用 `--sandbox` + 只读拒绝列表）、`sanitizeWorkerEnv` 凭据脱敏、`buildSafeSpawnInvocation` Windows `.cmd` 安全封装、`terminateProcessTree` 进程树清理、`WorkerCircuitBreaker` 熔断器与目录 diff 写边界审计。

### 4.3 存储、CAS、DAG、提示词方法论与统一资源池

- **`PlatformStore` & `ArtifactRegistry` & `WorkspaceRegistry`（`platform/core/`）**：17 张 SQLite 表（`control-plane.sqlite`，WAL 模式）、不可变 CAS 产物库（8 种状态）、`agentforge.handoff.v1` SHA-256 跨领域交接包、候选工作区原子提交与崩溃恢复、`projectRoots.ts` 仓外路径强守卫。
- **DAG 调度与工作流节点（`platform/orchestration/`）**：脱离式守护进程 `adapters/daemon.ts`、`ResourceSetRegistry`（五大 Layer-2B 提供者注册表对称投影真实 `requiredTools` 与 `enabled` 状态）、22 个工作流节点（支持 `direct_generate` 与 `guided_debug` 双创作模式）与跨领域 DAG 模板。
- **风格中立提示词工程（`platform/prompt/`）**：6 维清晰度入口评估（`direct_refine` / `guided_ideation` / `open_ideation`）、零截断 `userIntentAnchor` + `immutable` 编译保护、跨引擎 `executionTokens` 与 15 类静态 Linter 规则。
- **统一资源池与 63 个三层内置技能（`platform/resources/` + `resources/` + `platform/skills/`）**：
  - `resources/registry/agentforge.resources.json`（`schemaVersion: 5`，37 项资源，适配器权威 `canonicalTags`）与根 `agentforge.plugins.json`（`schemaVersion: 3`）无损互通，四域经 `resourceSubscription.ts` 声明式订阅；
  - **14 个 Layer-2A 5 要素 `ToolDriverPlugin`**（`ffmpeg`, `ffprobe`, `chromium`, `blender-3d`, `sculta-mcp`, `godot`, `godot-export-templates`, `manim`, `edge-tts`, `kokoro-local`, `openai-tts`, `asr-whisper`, `imagemagick`, `sox`）与 3 个已剔除默认池的诚实未适配 L0 空壳（`playwright-mcp`, `yt-dlp`, `python-audio`）；
  - **63 个内置 3 层技能**：`host/skills/`（7 个：4 角色核心 + 3 跨领域指南）、`domains/image/skills/`（11 个）、`domains/video/skills/`（23 个，含 `video-story-architecture`、`procedural-world-craft`）、`domains/modeling/skills/`（14 个）、`domains/game/skills/`（8 个，含 `game-gdscript-logic`、`game-scene-shader`）。

---

## 5. 四大独立领域子项目闭环实现详情

### 5.1 图像域（`domains/image/`）
- **生成与精排闭环**：支持 `external-brain-image-gen`、`agy-image`、`codex-image`、`comfyui-mcp` 等多源生图，内置 `ImageJobLedger`（`jobs/image-jobs.json`）、幂等缓存、失败切换、角色隔离 `references[]` 与 `fitMode` 尺寸对齐；精排支持 `render_html`、`render_template` 与 `author_batch`（薄适配器 `imageWorkers.ts` 驱动 `image_template_coder` 输出自包含 HTML/CSS/SVG 并有界自修）。
- **非破坏性编辑与多页系列**：保留独立完整的 9 种图像编辑动作（含 `extract_parallax_layers`、`remove_background`、`trim_border`、`fit_aspect`、`composite`、`contact_sheet`、`compare`），全部带 `derivedFromAssetId` / `editOperation` 血缘；内置 `series_upsert` / `series_bind_page` 多页一致管理。
- **验收与交付闭环**：`verify_qc` 确定性检查像素/尺寸/黑边/Alpha/哈希；`visual_review` 挂载 `context/image-review-brief.json` 经 `image_critic` 评 5 轴 `imageScorecard`；`submit_review` 同步执行 `< 6` 底线降级；`build_report` 输出带 `latestImageScorecard` 与 `deliveryGateStatus`（`delivery_approved` / `visual_review_failed` / `pending_visual_review` / `tech_qc_failed`）的 JSON + Markdown 报告。

### 5.2 视频域（`domains/video/`）
- **纯代码叙事轨道（`code_motion` · Procedural Theater 3.0 · 0% 2.5D 容忍）**：
  - 物理清除所有旧 2.5D 静图幻灯片路径（`hybrid_plate`、`plate_animated`、`ken_burns_drift`、`LayeredParallaxScene`、`ParallaxStage`、旧 2.5D 配方与 Video 域重复的 `extract_parallax_layers`）。
  - 新增故事与世界契约（`StoryBlueprintSchema`、`WorldEngineSpecSchema`、`ShotNarrativeSpecSchema`）与 Procedural Theater 3.0 原语（[proceduralTheater.tsx](../domains/video/src/video-code/remotion/primitives/proceduralTheater.tsx)：`createProceduralTexturePattern`、`sampleGlyphParticles`、`drawParticleGlyphs`、`LayeredDepthCanvas`、`drawProceduralTransitionMask`、`MorphPath2D`、`ProceduralCamera2D`），修复 WebGL/Three.js 逐帧重建、分段缓存键缺漏（升级 `version: 3`）与转场方向/接缝中点抽帧三项引擎缺陷。
  - 薄适配器 [videoWorkers.ts](../domains/video/src/videoWorkers.ts) 经 `worker_and_handoff` 驱动 `video_world_architect`（并发 1，写 `shots/_shared/<world>.tsx`）→ `video_shot_coder`（并行写 `shots/<id>.tsx`，挂载 `context/storyboard.snapshot.json` + `context/shared/*`，硬校验 0% 2.5D、程序化工艺密度、AST 沙箱与进程内 `tsc`，最多 2 轮有界自修）→ `video_template_filler`。
- **扩散视频轨道（`diffusion_cinema`）**：`VisualBibleLock` → 首尾帧锚点 → 480p 草稿 → `verify_clip`（冻帧/突变/频闪/锚点偏移检测）→ `approve_draft` → 1080p 终片晋级与 `diffusion/jobs.json` 跨进程台账。
- **渲染、严苛 QC 与 7 轴审片闭环**：支持分段缓存、禁用 Webpack 持久化缓存防磁盘膨胀、非破坏性素材剪辑（`trim_video` / `crop_image` / `slice_audio` / `extract_frame` / `speed_ramp_video` / `concat_clips` / `color_match`）、双遍 EBU R128 响度母带与歌词同步；`verify_qc(includeTripleSheets=true, strictDelivery=true)` 强制检验精确帧数、`code_animation_vitality`（0% 2.5D 阻断）、`procedural_craft_density`（程序化工艺密度阻断）与 4 张审片拼图；`visual_review` 挂载 `context/story-review-brief.json` 经 `video_story_critic` 评 **7 轴 `aestheticScorecard`（含 `narrativeArc`）**，全 7 轴共同参与 `minAxisScore`、`meanScore`、`passedFloor` 与 `ReportBuilder` 的 `deliveryGateStatus` 裁决。

### 5.3 3D 建模域（`domains/modeling/`）
- **多引擎建模与双工种 Worker**：支持 `builtin-procedural`、`blender-bpy`（Blender 5.3+ 合成器/EEVEE/Cycles 兼容层）与 `sculta-parametric`（外部进程隔离 GPL `sculta-mcp`）；单镜与批量 `blenderWorker.ts` 均已收口到统一 `executePlatformRoleTask` / `DefaultWorkerPoolRolePort` 闭环内核（AST + 640×360 冒烟帧自修），并新增 [scultaWorker.ts](../domains/modeling/src/scultaWorker.ts) 通过 `sculta_session(action="author_batch")` 落地 `modeling_sculta_coder` 工种闭环。
- **验收与交付闭环**：`inspect_glb` 覆盖二进制 GLB 2.0 校验、网格预算、Blender Python AST 检验、`qc` 与 `visual_review`（挂载 `compiled-modeling-spec.json` + `modeling-review-context.json`，经 `modeling_lookdev_critic` 评 **6 轴 `modelingScorecard`** 并阻断 `< 6` 分）；`buildModelingReport` 汇总 `modelingScorecard`、`deliveryGateStatus` 与全量 SHA-256 证据清单。

### 5.4 游戏域（`domains/game/`）
- **引擎隔离与双工种 Worker**：`GameEngineRegistry` 锁定单工作区单一引擎并级联阻断禁用引擎及其导出模板；[gameWorkers.ts](../domains/game/src/shared/gameWorkers.ts) 经 `godot_author(action="author_batch")` 驱动 `game_script_coder`（`game-gdscript-logic` + `game-godot-4`）与 `game_scene_coder`（`game-scene-shader` + `game-godot-4`），配合 `toolDriverIds: ["godot"]`、GDScript/TSCN/Shader 沙箱硬校验与原子回滚。
- **双轨验证、5 轴审片与发布门禁**：`workspace_lint`、`headless_check`（Dummy 渲染器）与真实图形会话 `visual_capture`/`capture_sheet` 严格分离（无图形会话诚实返回 `unavailable`，绝不伪报 `passed`）；`godot_verify(check="visual_review")` 自动挂载 `prompts/game-design-manifest.json` + `game-review-context.json`，经 `game_playability_critic` 评 **5 轴 `gameScorecard`** 并落盘至 `reviews.json`；`buildGameReport` 汇总 `gameScorecard`、`deliveryGateStatus` 与 SHA-256 防篡改验证。

---

## 6. 端到端闭环工作流

```mermaid
flowchart LR
    U["用户需求与素材<br/>(强制仓外 projectDir)"] --> P1["1. 策划与一阶段确认<br/>Director (&lt;domain&gt; 实例)<br/>3–4 差异化方案 + roleExecutionRoster -> Brain 停审选稿"]
    P1 --> P2["2. 提示词深化与共享底座<br/>expand_contract -> evaluate>=60 -> compile<br/>storyBlueprint/worldEngineSpec / visualBible / game-design-manifest"]
    P2 --> P3["3. 薄适配器并行编码 + 有界自修<br/>Unified WorkerPoolRolePort + roleKernel.ts<br/>实例 Skill + 只读 Context + 硬校验器 (0% 2.5D/HTML/AST/GDScript)"]
    P3 --> P4["4. 串行终渲 / 实机采图 + 机器 QC<br/>gpu_render 互斥锁 · 严格帧数/工艺密度/GLB/Headless+Capture"]
    P4 --> P5["5. 独立异构多模态终审与交付<br/>Visual Reviewer (&lt;domain&gt; 实例)<br/>四域 7/6/5/5 轴评分卡 (>=6) -> delivery_approved 报告 & cleanup"]
```

---

## 7. 架构演进里程碑（已完成）

1. **单源注册表内核与安全治理（Registry v3 → 统一资源池 v5）**：`platform/resources/` + 独立 `resources/` 工作区实现 `schemaVersion: 5` 统一目录（37 资源 + 权威 `canonicalTags`）与 `agentforge.plugins.json` v3 双向无损互通；全面落实 Option B 启用审批锁与 `registry-audit.jsonl` 审计。
2. **四域独立拆解（新增独立 `domains/image/`，原 `domains/media/` 规范为 `domains/video/`）**：确立 7 个 NPM Workspaces、7 个 MCP Server（60 工具 / 13 资源）与 4 套 0-Token CLI，由自动化依赖守卫锁死零交叉导入边界。
3. **三大内置平台角色统一微内核与 63 个三层 Skill 闭环**：统一 `executePlatformRoleTask` + `assembleWorkerBundle` + `<baseRole>:<instance>` 路由，消除 `platform/` 内域泄漏与全局静态 `roles.workers.slots` 耦合；补齐四域薄适配器、4 个新工种 Skill（`video-story-architecture`、`procedural-world-craft`、`game-gdscript-logic`、`game-scene-shader`）、`host/roles/worker.AGENTS.md` 章程以及四域结构化评分卡（7/6/5/5 轴）与交付报告全链路闭环。
4. **Video 纯代码 Procedural Theater 3.0 升级与 2.5D 物理清零**：物理移除 `hybrid_plate`/`plate_animated`/`ken_burns_drift`/`LayeredParallaxScene`/`ParallaxStage` 及 Video 重复的 `extract_parallax_layers`；修复 WebGL/Three.js 逐帧重建、分段缓存键与转场接缝三项引擎缺陷，并通过真实端到端纯代码叙事 MV 回归验证（`Director` → `video_world_architect` → 4 并发 `video_shot_coder` → 1080p 渲染 → 19/19 严格 QC 0% 2.5D → 异构 `agy-cli` 7 轴审片 `approve`）。
