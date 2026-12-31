# VideoCreator (AgentForge)

**VideoCreator** 是面向外部 AI Agent 的**无头多领域创意编排平台（Headless Multi-Domain External-Agent Creative Orchestration Platform）**，涵盖四大完全独立的创作域：**独立图像工作室（`image`）**、**程序化与扩散视频工作室（`video`）**、**3D 建模与棚拍工作室（`modeling`）**、以及 **Godot 4.x / GDScript 游戏工作室（`game`）**。外部主脑 Agent 通过极薄 MCP Gateway、独立领域 MCP、跨领域控制面 MCP 或 0-Token CLI 驱动创作；外部工具、扩散模型、伴生 MCP、内置技能、引擎库、资产包与角色执行器均通过统一协议热插拔接入。

---

## 核心架构特性

1. **无内置大脑，四域独立 + 解耦资源池 + 极薄 4 工具 Gateway MCP**
   - 彻底剥离内置大模型聊天大脑，由外部主力 Agent（Antigravity、Claude Code、Codex、Cursor 等）通过极薄 4 工具 Gateway MCP（`npm run mcp:gateway`，<=800 tok，统一路由 `image` / `video` / `modeling` / `game` / `control`，支持资源代理、进程内 `SKILL.md` 读取、PNG 内联直出与 10 分钟热子进程 TTL 回收）、独立领域 MCP（`mcp:image` / `mcp:video` / `mcp:modeling` / `mcp:game`）、跨领域控制面 MCP（`mcp:control`）或 0-Token CLI（`vc` / `vc:control` / `vc:image` / `vc:video` / `vc:modeling` / `vc:game`）驱动。
   - **强制仓外用户目录隔离（`projectDir`）**：创建项目或输出产物时必须传入平台仓库之外的用户绝对目录 `projectDir`（或 CLI `--project-dir`），所有缓存（含 Remotion `.cache/bundles` / `.cache/segments`）、中间文件与成品严格落在用户目录内。
2. **统一四角色闭环微内核 + 三要素动态特化（核心架构支柱）**
   - 平台四大角色（External Brain、`Director`、`Visual Reviewer`、`Worker`）经 `platform/roles/` 暴露强类型端口（`BrainGatePort`、`DirectorRolePort`、`VisualReviewerRolePort`、`WorkerPoolRolePort`）。
   - `Director`、`Visual Reviewer`、`Worker` 全部统一运行在零领域依赖的单一闭环内核 [roleKernel.ts](platform/roles/shared/roleKernel.ts)（`executePlatformRoleTask<TTask, TArtifact>`，`1 + maxRepairAttempts` 有界自修循环）与唯一隔离装配器 [bundleAssembler.ts](platform/roles/shared/bundleAssembler.ts) 之上，彻底移除全局静态 `roles.workers.slots` 耦合。
   - 各域通过**薄适配器 + ① Skill 软约束（`<baseRole>:<instance>` 路由）+ ② 只读 Context 视野载荷 + ③ 产物契约与硬校验器**动态特化 **5 个 Director 实例、10 个 Worker 实例与 7 个 Visual Reviewer 实例**：
     - **Video**：`video_story_ideator` / `video_storyboard_architect` → `video_world_architect`（并发 1，写共享世界引擎 `shots/_shared/<world>.tsx`）→ `video_shot_coder`（并行写镜，硬拦截 0% 2.5D + 程序化工艺密度 + `tsc`） / `video_template_filler` → `video_story_critic` / `video_diffusion_critic` / `video_clip_critic` / `video_keyframe_critic`（**7 轴 `aestheticScorecard`**，含 `narrativeArc`）。
     - **Image**：`image_art_director` → `image_template_coder`（自包含 HTML/CSS/SVG 零外网校验）→ `image_critic`（**5 轴 `imageScorecard`**）。
     - **Modeling**：`modeling_lead` → `blender_scene_coder`（Blender 5.3 AST + 冒烟图有界自修） / `modeling_sculta_coder`（`sculta_session(action="author_batch")`） / `modeling_html_showcase_coder`（离线 WebGL2 HTML 展示）→ `modeling_lookdev_critic`（**6 轴 `modelingScorecard`**）。
     - **Game**：`game_designer` → `game_world_architect`（并发 1，搭建 `project.godot`、InputMap、物理与音频总线、autoload）→ `game_script_coder`（`game-gdscript-logic`） / `game_scene_coder`（`game-scene-shader`）→ `game_playability_critic`（**5 轴 `gameScorecard`**，无头与图形会话严格分离）。
   - 四域评分卡拒绝 `null`/`""`/`false` 静默转 0，统一实行 `< 6/10` 硬底线阻断（任意一轴低于 6 分自动将 `approve` 降级为 `revise` 并标记 `deliveryGateStatus: "visual_review_failed"`），与统一交付门禁状态机（`delivery_approved` / `approved_with_role_bypass_warning` [四域已统一 emit] / `visual_review_failed` / `pending_visual_review` / `tech_qc_failed`；`stale` 为 Video `deliveryGateStatus` 枚举值，Modeling/Game 以 `effectiveState: "stale"` 表达）全部写入交付报告。
