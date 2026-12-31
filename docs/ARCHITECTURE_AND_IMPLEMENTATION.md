# AgentForge / VideoCreator 核心架构与系统实现规范

> 本文档为 **AgentForge（VideoCreator）** 项目的**核心架构权威规范**，完整定义系统的分层依赖边界（7 个 NPM Workspaces）、入口接入拓扑（7 个 MCP Server / 60 工具注册 [59 唯一名] / 19 资源 / 统一 `vc` 路由与 5 套 0-Token CLI）、**统一四角色闭环微内核与三要素动态特化模型**、**单层 Layer-1 执行器池（`executors`）与双层 Layer-2 统一资源池（`resources[]`：2A + 2B）的正式分离**、三层技能体系（磁盘 **86** 个内置 `SKILL.md`，v5 注册表已索引 86/86）、控制面与数据一致性机制、四大独立创作域闭环实现（`image` / `video` / `modeling` / `game`）、四域统一评分卡与交付门禁状态机、标准架构扩展规范以及**已完成的架构收尾与技术债**。
>
> **技术栈基线**：Node.js `>= 22.0.0`（内置 `node:sqlite`）、TypeScript 5.9、Biome 2.6、Vitest 5.1、MCP SDK 1.32、Zod 3.25、Remotion 4.0.549、React 19、Three.js 0.187、Playwright-core 1.66。

---

## 1. 系统定位与六条核心架构公理

**AgentForge / VideoCreator** 是一个**面向外部 AI Agent 的无头多领域创意编排平台（Headless Multi-Domain External-Agent Creative Orchestration Platform）**，面向四个完全独立解耦的创作域：

1. **图像域（`domains/image`）**：多源生图台账、HTML/CSS/SVG 精排与并行编码、9 种非破坏性图像编辑（含独立视差分层/抠图/拼图）、多页系列管理与 5 轴视觉审片。
2. **视频域（`domains/video`）**：纯代码 **Procedural Theater 3.0** 叙事与音乐视频（`code_motion`，0% 2.5D 静态幻灯片容忍）、锚点锁定扩散视频（`diffusion_cinema`）、音频母带/歌词同步、非破坏性剪辑与 7 轴视觉审片（含 `narrativeArc`）。
3. **3D 建模域（`domains/modeling`）**：程序化 GLB、Blender 5.3+ 写渲分离并行编码、外部进程隔离 GPL `sculta-mcp` 参数化建模与脚本并行编码、PBR 贴图嵌入与 6 轴视觉审片。
4. **游戏域（`domains/game`）**：Godot 4.x / GDScript 非破坏脚手架、共享底座搭建、GDScript 逻辑与 TSCN/Shader 场景并行编码、无头与图形双轨验证、5 轴视觉审片与版本匹配发布导出。

全仓遵守六条不可打破的核心架构公理：

1. **无内置大脑（External-Brain Only）**：平台不内置 LLM 对话大脑；用户交互、一阶段方案选稿门禁、Option B 资源启用审批与最终交付验收全部由外部主脑 Agent（Antigravity / Claude Code / Codex / Cursor 等）驱动。
2. **四域零耦合 + 零依赖微内核 + 解耦资源池**：`platform/`（`@agentforge/core`）对 `domains/*`、`resources/*`、`adapters/` 零依赖；`resources/`（`@agentforge/resources`）与 `gateway/`（`@agentforge/gateway`）对 `domains/*` 零依赖；四大创作域之间零源码交叉导入，跨领域资产流转只经不可变 CAS 产物库或 SHA-256 校验的 `agentforge.handoff.v1` 交接包。
3. **统一四角色闭环微内核 + 三要素动态实例特化**：`Director`、`Visual Reviewer`、`Worker` 全部收敛到零领域逻辑的单一闭环执行内核（[roleKernel.ts](../platform/roles/shared/roleKernel.ts)）与唯一隔离装配器（[bundleAssembler.ts](../platform/roles/shared/bundleAssembler.ts)），配合外部大脑门禁端口 `BrainGatePort` 构成四角色体系。各域不再维护重型重复调度器或全局静态 `roles.workers.slots`，而是通过**薄适配器 + ① Skill（软约束）+ ② Context 载荷（视野）+ ③ 产物契约与硬校验器（硬约束 + 有界自修）**动态特化不同专业实例。
4. **默认风格中立 + 6 维入口清晰度门禁 + 一阶段强制确认**：默认 `styleMode: "neutral_prompt_driven"` 不注入任何预设审美模板；风格皮肤全部作为按需技能存放在 `domains/{image,video,modeling,game}/skills/styles/`（`loadPolicy: on_demand`），支持零代码扩展；新创意启动须产出 3–4 差异化方案与 `roleExecutionRoster` 并经用户显式选稿确认（除非用户明确豁免）。
5. **统一单源资源治理与 Option B 审批锁**：全部外部工具、生图/生视频提供者、伴生 MCP、技能与执行器均受 `enabled: boolean` 门控；启用或变更必须显式传入 `userApprovedEnableToggle: true` 与 `approvalNote`，并写入 `registry-audit.jsonl` 审计日志，运行时对禁用资源严格抛出 `ResourceDisabledError`、绝不静默降级。
6. **仓外用户目录强隔离（`projectDir`）+ 0% 2.5D 纯代码门禁 + 双闭环交付门**：一切项目状态、构建缓存（含 Remotion `.cache/bundles` / `.cache/segments`）与成品严禁写入平台仓库，强制落入用户绝对路径 `projectDir`；视频域纯代码轨物理清零一切 2.5D 静图幻灯片路径；四域统一执行“机器确定性 QC + 独立异构多模态评分卡（任一轴 `< 6/10` 强制阻断 `approve`）”双闭环交付。

---

## 2. 系统总体分层架构与强依赖边界（7 Workspaces）

### 2.1 分层拓扑总图

```mermaid
flowchart TB
    Brain["External AI Brain (Antigravity / Claude Code / Codex / Cursor)"]

    subgraph Entry["接入与路由层 (7 MCP Servers · 60 工具注册 · 19 Resources · 统一 vc + 5 CLIs)"]
        GW["gateway/ · @agentforge/gateway<br/>极薄 4 工具 MCP 路由 (<=800 tok · 10min TTL · inFlight 防强杀)"]
        CTRL["adapters/controlMcp.ts<br/>跨领域控制面 MCP (8 工具 / 4 资源)"]
        DCLI["统一 vc 路由 + 5 套 0-Token CLI (Zod 同源校验)<br/>vc:image / vc:video / vc:modeling / vc:game / vc:control"]
    end

    subgraph Kernel["零领域依赖平台微内核 (platform/ · @agentforge/core)"]
        KCORE["core/<br/>PlatformStore (17 SQLite 表) · CAS (8 状态)<br/>handoff.v1 · WorkspaceRegistry · projectRoots"]
        KROLES["roles/ (统一四角色闭环微内核)<br/>BrainGatePort · DirectorRolePort · VisualReviewerRolePort · WorkerPoolRolePort<br/>roleKernel.ts (executePlatformRoleTask) · bundleAssembler.ts"]
        KEXEC["executors/ (正交 Layer-1 执行器层)<br/>codex_cli · agy_cli · claude_cli · builtin_api · deterministic_local<br/>Zero-MCP 隔离 · 熔断器 · 进程树清理 · 目录 diff 写审计"]
        KORCH["orchestration/ · prompt/ · skills/ · resources/<br/>DagScheduler · ResourceSetRegistry · 47 WorkflowNodes · 16 DAG Templates<br/>6 维提示词方法论 · SkillResolver (&lt;baseRole&gt;:&lt;instance&gt;) · 统一资源池 (v5)"]
    end

    subgraph ResPool["解耦外部资源池 (resources/ · @agentforge/resources)"]
        RCAT["agentforge.resources.json (schemaVersion 5)<br/>5 顶层池 · executors (L1 · 5) · compute (5) · resources (L2 · 35 / 9 类) · roles (4) · skills (86)"]
    end

    subgraph Domains["四大独立创作域 (相互零源码依赖)"]
        IMG["domains/image/ (@agentforge/image)<br/>Image MCP (8 工具 / 3 资源) · 14 Skills<br/>imageWorkers · imageEdit(含视差分层) · 5 轴 imageScorecard"]
        VID["domains/video/ (@agentforge/video)<br/>Video MCP (15 工具 / 5 资源) · 28 Skills<br/>Procedural Theater 3.0 (0% 2.5D) · Diffusion · videoWorkers · 7 轴 aestheticScorecard"]
        MOD["domains/modeling/ (@agentforge/modeling)<br/>Modeling MCP (11 工具 / 3 资源) · 20 Skills<br/>Blender 5.3 · Sculta(进程隔离) · blenderWorker/scultaWorker · 6 轴 modelingScorecard"]
        GAME["domains/game/ (@agentforge/game)<br/>Game MCP (10 工具 / 4 资源) · 17 Skills<br/>Godot 4.x · gameWorkers · 双轨验证 · 5 轴 gameScorecard"]
    end

    Brain --> GW
    Brain --> CTRL
    Brain --> DCLI
    GW -.懒启动/热保活子进程.-> IMG
    GW -.懒启动/热保活子进程.-> VID
    GW -.懒启动/热保活子进程.-> MOD
    GW -.懒启动/热保活子进程.-> GAME
    GW -.懒启动/热保活子进程.-> CTRL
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

### 2.2 7 个 NPM Workspaces 与配套目录职责

仓库根 [package.json](../package.json) 声明 7 个 Workspace，与 `adapters/`、`host/`、`examples/` 构成完整工程布局：

| 目录 / 包名 | 职责定位 | 强制依赖边界 |
| --- | --- | --- |
| `platform/` (`@agentforge/core`) | 平台零领域依赖微内核：SQLite `PlatformStore`、CAS、`handoff.v1`、DAG 调度、候选工作区原子提交、**统一四角色微内核 (`platform/roles/`)**、**Layer-1 执行器 (`platform/executors/`)**、**统一资源池引擎 (`platform/resources/`)**、单源注册表内核 (`registryKernel.ts`)、Layer-2A/2B 插件契约、核心驱动（`ffmpeg`/`ffprobe`/`chromium`）、`SkillResolver`、提示词方法论与 Scoped Worker MCP | 严禁导入 `domains/*`、`resources/*`、`adapters/`、`presets/`、`video/`、`studio/` 或 `StoryboardSchema`；严禁 `fs.linkSync`/`fs.promises.link` |
| `resources/` (`@agentforge/resources`) | 解耦外部 Layer-2 资源池工作区：具体 `ResourceAdapterPlugin`（托管二进制/传输探针与权威 `canonicalTags`）与规范 `schemaVersion: 5` 注册表（[agentforge.resources.json](../resources/registry/agentforge.resources.json)，5 个顶层池为 `executors` [5]、`compute` [5]、`resources[]` [35 项 / 9 类]、`roles` [4]、`skills` [86]） | 零导入 `domains/*`、`adapters/`、`gateway/` |
| `gateway/` (`@agentforge/gateway`) | 极薄 4 工具 MCP 路由器；懒启动并热保活 `image`/`video`/`modeling`/`game`/`control`，10 分钟空闲 TTL 自动回收，原生透传内联 PNG `ImageContent`，进程内直读受禁用门控保护的 `SKILL.md` | 零导入 `domains/*`、`host/`、`adapters/` |
| `adapters/` | 组合根、控制面入口与运维 CLI：`createDefaultPlatformRuntime`（[adapters/index.ts](../adapters/index.ts)）、独立控制面 MCP（[controlMcp.ts](../adapters/controlMcp.ts) / [controlCli.ts](../adapters/controlCli.ts)）、`vc:control` CLI（[controlToolCli.ts](../adapters/controlToolCli.ts)）、轻量化运维 CLI（[devCli.ts](../adapters/devCli.ts)：`doctor` / `validate:presets` / `benchmark`）与后台脱离式协调守护进程（[daemon.ts](../adapters/daemon.ts)） | 装配四域适配器与五大能力提供者注册表（注：目录名保留历史 `adapters/`，非工具驱动目录） |
| `domains/image/` (`@agentforge/image`) | 独立图像工作室：多源生图台账与幂等缓存、HTML/CSS/SVG 精排与 `imageWorkers.ts` 并行编码、9 种非破坏性编辑（含独立保留的 `extract_parallax_layers`）、多页系列、机器 QC、5 轴 `imageScorecard` 审片、交付报告与 `handoff.v1` | 零依赖 `video`/`modeling`/`game`；14 个域内 Skill（6 `domain/` + 8 `styles/`） |
| `domains/video/` (`@agentforge/video`) | 独立视频工作室：`video-code/`（Remotion + Procedural Theater 3.0 + 0% 2.5D 硬门禁）、`video-diffusion/`（按提供者配置生成草稿、核验并生成终片）、`videoWorkers.ts`、非破坏性剪辑、音频母带与歌词同步、7 轴 `aestheticScorecard`（含 `narrativeArc`）与交付报告 | 零依赖 `image`/`modeling`/`game`；**28** 个域内 Skill（19 `domain/` + 9 `styles/`）；已物理清除 2.5D 及重复 `extract_parallax_layers` |
| `domains/modeling/` (`@agentforge/modeling`) | 独立 3D 建模工作室：程序化 GLB、Blender 5.3+ 写渲分离并行（`blenderWorker.ts`）、外部进程隔离 GPL `sculta-mcp` 与 `scultaWorker.ts`、PBR 贴图、`assetPacks` 预设、6 轴 `modelingScorecard` 审片与交付报告 | 零依赖 `image`/`video`/`game`；**20** 个域内 Skill（10 `domain/` + 10 `styles/`）；GPL `sculta-mcp` 严格进程隔离 |
| `domains/game/` (`@agentforge/game`) | 独立游戏工作室：`GameEngineRegistry`、Godot 4.x 工作区驱动、`gameWorkers.ts`、GDScript/TSCN/Shader 沙箱、无头与图形双轨验证、5 轴 `gameScorecard` 审片、切片门禁与发布导出 | 零依赖 `image`/`video`/`modeling`；17 个域内 Skill（9 `domain/` + 8 `styles/`）；单工作区单引擎锁定 |
| `host/` | 平台通用资产：`host/roles/{director,visual_reviewer,worker}.AGENTS.md` 三角色默认章程 + `host/skills/`（4 角色定位核心 + 3 跨领域指南，共 7 个） | 纳入平台内置技能发现 |
| `.agents/` | 工作区级外部 Agent 自动发现镜像（`.agents/skills/` 仅含 `brain-worker-orchestration` 与 `videocreator-platform` 两个 `SKILL.md`，为 `host/skills/` 同名文件的 SHA-256 逐字节一致跟踪副本） | 供打开本仓的 Antigravity / Codex 等宿主自动发现平台入口路由与四角色编排指南（未镜像 `visual-qc-review`） |
| `examples/style-packs/` | 可选方法论参考目录（`cinematic-motion/` 与 `static-visual/`） | 默认不加载；所有风格皮肤统一位于各域 `skills/styles/` |

> **自动化依赖边界守卫**：[tests-ts/unit/platform_boundary.test.ts](../tests-ts/unit/platform_boundary.test.ts) 在每次测试运行时静态扫描全仓导入图，强制验证 `platform/`、`resources/`、`gateway/` 与四大域之间的单向零循环依赖边界，并确保历史单体入口（`host/mcp`、`domains/video/src/video-code/mcp` 等）永久清零。

---

## 3. 统一四角色闭环微内核（核心架构支柱）

Platform 将创意生产中的所有智能体活动抽象为 **4 个职责正交的角色端口**（[platform/contracts/roles.ts](../platform/contracts/roles.ts)），其中 3 个内置执行角色（`Director`、`Visual Reviewer`、`Worker`）共享**同一套闭环执行内核与隔离包装配器**，彻底消除域逻辑泄漏与重复调度代码。

### 3.1 四角色强类型端口总览

| 角色端口 | 核心源码 | 并发约束 | 核心职责与安全边界 |
| --- | --- | --- | --- |
| **`BrainGatePort`** | [platform/roles/brain/gatePort.ts](../platform/roles/brain/gatePort.ts) | 外部主脑驱动 | 统一裁决 6 类治理方法：Phase 1 提案选稿确认（`evaluateProposalGate`）、双创作模式停审门禁（`evaluateCreationMode`）、Option B 资源启用审批（`evaluateEnableApproval`）、最终成品验收（`evaluateDeliverableAcceptance`）、平台角色绕过软门禁（`evaluateRoleDispatchGate`）与溯源汇总（`summarizeRoleProvenance`） |
| **`DirectorRolePort`** | [platform/roles/director/dispatcher.ts](../platform/roles/director/dispatcher.ts) + [profileRegistry.ts](../platform/roles/director/profileRegistry.ts) | `maxConcurrency: 1`（`singleInstanceLock.ts` 串行互斥） | Zero-MCP 单实例策划/细化/规划/分镜，经 `DomainDirectorProfile` 路由域级实例、产出规范化、结构化硬校验与有界自修；输出 `proposals.json` / `refined-spec.json` / `plan-draft.json` / `storyboard.json` |
| **`WorkerPoolRolePort`** | [platform/roles/worker/poolDispatcher.ts](../platform/roles/worker/poolDispatcher.ts) + [slotRegistry.ts](../platform/roles/worker/slotRegistry.ts) | 按实例动态并发（1 ~ N，由 `lastUsed.allocationSet` 分配槽位） | Zero-MCP 并行生产池；彻底取消全局静态 `roles.workers.slots` 硬编码，由各域动态注册实例槽位并通过薄适配器传入 `contextFiles`、`designatedSkills`、`toolDriverIds`、`RoleTaskValidator` |
| **`VisualReviewerRolePort`** | [platform/roles/visual-reviewer/dispatcher.ts](../platform/roles/visual-reviewer/dispatcher.ts) + [profileRegistry.ts](../platform/roles/visual-reviewer/profileRegistry.ts) | `maxConcurrency: 1`（多模态硬门禁 + 异构模型家族提示） | Zero-MCP 独立多模态审片；通过 `DomainReviewProfile` 挂载域级上下文与 `REF_*`/`CAND_*` 视觉证据，强校验各域结构化评分卡、执行 `< 6/10` 阻断降级；非多模态执行器（`deterministic-local`）严禁签发 `approve` |

### 3.2 单一闭环执行内核与三要素动态实例特化模型

平台所有内置角色任务（无论 `Director`、`Visual Reviewer` 还是任意域的 `Worker`）均通过同一条 **“隔离装配 → 执行 → 硬校验 → 有界自修”** 闭环流水线运行：

```mermaid
flowchart LR
    Adapter["域内薄适配器 / RoleProfile<br/>(domains/*/src/roleProfiles.ts & *Workers.ts)"] --> Inputs

    subgraph Inputs["三要素动态特化输入"]
        S1["① Skill 软约束<br/>&lt;baseRole&gt;:&lt;instance&gt; 路由<br/>角色核心 + 域工种 + 按需风格"]
        S2["② Context 视野载荷<br/>只读 context/* (inline/copy)<br/>+ 预处理 attachments/REF_* & CAND_*"]
        S3["③ 产物契约与硬校验器<br/>RoleTaskValidator&lt;TTask, TArtifact&gt;<br/>+ 产物 Schema / AST / 冒烟 / 评分卡"]
    end

    Inputs --> ASM["assembleWorkerBundle<br/>(platform/roles/shared/bundleAssembler.ts)<br/>AGENTS.md · TASK_BRIEF.md · context/ · skills/ · 空 mcp-config.json"]
    ASM --> KERNEL["executePlatformRoleTask&lt;TTask, TArtifact&gt;<br/>(platform/roles/shared/roleKernel.ts · 1 + maxRepairAttempts)"]
    KERNEL --> EXEC["Layer-1 Executor (Zero-MCP)<br/>codex_cli / agy_cli / claude_cli / builtin_api / deterministic_local<br/>+ 进程树清理 + 写边界目录 diff 审计"]
    EXEC --> VAL{"RoleTaskValidator<br/>硬产物校验"}
    VAL -- "通过 (ok: true)" --> OUT["返回强类型 Artifact<br/>由域薄适配器原子回写项目/持久化"]
    VAL -- "拒绝 (ok: false, attempt &lt; max)" --> FB["自动拼装 Repair Prompt<br/>blockingIssues + repairPromptHint + repairAttachments"]
    FB --> KERNEL
    VAL -- "拒绝 (attempt == max)" --> FAIL["返回结构化失败与全量 blockingIssues<br/>零脏写入项目目录"]