3. **统一单源资源池（v5）+ Option B 审批锁 + 86 个三层内置技能 + 47 个工作流节点**
   - `resources/` 工作区维护规范注册表 `resources/registry/agentforge.resources.json`（`schemaVersion: 5`）。本机配置使用 Git 忽略的 `resources/registry/agentforge.resources.local.json`。注册表定义 **5 个顶层池**：`executors`（5 个 Layer-1 角色执行器）、`compute`（默认启用 `local`，默认禁用 `colab-gpu-t4`、`colab-gpu-l4`、`colab-gpu-a100`、`colab-gpu-g4`）、`resources[]`（**35 项 Layer-2 资源 / 9 类**，含同时服务图像与视频的 `google-flow` 和 `comfyui-http`）、`roles`（4 个角色）与 `skills`。各域通过 `resourceSubscription.ts` 声明式订阅 Layer-2 资源（支持单条资源挂载双 `category:*` 标签并在 `imageProviders` / `videoProviders` 独立投影）。`sculta-mcp` 设置 `config.probeArgs: ["--version"]`。
   - **三层内置技能池（v5 注册表已索引 86/86）**：角色定位与平台指南层（`host/skills/` 7 个，其中 `videocreator-platform` 与 `brain-worker-orchestration` 逐字节镜像于 `.agents/skills/` 供宿主自动发现）、风格中立域级编排与工种层（`domains/{image,video,modeling,game}/skills/domain/` **44** 个，默认严格风格中立 `styleMode: "neutral_prompt_driven"`）、以及零代码可扩展的按需风格层（`domains/{image,video,modeling,game}/skills/styles/` **35** 个，`loadPolicy: on_demand`）。
   - **Layer-1 角色执行器 + Layer-2A 17 个工具驱动 + Layer-2B 五大能力提供者 + 47 工作流节点 / 16 套 DAG 模板**：内建 5 个标准执行器插件（`codex-cli`、`claude-cli`、`agy-cli`、`builtin-api`、`deterministic-local`），以 `lastUsed`（及 Worker 并发 `allocationSet`）驱动模型与思考强度切换；17 个工具驱动涵盖 15 个本地及域内驱动（含 `matte-cutout`）和 2 个 HTTP 驱动（`google-flow-http`、`colab-http-compute`），其对应配置受 Option B 审批锁与 `registry-audit.jsonl` 审计保护；控制面提供 9 阶段 47 个工作流节点与 16 套 DAG 模板（含 `dag-image-to-game-2d-slice`），支持 `direct_generate` / `guided_debug` 双创作模式。