```

**三要素职责清晰解耦**：
1. **① Skill（软约束 · 怎么做才好）**：由 [platform/skills/resolver.ts](../platform/skills/resolver.ts) 按 `<baseRole>:<instance>` 精准解析 3 层内置技能（角色核心 `always_for_role` + 域级工种 `auto_on_domain_task` + 按需风格 `on_demand`），写入沙箱 `skills/` 目录并在 `TASK_BRIEF.md` 中声明优先级（用户显式指令 > 域约束 > 风格皮肤）。
2. **② Context 载荷（视野边界 · 能看到什么）**：由 [bundleAssembler.ts](../platform/roles/shared/bundleAssembler.ts) 经 `RoleContextFileValue`（`inline` 文本或只读 `copy` 文件）与 [imageAttachmentPrep.ts](../platform/media-utils/imageAttachmentPrep.ts) 投喂，配合默认角色章程（[host/roles/director.AGENTS.md](../host/roles/director.AGENTS.md)、[host/roles/visual_reviewer.AGENTS.md](../host/roles/visual_reviewer.AGENTS.md)、[host/roles/worker.AGENTS.md](../host/roles/worker.AGENTS.md)）与空 `mcp-config.json`，实现只读上下文、授权路径写隔离（`allowedWritePrefixes: ["output"]`）和零宿主机记忆/凭据泄漏。
3. **③ 产物契约 + Validator（硬约束 · 交什么、错了打回）**：由 [roleKernel.ts](../platform/roles/shared/roleKernel.ts) 的 `executePlatformRoleTask` 在每轮执行后同步调用 `validator.validate`。未达标时把精确 `blockingIssues`、可操作 `repairPromptHint` 与新增视觉证物（如 Blender 冒烟渲染图 `repairAttachments`）回流到下一轮自修；全程校验通过后才由域薄适配器原子落盘至用户项目目录。

### 3.3 四角色 × 四域动态实例与统一评分卡全景矩阵

| 域 | Director 实例（5 个） | Worker 实例（10 个，薄适配器 + 硬校验器） | Visual Reviewer 实例（7 个） | 结构化评分卡（任一轴 `< 6/10` 阻断 `approve`） |
| --- | --- | --- | --- | --- |
| **Video** | `video_story_ideator`（ideation）<br/>`video_storyboard_architect`（refine / plan / storyboard） | `video_world_architect`（并发 1 → `shots/_shared/<world>.tsx`）<br/>`video_shot_coder`（并行 → `shots/<id>.tsx`，0% 2.5D + 工艺密度 + AST + `tsc`）<br/>`video_template_filler`（`props-patch.json`） | `video_story_critic`（code_motion）<br/>`video_diffusion_critic`（diffusion）<br/>`video_clip_critic` / `video_keyframe_critic` | **7 轴 `aestheticScorecard`**<br/>`openingHook` · `compositionDepth` · `identityCohesion` · `motionBeatEnergy` · `typographyIntegration` · `lightingFinish` · **`narrativeArc`** |
| **Image** | `image_art_director` | `image_template_coder`（自包含 HTML/CSS/SVG → `output/template.html`，禁止外网 `<script>`/`<link>`） | `image_critic` | **5 轴 `imageScorecard`**<br/>`framingAspect` · `typographyAccuracy` · `materialLighting` · `seriesContinuity` · `cutoutCleanliness` |
| **Modeling** | `modeling_lead` | `blender_scene_coder`（`output/scene.py`，Blender 5.3 AST + 可选 640×360 冒烟帧自修）<br/>`modeling_sculta_coder`（`output/<model>.sculta`，Sculta 静态语法与防注入校验）<br/>`modeling_html_showcase_coder`（离线 WebGL2 HTML 展示） | `modeling_lookdev_critic` | **6 轴 `modelingScorecard`**<br/>`geometryCraft` · `referenceFidelity` · `opticalSharpness` · `materialLighting` · `groundingCleanEdges` · `deliveryParity` |
| **Game** | `game_designer` | `game_world_architect`（并发 1，搭建 `project.godot`、InputMap、物理与音频总线、autoload）<br/>`game_script_coder`（`game-gdscript-logic` + `game-godot-4`，GDScript 2.0 沙箱校验）<br/>`game_scene_coder`（`game-scene-shader` + `game-godot-4`，TSCN/Shader 沙箱校验） | `game_playability_critic` | **5 轴 `gameScorecard`**<br/>`figureGroundReadability` · `hudSafeZones` · `hitboxAlignment` · `stateClarity` · `visualCohesion` |

> **评分卡数值强校验铁律**：四域 `normalize*Scorecard` 均拒绝 `null`、`""`、`false`、`NaN` 等伪数值静默转为 `0`，缺轴或类型非法直接触发 `roleKernel.ts` 有界自修；评分合法但任意一轴 `< 6/10` 时，`evaluateDomainVerdict` 自动将 `"approve"` 降级为 `"revise"`、注入 `blocking` 缺陷并回写 `affectedTargetIds`。

### 3.4 正交 Layer-1 角色执行器层（`platform/executors/`）

- **5 个内置单层 Layer-1 执行器插件（独立 `executors` 执行器池）**：`codex-cli`（`codex_cli`）、`claude-cli`（`claude_cli`）、`agy-cli`（`agy_cli`）、`builtin-api`（`builtin_api`，默认 `enabled: false`）、`deterministic-local`（`deterministic_local`），统一注册于 `RoleExecutorRegistry` 并位于 v5 顶层 `executors` 池（**不混入** Layer-2 `resources[]`，无重复 `role_executor_*` 空壳适配器，同样受 Option B 审批锁与 `registry-audit.jsonl` 管控）。
- **统一运行底座（[runner.ts](../platform/executors/runner.ts) `runRoleExecutor`）**：
  - 按次会话 CLI 参数透传模型与思考强度（`supportedEfforts`；Codex 通过 `--effort` 传入，多模态附件经 `-i` 直挂并禁用重复 `view_image`），绝不污染宿主机全局 CLI 配置；
  - **按沙箱模式分级的 Zero-MCP 隔离（`read-only` vs `workspace-write`，[isolation.ts](../platform/executors/isolation.ts)）**：
    - `codex_cli` 自动同步 `$CODEX_HOME/agentforge-worker.config.toml`（禁用全部用户 MCP/插件与记忆，按 `read-only` / `workspace-write` 隔离执行）；
    - `claude_cli` 使用 `--strict-mcp-config --no-session-persistence --disable-slash-commands --permission-mode dontAsk`，多模态模式下保留 `Read`，仅在 `workspace-write` 时按需开放 `Write`/`Edit` 并全程禁用 `Bash`/`WebFetch`/`WebSearch`；
    - `agy_cli` 使用 `--sandbox --disable-slash-commands` + `allowNonWorkspaceAccess: false`，全程拒绝 `command(*)`/`read_url(*)`/`execute_url(*)`/`mcp(*)`，在 `workspace-write` 下启用 `--mode accept-edits` 放开工作区写文件，在 `read-only` 下连同 `write_file(*)` 一并拒绝；
  - **自适应静默看门狗、结构化尝试轨迹与进度透出（[runner.ts](../platform/executors/runner.ts) + [roleProgress.ts](../platform/roles/shared/roleProgress.ts) + `RoleAttemptTraceEntry`）**：`resolveEffectiveIdleTimeoutSec` 对非流式深思 CLI（`codex_cli`/`agy_cli` 在 `high`/`xhigh`/`max`/`ultra` 强度下）自动按墙钟超时比例扩展空闲预算、防止深思阶段误杀，同时对流式 CLI（`claude_cli`）保持快速卡死检测；支持按次尝试落盘 JSONL 流式日志（`logs/attempt-<n>-<executor>.jsonl`，记录 `agentforge.runner.start` / `idle_timeout` / `wall_timeout`）并通过 `stderr` 输出不污染 `stdout` JSON 协议的紧凑进度事件；配合 `buildSafeSpawnInvocation` Windows `.cmd` 安全封装、`sanitizeWorkerEnv` 凭据脱敏、`terminateProcessTree` 跨平台进程树清理、`WorkerCircuitBreaker` 熔断器与目录 diff 写边界审计（[audit.ts](../platform/executors/audit.ts)）。
- **无权重偏好模型切换与并发槽位（[modelSwitch.ts](../platform/roles/shared/modelSwitch.ts) + [slotConfig.ts](../platform/roles/shared/slotConfig.ts)）**：
  - `roles.director` 与 `roles.visualReviewer` 记录单元素 `lastUsed`；`roles.workers` 记录并发 `lastUsed.allocationSet` 直接驱动槽位池（无任何平台拍脑袋权重）；
  - 经 `platform_capabilities` 或 `{image,media,modeling,game}_env` 执行 `list_models` / `switch_model`（4 种作用域：`executor` / `role_candidate` / `role_last_used` / `worker_allocation_set`），先实测探针验证模型可用性，通过后原子落盘至 `resources/registry/agentforge.resources.local.json`。
  - 审片阶段自动检测主脑/Worker 与 Visual Reviewer 的模型家族，当同源时发出异构审查建议（Heterogeneous Review Advisory）。

---

## 4. 统一资源池（v5）、双层插件体系与三层技能架构

### 4.1 解耦统一资源池与单源注册表内核

- **规范 v5 注册表**。`resources/` 工作区维护 `schemaVersion: 5` 的注册表，本机配置使用 Git 忽略的 `resources/registry/agentforge.resources.local.json`。注册表定义 **5 个顶层池**：`executors`（5 个 L1 角色执行器）、`compute`（5 个算力后端）、`resources[]`（**35 项 L2 资源 / 9 类**，由对应 `ResourceAdapterPlugin` 定义权威 `canonicalTags`）、`roles`（4 个角色）与 `skills`（86 项索引）。[resources/registry/agentforge.resources.json](../resources/registry/agentforge.resources.json)
- **35 项 Layer-2 资源完整分布（9 大类别，标明默认 `on`/`off` 状态）**：
  - `category:image_provider`（5 项单类别）：`external-brain-image-gen`（on）、`agy-image`（on）、`codex-image`（off）、`comfyui-mcp`（off）、`muse-image`（on）
  - `category:video_provider`（3 项单类别）：`kling-cli`（off）、`comfyui-video-mcp`（off）、`muse-video2`（off）
  - `category:image_provider` + `category:video_provider`（2 项双类别）：`google-flow`（off，`google_flow_http_api`，Flow2API Gemini v1beta，`FLOW2API_BASE_URL` / `FLOW2API_API_KEY`，可选 `FLOW2API_IMAGE_MODEL` / `FLOW2API_VIDEO_MODEL`，`maxConcurrency: 5`）、`comfyui-http`（off，`comfyui_http`，通过算力会话运行 HTTP 工作流，默认算力后端为 `local`）
  - `category:modeling_tool`（2）：`blender-3d`（off）、`sculta-mcp`（off，`config.probeArgs: ["--version"]`）
  - `category:browser_capture`（1）：`chromium`（on）
  - `category:audio_tool`（5）：`edge-tts`（on）、`kokoro-local`（off）、`openai-tts`（off）、`asr-whisper`（off）、`sox`（off）
  - `category:media_tool`（5）：`ffmpeg`（on）、`ffprobe`（on）、`manim`（off）、`imagemagick`（off）、`matte-cutout`（off）
  - `category:game_tool`（2）：`godot`（off）、`godot-export-templates`（off）
  - `category:code_engine`（5）：`remotion-core`（on）、`animation-primitives`（on）、`remotion-motion-ecosystem`（on）、`lucide-icons`（on）、`remotion-three-3d`（on）
  - `category:asset_pack`（5）：`builtin-modeling-presets`（on）、`builtin-game-presets`（on）、`builtin-production-presets`（on）、`builtin-library-top40`（on）、`builtin-methodology-packs`（off）
- **`compute` 算力池**包含默认启用的 `local`，以及默认禁用的 `colab-gpu-t4`、`colab-gpu-l4`、`colab-gpu-a100`、`colab-gpu-g4`。
- **声明式域订阅**：四大域各自维护 `domains/{image,video,modeling,game}/src/resourceSubscription.ts`，只订阅所属域所需 Layer-2 资源标签集合，按需拉取探针与配置切片（共享 Layer-1 执行器池不在域订阅中重复登记）。
- **Option B 审批锁与标签级启停（`disabledTags`）**：每个资源保留顶层 `enabled` 作为总闸，并支持可选的 `disabledTags`（仅允许 `category:*`、`domain:*`、`capability:*`，禁止禁用 `transport:*` 与 `governance:*`），在不把状态塞进无状态 Layer-2A 驱动的前提下实现按类别/域/能力细粒度启停；新增或开启任意 `enabled: true` 资源、执行器，或在已启用资源上变更 `disabledTags`（按 `id#tag` 粒度 diff），均须附带用户确认标记（`userApprovedEnableToggle: true` + `approvalNote`）并追加写入 `<dataRoot>/registry-audit.jsonl`；未启用项在运行时一律抛出 `ResourceDisabledError`。

### 4.2 Layer-2A 工具驱动与 Layer-2B 能力提供者

- **Layer-2A `ToolDriverPlugin`（共 17 个，含 15 个本地及域内驱动与 2 个 HTTP 平台驱动）**：`ffmpeg`（on）、`ffprobe`（on）、`chromium`（on）、`edge-tts`（on）。其余 11 个本地及域内驱动对应的工具默认禁用，包括`blender-3d`、`sculta-mcp`、`godot`、`godot-export-templates`、`manim`、`kokoro-local`、`openai-tts`、`asr-whisper`、`imagemagick`、`sox`、`matte-cutout`。两个 HTTP 驱动 `google-flow-http`（[googleFlowDriver.ts](../platform/drivers/googleFlowDriver.ts)，支撑双类别 `google-flow` 的 Gemini v1beta 生图/生视频与 Flow 图像工具）和 `colab-http-compute`（[colabComputeDriver.ts](../platform/drivers/colabComputeDriver.ts)）分别支持默认禁用的 `google-flow` 资源与 Colab 远程算力后端。全部实现 `probe`、`invoke`、`verifyArtifact`、`getCompatProfile`、`workerSkillRefs`。3 个尚未适配的 L0 空壳（`playwright-mcp`、`yt-dlp`、`python-audio`）保持移出默认池，若被手动添加则诚实上报 `status: "unimplemented_slot"` / `"blocked"`。
- **Layer-2B `CapabilityProviderPlugin`（五大能力注册表）**：`ImageProviderRegistry`、`VideoGenProviderRegistry`、`TtsProviderRegistry`、`ModelingProviderRegistry`、`GameEngineRegistry`，对称投影真实 `requiredTools` 与 `enabled` 状态至 `ResourceSetRegistry`，并支持按 `gpu_render` 等资源锁防冲突调度。