4. **纯代码 Procedural Theater 3.0（0% 2.5D 容忍）与双轨视频/图像/3D/游戏闭环**
   - **代码视频（`code_motion`，默认轨）**：彻底物理删除旧 2.5D 静图幻灯片路径（`hybrid_plate`、`plate_animated`、`ken_burns_drift`、`LayeredParallaxScene`、`ParallaxStage` 及 Video 域重复的 `extract_parallax_layers`），全面采用 `storyBlueprint` + `worldEngineSpec` + 共享程序化世界模块 `shots/_shared/<world>.tsx` + Procedural Theater 3.0 原语（`LayeredDepthCanvas`、`ProceduralCamera2D`、`MorphPath2D`、`createProceduralTexturePattern`、`sampleGlyphParticles`、`drawParticleGlyphs`、`drawProceduralTransitionMask`、`GenerativeWorldShader`、`Procedural3DStage` 等），在 Worker 校验器与机器 QC（`code_animation_vitality` + `procedural_craft_density`）双重 0% 阻断。
   - **扩散视频（`diffusion_cinema`）**：锁定 `VisualBibleLock` → 启用图像提供者生成/导入首尾帧锚点 → 按提供者配置生成草稿 → `verify_clip` → `approve_draft` → 按提供者能力生成终片（`<projectDir>/diffusion/jobs.json` 跨进程原子台账）。
   - **独立图像工作室（`domains/image/`）**：独立承接生图作业台账与幂等缓存、HTML/模板精排、非破坏性编辑（保留独立的 `extract_parallax_layers`、抠图、裁剪、拼图、对比）、多页系列管理、机器 QC、5 轴视觉审片与 `agentforge.handoff.v1` 交接。
   - **3D 建模与 Godot 4 游戏闭环**：Blender 5.3 写渲分离并行（`gpu_render` 跨进程串行锁）+ 外部进程隔离 GPL `sculta-mcp` + GLB/PBR 校验；Godot 4 非破坏脚手架、GDScript 沙箱补丁、无头与图形验证严格分离、切片验收门禁与版本匹配导出。

---

## 目录结构（7 个 NPM Workspaces）

```text
AgentForge/
├─ gateway/            极薄 4 工具路由 Gateway MCP（@agentforge/gateway：image / video / modeling / game / control）
├─ platform/           零领域依赖微内核（@agentforge/core：SQLite、DAG、CAS、handoff.v1、roles 统一闭环内核、executors、resources 引擎、SkillResolver、methodology）
├─ resources/          解耦外部资源池工作区（@agentforge/resources：ResourceAdapterPlugin 实现 + v5 资源注册表 registry/agentforge.resources.json）
├─ adapters/           跨领域适配器、DAG 守护进程（daemon.ts）与独立控制面 MCP（npm run mcp:control，8 工具）
├─ host/               跨领域平台资产（host/roles/{director,visual_reviewer,worker}.AGENTS.md + host/skills/ 4 角色核心与总控/审片技能）
├─ .agents/            工作区级外部 Agent 自动发现目录（.agents/skills/ 为 host/skills/{videocreator-platform,brain-worker-orchestration} 的逐字节跟踪镜像）
├─ domains/
│  ├─ image/           独立图像工作室（@agentforge/image：扩散/精排/非破坏编辑/多页系列/5 轴审片，8 工具，mcp:image / vc:image）
│  ├─ video/           独立视频工作室（@agentforge/video：Procedural Theater 3.0 代码视频 + 扩散视频 + 音频母带 + 7 轴审片，15 工具，mcp:video / vc:video）
│  ├─ modeling/        独立 3D 建模工作室（@agentforge/modeling：程序化/Blender 5.3/Sculta + 6 轴审片，11 工具，mcp:modeling / vc:modeling）
│  └─ game/            独立游戏工作室（@agentforge/game：Godot 4.x/GDScript + 双轨验证 + 5 轴审片，10 工具，mcp:game / vc:game）
├─ examples/style-packs/  可选方法论参考（cinematic-motion / static-visual，默认不自动加载）
├─ docs/               多领域平台架构、完整功能实现详单与资源入库规范
└─ tests-ts/           TypeScript 单元测试、依赖边界守卫与 Stdio MCP / 渲染集成测试
```

---

## 快速命令