### 4.3 三层内置技能体系（v5 已索引 86/86）

内置技能分为以下三层。v5 注册表的 `skills.entries` 已索引全部 **86 个 `SKILL.md`**。

| 归属 | 角色定位 / 指南 | 风格中立域级编排与工种（`domain/`） | 按需风格皮肤（`styles/`） | 小计 |
| --- | ---: | ---: | ---: | ---: |
| **`host/skills/`** | 4（`role-{brain,director,visual-reviewer,worker}-core`）+ 3（`videocreator-platform`、`brain-worker-orchestration`、`visual-qc-review`） | — | — | **7** |
| **`domains/image/skills/`** | — | 6 | 8 | **14** |
| **`domains/video/skills/`** | — | 19（含 `video-story-architecture`、`procedural-world-craft`） | 9（含 `style-pixel-cinema-hd2d` 及 4 项新增参考蒸馏风格） | **28** |
| **`domains/modeling/skills/`** | — | 10（含 `3d-webgl-html-showcase`） | 10（含 5 项新增参考蒸馏风格） | **20** |
| **`domains/game/skills/`** | — | 9（含 `game-gdscript-logic`、`game-scene-shader`） | 8（含 3 项新增参考蒸馏风格） | **17** |
| **合计** | **7** | **44** | **35** | **86** |

每个域的 `skills/` 下**严格仅允许两个子目录**（`domain/` 与 `styles/`）；所有 `SKILL.md` 具备结构化 YAML Frontmatter（`domain`、`kind`、`targetRoles`、`taskModes`、`loadPolicy`、`styleKeywords`）。未命中风格词且用户未指定 `styleSkills` 时，系统严格处于 `styleMode: "neutral_prompt_driven"`，完全遵循用户原始提示词执行。

---

## 5. 接入层、控制面微内核与数据一致性机制

### 5.1 7 个 MCP Server（60 工具注册 / 59 唯一名 / 19 资源）与统一 `vc` + 5 套 0-Token CLI

| MCP Server | 启动命令 / 入口 | 工具数 | 资源数 | 职责定位 |
| --- | --- | ---: | ---: | --- |
| **`agentforge-gateway`** | `npm run mcp:gateway`（根 [.mcp.json](../.mcp.json) 默认挂载，[gateway/src/server.ts](../gateway/src/server.ts)） | **4** | 代理全部 | **推荐唯一全局挂载**（<=800 tok）：`domain_discover`（`list\|inspect\|evict`）、`domain_call`、`domain_resource`、`domain_skill`；全量透传宿主进程 `env`、在途 `inFlightCount` 防强杀保活（10min 空闲 TTL）、透传子进程 `stderr` 进度与报错、原生直出内联 PNG |
| **`agentforge-control`** | `npm run mcp:control`（[adapters/controlMcp.ts](../adapters/controlMcp.ts)） | **8** | **4** | 跨领域 DAG 控制面：`platform_capabilities`、`creation_project`、`plan_manage`、`run_control`、`artifact_manage`、`patch_submit`、`get_server_info`、`preflight_check`；资源：`platform-capabilities` / `resource-cards` / `workflow-nodes` / `plan-templates` |
| **`agentforge-worker`** | [platform/mcp/workerCli.ts](../platform/mcp/workerCli.ts) | **4** | **0** | 单次任务尝试受限 MCP：`worker_get_task_contract`、`worker_read_input_artifact`、`worker_stage_output`、`worker_submit_result` |
| **`agentforge-image`** | `npm run mcp:image`（[domains/image/src/mcp/server.ts](../domains/image/src/mcp/server.ts)） | **8** | **3** | `image_env`、`image_catalog`、`image_project`、`image_ideation`、`image_prompt`、`image_generate`、`image_edit`、`image_qc_and_handoff`；资源：`skills` / `image-capabilities` / `resource-cards` |
| **`agentforge-video`** | `npm run mcp:video`（[domains/video/src/mcp/server.ts](../domains/video/src/mcp/server.ts)） | **15** | **5** | `media_env`、`media_catalog`、`media_project`、`media_ideation`、`prompt_manage`、`storyboard_manage`、`shot_code`、`asset_manage`、`audio_manage`、`reference_manage`、`web_capture`、`media_produce`、`render_media`、`qc_and_report`、`worker_and_handoff`；资源：`skills` / `asset-packs` / `resource-library` / `tts-voices` / `resource-cards` |
| **`agentforge-modeling`** | `npm run mcp:modeling`（[domains/modeling/src/mcp/server.ts](../domains/modeling/src/mcp/server.ts)） | **11** | **3** | `modeling_env`、`modeling_catalog`、`modeling_ideation`、`modeling_prompt`、`generate_glb`、`sculta_session`、`apply_material`、`inspect_glb`、`render_studio_still`、`modeling_project`、`handoff_bundle`；资源：`skills` / `modeling-presets` / `resource-cards` |
| **`agentforge-game`** | `npm run mcp:game`（[domains/game/src/mcp/server.ts](../domains/game/src/mcp/server.ts)） | **10** | **4** | `game_env`、`game_skills`、`game_ideation`、`game_prompt`、`godot_scaffold`、`godot_author`、`godot_import_asset`、`godot_verify`、`godot_export`、`handoff_bundle`；资源：`skills` / `game-capabilities` / `game-presets` / `resource-cards` |

对应统一 `npm run vc -- <domain> <tool>` 路由与 5 套与 MCP 100% 共享 Zod Schema 校验、自动生成 `<tool> --help`、统一 `McpErrorEnvelope` 错误信封与统一 `dataRoot`（默认 `.local/agentforge`，按 `--data-root` > `AGENTFORGE_<DOMAIN>_DATA_ROOT` > `AGENTFORGE_DATA_ROOT` 解析，视频域使用 `AGENTFORGE_VIDEO_DATA_ROOT`）的 **0-Token 独立 CLI**：`npm run vc:image --`、`npm run vc:video --`、`npm run vc:modeling --`、`npm run vc:game --`、`npm run vc:control --`；全部 stdio MCP 入口统一经 `runStdioMcpServer` 处理 `SIGINT`/`SIGTERM`/`stdin EOF` 干净退出；辅以轻量化 [adapters/devCli.ts](../adapters/devCli.ts)（`npm run doctor`、`npm run validate:presets`、`npm run benchmark`，已物理退役旧 `video-code/cli.ts`）。

### 5.2 控制面状态机、原子提交与提示词编排基础设施

1. **SQLite 事务与协调租约（[platform/core/store.ts](../platform/core/store.ts)）**：`control-plane.sqlite`（WAL 模式，**17 张核心表**）为跨领域控制面唯一真值；`adapters/daemon.ts` 持有单例 `coordinator_leases` 心跳租约；资源写锁（`workspace:<kind>:<projectId>:<workspaceId>`）与执行器配额经 `BEGIN IMMEDIATE` 原子获取。
2. **不可变 CAS 产物库与 `agentforge.handoff.v1`**：产物按 `artifacts/cas/<aa>/<sha256>` 存储，贯穿 8 种显式生命周期状态（`staged` → `candidate` → `verified` / `recorded` / `conflict` → `accepted` / `rejected` / `superseded`）；跨领域交接通过含 `ImageHandoffMetadataSchema` / `ModelingHandoffMetadataSchema` 与逐文件 SHA-256 校验的 `agentforge.handoff.v1` 包完成。
3. **候选目录验证与原子交换**：所有适配器与 Worker 只写暂存区；协调器在 `workspace-candidates/<commitId>/` 应用补丁、执行工作区校验并通过 SQLite Fencing 后才原子交换，崩溃重启由 `recoverPendingWorkspaceCommits` 自动恢复。
4. **47 个内置工作流节点、16 套 DAG 模板与双创作模式**：[workflowNodeRegistry.ts](../platform/orchestration/workflowNodeRegistry.ts) 定义跨 9 个阶段（`ideation` / `setup` / `reference` / `authoring` / `audio` / `preview` / `render` / `qc` / `delivery`）的 **47 个工作流节点**，配合 [planTemplates.ts](../platform/orchestration/planTemplates.ts) 的 **16 套 DAG 模板**（含 `dag-image-to-game-2d-slice`），支持 `direct_generate`（全自动）与 `guided_debug`（在每个可控门禁暂停并由 `plan_manage(action="resolve_gate")` 放行）双创作模式。
5. **风格中立 6 维提示词方法论（[platform/prompt/methodology.ts](../platform/prompt/methodology.ts)）**：6 维双语清晰度门禁区分 `direct_refine` / `guided_ideation` / `open_ideation`，通过 `userIntentAnchor` + `preservedUserConstraints` + `immutable` 编译保护防止截断用户意图，并按引擎分流简洁 `executionTokens`（`forDiffusion` / `forRemotion` / `forBlender` / `forGodot` / `forVisualReviewer`）与 `antiDriftNegatives`。

---

## 6. 四大独立创作域闭环架构实现

### 6.1 图像域（`domains/image/`）
- **生成与精排闭环**：支持 `external-brain-image-gen`、`agy-image`、`codex-image`、`comfyui-mcp`、`muse-image`、`google-flow` 和 `comfyui-http` 多源生图，配备持久化作业台账（`jobs/image-jobs.json`）、幂等缓存、熔断切换、角色隔离 `references[]` 与 `fitMode` 尺寸对齐；精排支持 `render_html`、`render_template` 与 `author_batch`（薄适配器 [imageWorkers.ts](../domains/image/src/imageWorkers.ts) 驱动 `image_template_coder`，强制零外网脚本/样式并支持 `stageOnDryRun` 与有界自修）。
- **非破坏性编辑与多页系列**：独立保留完整的 9 种图像编辑动作（含 `extract_parallax_layers`、`remove_background`、`trim_border`、`fit_aspect`、`composite`、`contact_sheet`、`compare`），所有衍生资产带 `derivedFromAssetId` / `editOperation` 血缘；内置 `series_upsert` / `series_bind_page` 保障多页套图一致。
- **双闭环验收**：`verify_qc` 检验分辨率、画幅、黑边、Alpha 与哈希；`visual_review` 挂载 `context/image-review-brief.json` 经 `image_critic` 评 5 轴 `imageScorecard`；`submit_review` 同样强制 `< 6` 底线降级；[imageWorkspace.ts](../domains/image/src/imageWorkspace.ts) `buildProjectReport` 输出含 `latestImageScorecard` 与 `deliveryGateStatus` 的 JSON/Markdown 交付报告。

### 6.2 视频域（`domains/video/`）
- **纯代码叙事轨（`code_motion` · Procedural Theater 3.0 · 0% 2.5D 容忍）**：
  - 彻底物理移除一切 2.5D 静态图幻灯片路径（`hybrid_plate`、`plate_animated`、`ken_burns_drift`、`LayeredParallaxScene`、`ParallaxStage`、旧 2.5D 配方与 Video 域重复的 `extract_parallax_layers`）。
  - 叙事与共享世界契约（`StoryBlueprintSchema`、`WorldEngineSpecSchema`、`ShotNarrativeSpecSchema`）配合 **Procedural Theater 3.0 原语**（[proceduralTheater.tsx](../domains/video/src/video-code/remotion/primitives/proceduralTheater.tsx)：`createProceduralTexturePattern`、`sampleGlyphParticles`、`drawParticleGlyphs`、`LayeredDepthCanvas`、`drawProceduralTransitionMask`、`MorphPath2D`、`ProceduralCamera2D`、`GenerativeWorldShader`、`Procedural3DStage`），确保 WebGL/Three.js GPU 资源跨帧复用、分段缓存键（`version: 3`）纳入 `themeOverrides`/`lookPreset`/`beatBpm`、转场方向（`outgoingTransition`）与接缝中点（`seam`）抽帧严格准确。
  - 薄适配器 [videoWorkers.ts](../domains/video/src/videoWorkers.ts) 经 `worker_and_handoff` 驱动三工种流水线：`video_world_architect`（并发 1，写 `shots/_shared/<world>.tsx`）→ `video_shot_coder`（并行写 `shots/<id>.tsx`，挂载 `context/storyboard.snapshot.json` + `context/shared/*`，硬检验 0% 2.5D、程序化工艺密度、AST 沙箱与进程内 `tsc`，最多 2 轮自修）→ `video_template_filler`。
- **扩散视频轨（`diffusion_cinema`）**：`VisualBibleLock` → 首尾帧锚点 → 按提供者配置生成草稿 → `verify_clip`（冻帧/频闪/突变/锚点偏移检测）→ `approve_draft` → 按提供者能力生成终片，由 `<projectDir>/diffusion/jobs.json` 跨进程原子追踪。
- **渲染、严苛 QC 与 7 轴审片闭环**：支持分段缓存、禁用 Webpack 持久化缓存防磁盘膨胀、非破坏性媒体剪辑（`trim_video` / `crop_image` / `slice_audio` / `extract_frame` / `speed_ramp_video` / `concat_clips` / `color_match` / `upscale_image`）、双遍 EBU R128 响度母带与歌词同步；`verify_qc(includeTripleSheets=true, strictDelivery=true)` 强制校验精确帧数、`code_animation_vitality`（0% 2.5D 阻断）、`procedural_craft_density` 与 4 张审片图；`visual_review` 挂载 `context/story-review-brief.json` 经 `video_story_critic` 评 **7 轴 `aestheticScorecard`（含 `narrativeArc`）**，全 7 轴参与 [report.ts](../domains/video/src/video-code/report.ts) 的 `minAxisScore`、`meanScore`、`passedFloor`、Markdown 表与 `deliveryGateStatus` 裁决。

### 6.3 3D 建模域（`domains/modeling/`）
- **多引擎建模与三工种闭环**：覆盖 `builtin-procedural`、`blender-bpy`（Blender 5.3+ 合成器/EEVEE/Cycles 兼容层）与 `sculta-parametric`（外部 OS 进程隔离 GPL `sculta-mcp`）；单镜与批量 [blenderWorker.ts](../domains/modeling/src/blenderWorker.ts) 全部收口到统一 `executePlatformRoleTask` / `DefaultWorkerPoolRolePort` 内核（AST + 640×360 冒烟帧自修），[scultaWorker.ts](../domains/modeling/src/scultaWorker.ts) 通过 `sculta_session(action="author_batch")` 完成 `modeling_sculta_coder` 参数化脚本编码、静态防注入校验与有界自修，`modeling_html_showcase_coder` 负责离线 WebGL2 HTML 展示（保持 Modeling MCP 11 工具与 `< 3500` tok 预算）。
- **渲染互斥、质检与 6 轴审片闭环**：并行编码与串行渲染彻底分离（跨进程 `gpu_render` 锁防显存 OOM）；`inspect_glb` 覆盖 GLB 2.0 结构/网格预算、Blender 脚本校验、`qc` 与 `visual_review`（挂载 `compiled-modeling-spec.json` + `modeling-review-context.json`，经 `modeling_lookdev_critic` 评 **6 轴 `modelingScorecard`**）；[report.ts](../domains/modeling/src/shared/report.ts) 输出 `modelingScorecard`、`deliveryGateStatus` 与全量 SHA-256 证据清单。