```powershell
# 1. 安装依赖与环境自检
npm install
npm run doctor

# 2. 极薄 4 工具 Gateway MCP（推荐日常唯一挂载给外部大脑，统一路由 4 域 + control，<=800 tok）
npm run mcp:gateway

# 3. 独立领域 MCP / 跨领域控制面 MCP / 统一 & 分域 0-Token CLI（创建项目请传入用户工作目录 --project-dir / projectDir）
npm run mcp:image
npm run mcp:video
npm run mcp:modeling
npm run mcp:game
npm run mcp:control
npm run vc -- help       # 统一 0-Token CLI 路由（image / video / modeling / game / control）
npm run vc:control -- help
npm run vc:image -- help
npm run vc:video -- help
npm run vc:modeling -- help
npm run vc:game -- help

# 4. 典型 CLI 调用示例（输出均落在用户工作目录 D:\MyWork\DemoProject）
npm run vc:image -- image_project --project-dir "D:\MyWork\DemoProject" --json '{"action":"create","projectId":"demo-img","title":"Poster Series"}'
npm run vc:video -- media_project --project-dir "D:\MyWork\DemoProject" --json '{"action":"create","projectId":"demo-mv","title":"Story MV"}'
npm run vc:modeling -- generate_glb --project-dir "D:\MyWork\DemoProject" --json '{"name":"Box","size":[1,1,1],"outputFilename":"box.glb"}'
npm run vc:game -- godot_scaffold --project-dir "D:\MyWork\DemoProject" --json '{"projectId":"my-game","title":"My Game"}'

# 5. 代码规范、类型检查、预设门禁与全量测试
npm run lint
npm run typecheck
npm run validate:presets
npm run test
```

---

## 外部大脑通过 MCP 制作作品

### 环境前置与 MCP 宿主接入

- **必需依赖**：**Node.js >= 22**（内置 `node:sqlite`）、`ffmpeg`、`ffprobe` 以及本地 Chrome / Edge / Chromium（可用 `VIDEOCREATOR_BROWSER_PATH` 或 `AGENTFORGE_BROWSER_PATH` 指定）。运行 `npm install && npm run doctor` 核验。
- **可选增强工具**（按需安装并在 `resources/registry/agentforge.resources.local.json` 或 `{image,media,modeling,game}_env(action="configure")` 中经用户批准启用）：Blender 5.3+、`sculta-mcp`（隔离外部进程）、Manim、`edge-tts` / `kokoro-local` / `openai-tts`、`asr-whisper` / `imagemagick` / `sox`、`godot` 与版本匹配的 `godot-export-templates`。
- **标准 stdio MCP 配置样例**（推荐日常仅挂载极薄 4 工具 Gateway，将 `<REPO_DIR>` 替换为本仓库绝对路径）：

```json
{
  "mcpServers": {
    "agentforge-gateway": {
      "command": "node",
      "args": ["--import", "tsx", "gateway/src/cli.ts", "--repo-root", "<REPO_DIR>"],
      "cwd": "<REPO_DIR>"
    }
  }
}
```

接入后先调用 `domain_discover`、`domain_skill({ domain: "video", skillId: "videocreator-platform" })` 及对应域的 `*_env(action="registry"|"info")` 即可获取完整工作流路由。视频域的数据根目录可通过 `AGENTFORGE_VIDEO_DATA_ROOT` 指定。本机模型、工具路径与启用项使用 Git 忽略的 `resources/registry/agentforge.resources.local.json`，避免污染仓库默认配置。

### 7 个独立 MCP Server（60 处工具注册（59 个唯一名）/ 19 个 `videocreator://*` 资源）

| MCP Server | 启动方式 | 工具数 | 资源数 | 用途 |
| --- | --- | ---: | ---: | --- |
| `agentforge-gateway` | `npm run mcp:gateway` | **4** | 代理全部 | 推荐唯一全局挂载（<=800 tok）：`domain_discover`、`domain_call`、`domain_resource`、`domain_skill`，懒启动并热复用 4 域 + `control`。 |
| `agentforge-image` | `npm run mcp:image` | **8** | **3** | 独立图像生图、HTML/模板精排与并行编码、非破坏性编辑（含视差分层/抠图/拼图）、多页系列、机器 QC、5 轴视觉审片与 `handoff.v1`（含 `videocreator://resource-cards`）。 |
| `agentforge-video` | `npm run mcp:video` | **15** | **5** | 纯代码 Procedural Theater 3.0 视频、扩散视频、音频母带与歌词、非破坏性剪辑、参考图对照、渲染、严格 QC、7 轴视觉审片与视频 Worker（含 `videocreator://resource-cards`）。 |
| `agentforge-modeling` | `npm run mcp:modeling` | **11** | **3** | 程序化/Blender 5.3/Sculta 建模、PBR 贴图、Blender/Sculta/WebGL2 HTML 并行编码、棚拍/转台、6 轴视觉审片、`modeling_project` 生命周期与 `handoff.v1`（含 `videocreator://resource-cards`）。 |
| `agentforge-game` | `npm run mcp:game` | **10** | **4** | Godot 4.x 非破坏脚手架、GDScript/场景并行编码与沙箱补丁、多资产导入、无头/图形双轨验证、5 轴视觉审片、切片门禁、导出与报告（含 `videocreator://resource-cards` 和 `videocreator://game-presets`）。 |
| `agentforge-control` | `npm run mcp:control` | **8** | **4** | 跨领域 DAG 编排：`platform_capabilities`、`creation_project`、`plan_manage`、`run_control`、`artifact_manage`、`patch_submit`、`get_server_info`、`preflight_check`（含 `videocreator://resource-cards`）。 |
| `agentforge-worker` | `platform/mcp/workerCli.ts` | **4** | **0** | 绑定单个 DAG 任务尝试的极窄 Worker MCP（仅任务契约、授权输入、暂存输出与提交）。 |