### 6.4 游戏域（`domains/game/`）
- **单工作区单引擎与三工种闭环**：`GameEngineRegistry` 锁定单工作区单一引擎并级联禁用依赖模板；[gameWorkers.ts](../domains/game/src/shared/gameWorkers.ts) 经 `godot_author(action="author_batch")` 先由 `game_world_architect` 搭建共享底座，再分派 `game_script_coder`（`game-gdscript-logic` + `game-godot-4`）与 `game_scene_coder`（`game-scene-shader` + `game-godot-4`），挂载 `toolDriverIds: ["godot"]`、GDScript/TSCN/Shader 沙箱硬校验与提交前失败回滚。
- **诚实双轨验证、5 轴审片与发布门禁**：`workspace_lint`、`headless_check`（Dummy 渲染器）与真实图形会话 `visual_capture`/`capture_sheet` 严格分离（无图形会话诚实返回 `unavailable`，绝不伪报 `passed`）；`godot_verify(check="visual_review")` 优先挂载 `prompts/game-design-manifest.json` + `game-review-context.json`，经 `game_playability_critic` 评 **5 轴 `gameScorecard`** 并落盘至 `reviews.json`；[gameReport.ts](../domains/game/src/shared/gameReport.ts) 输出 `gameScorecard`、`deliveryGateStatus` 与 SHA-256 防篡改验证；发布导出前强制校验 `export_presets.cfg`、版本精确匹配的导出模板及最新切片验收回执。

---

## 7. 端到端闭环工作流与统一交付门禁状态机

### 7.1 四角色端到端协作主干

```mermaid
flowchart LR
    U["用户需求与素材<br/>(强制仓外 projectDir)"] --> P1["1. 一阶段策划与确认<br/>Director (&lt;domain&gt; 实例)<br/>3–4 差异化方案 + roleExecutionRoster -> Brain 停审选稿"]
    P1 --> P2["2. 提示词深化与共享底座<br/>expand_contract -> evaluate>=60 -> compile<br/>storyBlueprint/worldEngineSpec / visualBible / game-design-manifest"]
    P2 --> P3["3. 薄适配器并行生产 + 有界自修<br/>WorkerPoolRolePort + roleKernel.ts<br/>实例 Skill + 只读 Context + 硬校验器 (0% 2.5D/HTML/AST/Sculta/GDScript)"]
    P3 --> P4["4. 串行终渲 / 实机采图 + 机器 QC<br/>gpu_render 互斥锁 · 精确帧数/工艺密度/GLB/Headless+Capture"]
    P4 --> P5["5. 独立异构多模态终审与交付<br/>Visual Reviewer (&lt;domain&gt; 实例)<br/>四域 7/6/5/5 轴评分卡 (>=6) -> delivery_approved 报告 & cleanup"]
```

### 7.2 四域统一交付门禁状态机（`deliveryGateStatus`）

四大创作域的交付报告（`domains/video/src/video-code/report.ts`、`domains/image/src/imageWorkspace.ts`、`domains/modeling/src/shared/report.ts`、`domains/game/src/shared/gameReport.ts`）统一遵循同一交付门禁语义：

| `deliveryGateStatus` | 触发条件 | 是否可交付 |
| --- | --- | --- |
| **`stale`**（过期/篡改检测） | 工作区实时 `contentHash` 与报告记录不一致，或证据文件被篡改/缺失（Video 直接写入 `deliveryGateStatus: "stale"`；Modeling/Game 写入 `effectiveState: "stale"`；Image 无独立 `stale` 门禁态） | **阻断** |
| **`tech_qc_failed`** | 机器确定性 QC（精确帧数、0% 2.5D、工艺密度、像素/Alpha、GLB、无头验证）未通过 | **阻断** |
| **`pending_visual_review`** | 机器 QC 通过，但尚无绑定当前内容哈希的有效视觉审片，或审片返回 `needs_brain_visual_review` | **阻断**（仅机器通过不等于交付通过） |
| **`visual_review_failed`** | 视觉审片 verdict 为 `revise`、存在 `blocking` 缺陷、或对应域评分卡任一轴 `< 6/10`（`passedFloor === false`） | **阻断** |
| **`delivery_approved`** | 机器 QC 通过 **且** 最新绑定当前内容的独立多模态审片为 `approve`、零阻断缺陷、且全轴评分 `>= 6/10` | **允许最终交付** |
| **`approved_with_role_bypass_warning`**（四域均已统一 emit） | 满足 `delivery_approved` 条件，但 `roleProvenance.downgraded === true`（存在未附 `justified_fallback` 的平台角色绕过），报告显式输出警示横幅与 `unverifiedItems` | **带警告交付** |

---

## 8. 核心架构扩展规范（Extension Blueprints）

本架构以**“微内核稳定、域插件开放、风格零代码扩展”**为长期演进准则，新增能力均按以下标准路径接入，**无需在 `platform/` 内引入任何领域特判**：

1. **新增一个按需风格皮肤（零代码修改）**
   - 在 `domains/<domain>/skills/styles/<style-id>/SKILL.md` 新增技能文档，声明 `kind: style`、`loadPolicy: on_demand`、`domain: <domain>` 与双语 `styleKeywords`，并登记在 `resources/registry/agentforge.resources.json` 的 `skills.entries` 中；`SkillResolver` 将在命中关键词或显式 `styleSkills` 时自动注入，零影响默认中立链路。
2. **在现有域内新增一个角色实例（如新 Worker 工种）**
   - ① 在 `domains/<domain>/skills/domain/<skill-id>/SKILL.md` 添加实例定位技能（`kind: workflow`、`loadPolicy: auto_on_domain_task`、`targetRoles: [worker:<instance_id>]`）；
   - ② 在 `domains/<domain>/src/roleProfiles.ts` 注册该 `WorkerRoleSlotDescriptor`；
   - ③ 编写薄适配器函数，构造 `contextFiles`、`designatedSkills`、`toolDriverIds` 与 `RoleTaskValidator`，直接调用 `defaultWorkerPoolRolePort.runBatch(...)` 复用统一闭环与有界自修；
   - ④ 挂载到域内现有高语义 MCP 工具的新 `action`（避免膨胀全局工具数与 token 预算）。
3. **新增一个 Layer-1 角色执行器或 Layer-2A/2B 外部资源插件**
   - **单层 Layer-1 执行器**实现 `RoleExecutorPlugin` 并注册至 `RoleExecutorRegistry`，直接在配置顶层 `executors` 执行器池中登记（无需再建 `resources/` 空壳门牌）；
   - **Layer-2A/2B 外部工具或能力提供者**实现 5 要素 `ToolDriverPlugin` / `CapabilityProviderPlugin` 与 `ResourceAdapterPlugin`（声明权威 `canonicalTags`），注册在 `resources[]` 资源池中，默认设为 `enabled: false`，经 Option B 审批锁与域 `resourceSubscription.ts` 受控启用。
4. **新增第 N 个独立创作域**
   - 在 `domains/<new-domain>/` 创建独立 npm workspace，提供 `resourceSubscription.ts`、`roleProfiles.ts`（实现 `DomainDirectorProfile`、`DomainReviewProfile` 与动态 Worker 槽位注册）、域级 `skills/{domain,styles}/`、独立 MCP/CLI、`DomainAdapter` 与 `DomainWorkspaceHandler`，并在 `gateway/` 与 `adapters/index.ts` 注册路由与跨领域交接 Schema；跨领域依赖边界由 `tests-ts/unit/platform_boundary.test.ts` 自动守卫。

---

## 9. 已完成的架构收尾与待办

### 已完成

- **注册表与视频标识**。配置文档统一使用 v5 注册表及其本机覆写文件。Gateway 和 CLI 的视频域使用 `video`，视频 MCP 注册名为 `agentforge-video`。`media_env(info)`、注册表切片、异步审片任务和交接产物使用 `video`。`worker_start` 默认分派 `video_shot_coder`。
- **Worker 转发层**。`platform/workers` 目录、22 个重新导出文件以及 `@agentforge/core/workers` 包导出均已物理删除。调用方直接从平台角色与执行器模块导入。
- **工具驱动与资源适配器**。`renderer.ts` 通过 Layer-2A 驱动 `platform/drivers/ffmpegDriver.ts` 的 `runFfmpeg` 调用 FFmpeg。`platform/drivers/chromiumDriver.ts` 的 `probe` 和 `invoke` 共用 `resolveChromiumExecutable()`。资源适配器位于 `resources/src/plugins/providerResourceAdapters.ts`。
- **平台审片与上游任务处理**。`platform/contracts/expertSlots.ts` 定义 `PlatformVisualReviewIssueCategorySchema`、`ReviewOutcomeClassSchema` 和 `classifyReviewOutcome`。`platform/roles/shared/asyncJobs.ts` 定义 `handleAsyncRoleJobAction`。角色内核经 `VisualReviewerRolePort` 将 `AbortSignal` 传至 `runRoleExecutor`。`platform/core/providerPool.ts` 定义 `isUpstreamMissingJobError`。
- **P0 治理、切片安全与四域溯源对齐**：修复 `saveDomainSliceRegistry` 按域拥有 ID 增量合并以防静默清除共享池条目；补全 `detectUnifiedResourceEnableChanges` 与 `detectEnableChanges` 对 `roles.*` 的 Option B 启停检测；`PlanDraftSchema` 支持 `"image"` 域；`imageAttachmentPrep` 遵循 `imagemagick` / `ffmpeg` 禁用门控；Image 与 Game 完整接入 `BrainGatePort.evaluateRoleDispatchGate` 与 `approved_with_role_bypass_warning`；独立 Game MCP 启动时显式注册 `../drivers/index.js`。
- **P1 核心解耦与自动化边界守卫**：`processUtils` 上移至 `platform/core/processUtils.ts`；`imageAttachmentPrep` 上移至 `platform/media-utils/imageAttachmentPrep.ts`；通过 `registerDomainSkillSearchRoots` 打破 `platform/skills -> platform/roles` 循环依赖；将 L2 探针从 `platform/executors/preflight.ts` 拆出至 `platform/resources/preflight.ts`；`codexImage` 与 `agyImage` 收口至 `ffmpegDriver` 与 `buildSafeSpawnInvocation`；Modeling 拆出 `drivers/toolCommand.ts`、为 `blenderBpyModelingModule.generateGlb` 接入 `gpu_render` 锁、并补齐 `capability:browser_runtime` 订阅；Video 的 Manim/FFmpeg 全面收口至 Layer-2A 驱动并规范化 `shot_coder`/`template_filler` 别名；`platform_boundary.test.ts` 新增 4 条静态 AST 边界守卫。
- **P2 死代码清理、去重与工程卫生**：移除 `domains/video/tools/matte_cutout.py`、`domains/video/src/workers/index.ts`、`domains/video/src/shared/contracts/events.ts` 及旧版 `visual-series-designer/styles/`；清理平台与四域未引用导出及过时文案；将 `computeDirectoryHash` 下沉至 `platform/core/hash.ts` 并薄委派 Video `hash.ts` / `paths.ts`；`biome.json` 纳入 `resources/src/**` 并补齐工作区 `package.json` 依赖声明。
- **Tier 1 稳定性止血**：`isIgnoredRepoLocalOverridePath()` 结合 `vitest.config.ts` 隔离本机 `.local.json`；`loadExplicitDomainConfig()` 兼容 v1 切片与 v3–v5 根注册表并接入 Game/Modeling MCP；Game MCP 增加 `ensureGameEnabled()` 并收紧工具 Schema 预算（`< 3500` tokens）；Python/Blender/TTS 子进程统一设置 `PYTHONDONTWRITEBYTECODE=1` 并清理历史 `__pycache__` 与 `__w1a_virtual__/`。
- **Tier 2 六处负收益修复**：`roleKernel.ts` 增加 `compactRepairPrompt` 增量自修提示与 `repairAttachmentsOnly`；`platform/contracts/prompt.ts` 与 `methodology.ts` 引入 `WorkflowTierSchema` / `evaluateWorkflowTier` 区分 `fast`/`full` 并放宽 `<= 15s` 视频的 `contrastRatio` 为警告；Video/Modeling `normalizeProposalOption` 补齐零 Token 别名归一化并收紧 `MEDIA_IDEATION_RULES`；抽取通用 `createFailedRunVerifier`，为 Image（`image_project`）与 Game（`godot_verify`）补齐异步 `role_job_*` 队列、失败溯源与门禁接线，并在 Modeling HTML Showcase（离线 `esbuild.build`）和 Game GDScript Worker（可选 `runGodotHeadlessCheck`）内增加预冒烟校验；Video 新增显式 `storyboard.userArtworkMotionPolicy: "disabled" | "user_supplied_only"` 与 `AssetRecord.origin`（仅允许用户自带原图搭配真实动效，永久禁止旧版 2.5D 幻灯片原语）。
- **Tier 3 收敛与修复**：将 `ImageProviderRegistry` 与 `mcpTemplateUtils`（改用 `runFfprobeSync`）及 `resolveDiffusionEnvCredentials` 上移收敛至 `resources/src/imageProviders/`，视频侧旧文件改为薄重导出；修复 `workerAndHandoffHandlers.ts` 中 `worker_status` 与 `worker_cancel` 对微内核 `jobManager` 任务的查找顺序。
- **Tier 4 架构收尾与 8 大单文件模块化拆分**：退役 `VideoDomainAdapter` 的 `image.render_template` 与 `videoProviders.ts` 的 `image.typeset`，同步将 `workflowNodeRegistry.ts`（`node.image.render_template`）与 `planTemplates.ts`（`dag-series-contact-sheet`、`dag-3d-product-studio`）绑定至 `image` 域（不影响 Video MCP `media_produce(image_template)`）；统一 Game 与 Modeling 的 `handoff_bundle` 默认动作为 `"export"` 并补齐契约测试；将 `platform/orchestration/cliWorkerExecutor.ts` 收敛至 `platform/core/processUtils.ts`（`resolveCliCommandPath`）、`platform/executors/runner.ts`（共享 `runIsolatedSubprocess`）与 `platform/orchestration/cliWorkerCommand.ts`，并让 `coordinator.ts` 直接从 `platform/core/processUtils.ts` 导入进程工具；完成 8 个大型单文件的零破坏性无环模块化拆分：`domains/video/src/shared/audio.ts`（7 子模块）、`domains/video/src/workers/orchestrator.ts`（6 子模块并复用共享 `jobManager`）、`domains/video/src/video-code/renderer.ts`（7 子模块，保留 `runFfmpeg` 静态守卫）、`domains/video/src/video-code/videoAdapter.ts`（7 子模块）、`domains/video/src/mcp/handlers/produce/diffusionRunHandlers.ts`（7 子模块并去重 `diffusionQueryHandlers.ts`）、`domains/modeling/src/mcp/server.ts`（`schemas.ts` + 7 handler 模块）、`domains/image/src/mcp/server.ts`（`schemas.ts` + 6 handler 模块）及 `domains/game/src/mcp/server.ts`（`schemas.ts` + 5 handler 模块）。
- **无头执行器防挂死、快速失败与结构化 `needs_input` 上报（路线 A）**：在 `platform/executors/` 为 `claude_cli` 强制追加 `--permission-prompts none` 并在非空工具分支禁用 `AskUserQuestion` / `EnterPlanMode` / `ExitPlanMode`（探针同步改为 `dontAsk` + `--permission-prompts none`），为 `agy_cli` 移除 `read-only` 模式的 `toolPermission: "request-review"` 并支持按超时注入 `--print-timeout`；为 `claudeCliExecutorPlugin` 增加 `inspectStreamLine` 实时拦截交互式 `tool_use`（`INTERACTIVE_PROMPT_DENIED`，`tripCircuit: false`，不误触 `WorkerCircuitBreaker` 且不标记 `retryable`），并在 `audit.ts` 解析 `result.permission_denials` 与交互工具调用记录至 `suspiciousHits`；在 `platform/contracts/roles.ts`、`roleKernel.ts`、`bundleAssembler.ts`、`asyncJobs.ts`、`Director` 与 `WorkerPool` 打通 `output/needs-input.json` 结构化上报（零自修消耗、立即释放锁、保留 `resumeWorkDir` 草稿）及 `resumeFromWorkDir` + `resolvedAnswers` 无损续跑，并同步更新 `host/skills/roles/{director,worker}/role-*-core/SKILL.md`（未改动 Modeling/Game MCP 工具 Schema，零额外 token 负担）。

### 待办

- Game 域提供 `game_skills`，项目级工作区操作由现有 Godot 工具处理（暂未新增独立 `game_project` 工具）。