通过 `videocreator://platform-capabilities`、`videocreator://workflow-nodes` 和 `videocreator://plan-templates` 发现跨领域能力与 DAG 模板。游戏工作流见 [game-godot-4](domains/game/skills/domain/game-godot-4/SKILL.md)。

### 查找资源

读取 `videocreator://resource-library` 或调用 `media_catalog(action="search_library")` 获取本机各目录的数量与用法（默认返回 Top 40 工程卡片和目录概览）。支持 `commercialSafeOnly: true` 按许可筛选，详情与 6 道入库门禁见 [资源入库规范](docs/RESOURCE_INGESTION_GUIDE.md)。

| `source` | 本机内容 | 用法 |
| --- | --- | --- |
| `models`、`materials`、`hdri` | 15 个 GLB（含 Sculta 参数化件）、41 套本地 1K PBR（按本机目录为准）、8 张 2K 摄影与 6 张合成 HDRI | `asset_manage(action="import_library")` 或在 Modeling MCP 用 `render_studio_still` 棚拍 |
| `blender-rigs` | 5 个 `bpy` 影棚/转盘/剖视/材质模块 | Modeling MCP `render_studio_still` 出透明产品图 |
| `shots`、`vectors` | 20 个 TSX 镜头模板、24 个 SVG | `shot_code(action="apply_preset")` 或结合 `shots/_shared/<world>.tsx` 程序化构建 |
| `fonts`、`audio`、`luts` | 8 套 OFL 字体、69 条 CC0 音频、12 份 33³ LUT | 导入项目并在终渲时应用 `lutId` 与 EBU R128 母带 |
| `shaders`、`manim` | 17 种背景、6 种转场、8 个数学算法场景 | `media_produce(action="shader"|"manim")` 输出 PNG/MP4 |
| `image-templates`、`style-anchors` | 18 套排版模板、18 张风格锚点图 | `image_generate(action="render_template")` / `media_produce(action="image_template")` / `reference_manage(action="import")` |
| `workflows` | 30 份 ComfyUI 依赖映射 | 检索模型/插件依赖并按需启用外部 ComfyUI MCP |

### 环境与本机大资源边界

- 本机重型预设目录（`domains/video/presets/{library,audio,fonts,style-anchors,luts}/`、`domains/modeling/presets/{materials,hdri,models}/`、`examples/style-packs/static-visual/galleries/*.png`）与 `.local/`、`.env`、`resources/registry/agentforge.resources.local.json` 均已写入 `.gitignore`，仓库内仅保留干净源码、轻量文本配方与默认配置模板。

## 文档索引

- **核心架构规范（中文权威详单）**：7 个 Workspace、统一四角色闭环微内核与三要素动态特化、**5 个 L1 执行器、5 个算力后端、35 项 L2 资源（9 类）**、86 个三层内置技能（v5 注册表已索引 86/86）、60 工具注册 MCP 拓扑、四域闭环实现、统一交付门禁状态机、已完成的架构收尾与技术债与架构扩展指南见 [核心架构与系统实现规范](docs/ARCHITECTURE_AND_IMPLEMENTATION.md)。
- **Core Platform Architecture (English Spec)**：模块边界、四角色微内核、交付门禁状态机与工程不变量见 [Core Platform Architecture](docs/platform-architecture.md)。
- **资源入库规范**：外部资源分类、L1/L2 工艺元数据与 6 道自动化门禁见 [资源入库指南](docs/RESOURCE_INGESTION_GUIDE.md)。
