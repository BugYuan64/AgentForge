# VideoCreator

**VideoCreator** 是面向外部 AI Agent 的**多领域创意编排平台（Multi-Domain External-Agent Creative Orchestration Platform）**，支持程序化视频、3D 建模与展示、精排与扩散生图，以及 Godot 4.x / GDScript 游戏。外部 Agent 通过无头 CLI 与 MCP 驱动创作。Web Studio 提供实时预览、视觉对照、资源浏览、插件配置和 **计划编排 (Plans)** 工作台。扩散服务、外部 MCP、技能、引擎库、工具链、资产包和 Worker 通过协议接入。

---

## 核心架构特性

1. **无内置大脑，纯外部 Agent 经自描述 MCP 操控**
   - 彻底剥离内置大模型聊天大脑与审批流，由用户已有的主力外部 Agent（Antigravity / Magpie、Claude Code、Codex、Cursor 等）通过标准 stdio MCP（`npm run mcp`）驱动 3D 棚拍与展示、精排生图、代码视频和游戏创作。
   - MCP Server 内置自描述 `instructions`、`videocreator://` 资源（含 `videocreator://skills`、`videocreator://asset-packs`）与 `read_skill` 工具（从总路由技能 `videocreator-platform` 起步），跨目录挂载也能直接自助读取全部领域 SOP。
2. **8 大类外部资源协议化可拔插 + 本机覆盖隔离（`videocreator.plugins.json` + `videocreator.plugins.local.json`）**
   - 仓库内 `videocreator.plugins.json` 保持**跨平台干净默认模板**（零个人路径、零私有模型名、零密钥）；本机专属二进制路径、私人技能池、模型路由与外部素材盘统一放入 gitignored 的 `videocreator.plugins.local.json`（启动时自动叠加合并，MCP `configure_plugins(..., target: "local")` 或 Web Studio 可一键写入）。
   - **外部大脑 (`brains`)**：标准 MCP 接入，零厂商绑定。
   - **可选扩散模型对照与生图节点 (`diffusionProviders`)**：遵循统一协议 `videocreator.reference.v1`，**不是流水线必经节点（画龙点睛）**，支持外部大脑内置生图、外部 MCP（如 `comfy-mcp`）、CLI、`agy_cli`、OpenAI 兼容图像接口（默认 `gpt-image-1`，密钥放 `.env`）与 HTTP 协议。
   - **外部 MCP 插件 (`mcps`)**：声明式登记外挂协作 MCP（预置 `comfy-mcp`、`sculta-mcp`、`playwright-mcp`，保持外部子进程边界）。
   - **Skills 技能库 (`skills`)**：统一索引 `presets/skills/`（含总路由 `videocreator-platform` 及 `game-godot-4` 等领域技能）及外部 `SKILL.md`，支持 `read_skill` 经 MCP 读取。
   - **引擎库 (`engines`)**：`remotion-core`、`animation-primitives`（`videocreator/primitives` 动效原语）、`remotion-motion-ecosystem`、`lucide-icons`、`remotion-three-3d`、`sculta-3d-companion`，动态控制单镜 TSX 沙箱包白名单。
   - **媒体与 CLI 工具链 (`tools`)**：`ffmpeg`、`ffprobe`、`chromium`、`python-audio`、`edge-tts`、`openai-tts`、`asr-whisper`、`blender-3d`、`manim`、`imagemagick`、`sox`、`yt-dlp`，以及可选的 `godot` 和 `godot-export-templates` 槽位。用 `get_plugin_registry` 核对媒体工具，用 `platform_capabilities` 核对游戏能力及其运行环境。
   - **可拔插资产包 (`assetPacks`)**：支持独立开关内置 14 类生产预设包（`builtin-production-presets`）与 Top 40 工程库（`builtin-library-top40`），也可挂载任意外部素材目录（`source: "external_pack"`），按 `priority` 去重合并并严格限制路径 containment。
   - **可选 Worker 编排 (`workers`)**：默认关闭；需要并行扇出时可启用多实例分层 Worker 池，经 `detect_agents` / `get_plugin_registry` 核验实际 `effectiveModel` 后派发。
3. **确定性代码视频 + 动效原语 + 3D + 扩散对照闭环**
   - **秒级静帧出图 (`render_shot_still`) 与非阻塞异步渲染 (`render_final(async=true)` → `get_render_status` / `cancel_render`)**：静帧 1~2 秒直出；长 3D 成片支持异步作业返回 `jobId` 并实时查询帧进度与 ETA，杜绝 MCP 超时。
   - **原生音画混音与语速控制**：支持 `backgroundAudioLoop` 无缝循环、`backgroundAudioVolume` / `backgroundAudioDuckingDb` 自动人声避让、`sfxCues` 帧级音效事件轨、`enableCompositionAudio` 保留 Remotion 原生 `<Audio>`，以及 `edge-tts` `--rate` / `--pitch` 参数。
   - **3D 建模协同 (`model_3d_showcase`) 与跨镜真转场**：基于 `@remotion/three` + Three.js 加载外部 `.glb` 与 `.svg` 蓝图，内置程序化 `RoomEnvironment` IBL 环境反射与 `BlueprintOverlay` 浅色底自动剔除；支持 `@remotion/transitions` `TransitionSeries` 跨镜重叠转场、`overlay`/`hidden` 浮动字幕与 `@remotion/captions` 词级高亮，以及项目内 `shots/_shared/*` 共享模块。
   - **扩散视觉对照 (`generate_reference` / `import_reference` → `compare_with_reference`)**：支持暗场霓虹高饱和强调色提取与 `backdrop_candidate` 氛围对照模式，拼出 **左参考 / 右代码渲染** 并排对照图；可选 `promote_reference_to_asset` 提升底图。
   - **缓存防护、项目后构建清理与独立机器验收 (`verify_qc` + `build_report` + `cleanup_project_build` + `clear_cache`)**：无头渲染使用临时 `127.0.0.1` 令牌静态服务并关闭 Webpack 持久化磁盘缓存（`enableCaching: false` + `cache: false`）以根治 `node_modules/.cache/webpack` 几十 GB 膨胀；提供 `clear_cache`、`cleanup_project_build` 以及 `build_report({ cleanupBuild: true })` / `render_final({ cleanupBuild: true })`，自动清理 `.tmp`/`.cache`/分镜预览/静帧/旧版成片与构建缓存，同时严格保留最终成片、分镜、资产、最新 QC 与证据报告且不触发 `stale`。
4. **轻量 Web Studio（预览 + 对照 + 15 类资源库 + 8 标签页插件配置管理）**
   - 三栏布局：**左侧**扩散视觉对照与色板/构图面板、**中间** `@remotion/player` 实时预览 / 时间线 / QC 报告 / 批量模板渲染、**右侧**分镜检查器（含 3D 参数与快速静帧渲染），顶部一键打开 **15 分类资源库弹窗**与 **8 标签页插件与资源管理中心**（含媒体工具链槽位、可拔插资产包 `assetPacks` 及 `videocreator.plugins.local.json` 保存切换）。
   - **计划编排 (Plans)** 标签页用于查看创作项目、任务依赖、执行状态、产物和验收证据。

---

## 目录结构

```text
VideoCreator/
├─ platform/           通用控制面（项目、DAG、SQLite、调度、产物与验收）
├─ adapters/           video、modeling 与 game 领域适配器
├─ docs/               多领域平台架构参考
├─ video/
│  ├─ contracts/        Zod 契约（分镜、8 类组件、插件协议 plugins.ts、扩散对照 reference.ts、QC）
│  ├─ remotion/
│  │  ├─ primitives/    内置动效原语库（KineticText、CameraRig、SvgPathDraw、AmbientBackdrop、BlueprintOverlay 等）
│  │  ├─ components/    8 类响应式镜头组件（含 3D 展示和视频片段）
│  │  └─ themes.ts      5 套高对比视觉主题 Token
│  ├─ core/             确定性内核（pluginRegistry、cleanup、workspace、renderer[含 renderStill]、presetCatalog、resourceLibrary、productionPresets、reference、visualCompare、audio、capture、customShotSandbox、qc、report、batch、cli）
│  ├─ mcp/              MCP 入口与视频创作工具（含 skills / asset-packs 与自描述 instructions）
│  ├─ orchestration/    可选插件化 Worker 执行器与编排器（默认关闭，无内置大脑）
│  └─ server/           本地 HTTP/SSE 工作台服务（node:sqlite）
├─ studio/              Web Studio（React 19 + @remotion/player + ReferenceComparePanel + PluginRegistryModal + Plans）
├─ presets/
│  ├─ audio/            44 条音效和 25 首配乐，含实录、完整编曲和合成素材
│  ├─ models/           GLB 白模，配合 materials/、hdri/、blender-rigs/ 使用
│  ├─ shots/            Remotion TSX 镜头，另有 fonts/、vectors/、shaders/、luts/、manim/
│  ├─ image-templates/  HTML 排版模板，配合 style-anchors/ 与 workflows/ 使用
│  ├─ library/          本地精选 Top 40 跨平台资源库（5 大分类子目录 + catalog.json + CATALOG.md，MCP `videocreator://resource-library`）
│  ├─ roles/            隔离 Worker 角色宪章（director / template_filler / shot_coder / visual_reviewer）
│  └─ skills/           内置技能（含总路由 videocreator-platform、game-godot-4 及视频领域技能）
├─ tests-ts/            TypeScript 单元测试与真实渲染 / Stdio MCP / Chromium Studio E2E 测试
└─ videocreator.plugins.json  跨平台通用插件与资产包注册表（本机覆盖写入 gitignored 的 videocreator.plugins.local.json，严禁存放明文密钥）
```

---

## 快速命令

```powershell
# 1. 安装依赖与环境自检
npm install
npm run doctor

# 2. 查看可拔插外部资源与实时探针状态
npm run vc -- plugins

# 3. 作为无头 MCP Server 挂载给外部大脑（Antigravity / Claude Code / Codex / Cursor）
npm run mcp

# 4. 启动 Web Studio 预览、配置与计划编排工作台（http://127.0.0.1:4173）
npm run studio:build
npm run serve

# 5. 无头 CLI 典型流程（含秒级静帧与可选扩散对照）
npm run vc -- create "Hardware Launch" --id demo-3d --template tpl-3d-hardware-showcase
npm run vc -- render-still demo-3d hero-3d --scale 0.5
npm run vc -- import-ref demo-3d hero-3d --file ./ref.png --role style_anchor
npm run vc -- compare-ref demo-3d hero-3d --scale 0.5
npm run vc -- render-final demo-3d --scale 0.5 --ensure-audio
npm run vc -- verify-qc demo-3d
npm run vc -- build-report demo-3d --cleanup-build
npm run vc -- clear-cache --dry-run

# 6. 代码规范、类型检查与全量测试
npm run lint
npm run typecheck
npm run test:all
```

---

## 外部大脑通过 MCP 制作作品

### 环境前置与 MCP 宿主接入

- **必需依赖**：**Node.js >= 22**（内置 `node:sqlite`）、`ffmpeg`、`ffprobe` 以及本地 Chrome / Edge / Chromium（可用 `VIDEOCREATOR_BROWSER_PATH` 指定）。运行 `npm install && npm run doctor` 核验。
- **可选增强工具**（按需安装并在 `videocreator.plugins.local.json` 或 `configure_plugins(..., target: "local")` 中启用）：Blender（3D 棚拍 `render_blender_preset`）、`sculta-mcp`（硬表面参数化 `.glb`/`.svg`）、Manim（数学动画 `render_manim_scene`）、`edge-tts` / `faster-whisper`（配音与词级字幕）、ImageMagick / SoX / `yt-dlp`。游戏项目按需启用 `godot` 与 `godot-export-templates`。图形截图需要真实图形会话，打包需要与 Godot 二进制版本完全一致的导出模板。
- **标准 stdio MCP 配置样例**（适用于 Antigravity、Claude Code、Codex、Cursor 等任意 MCP 宿主，将 `<REPO_DIR>` 替换为本仓库绝对路径）：

```json
{
  "mcpServers": {
    "videocreator": {
      "command": "node",
      "args": ["--import", "tsx", "video/mcp/cli.ts"],
      "cwd": "<REPO_DIR>"
    }
  }
}
```

接入后无需手工翻文档：MCP 握手自带 `instructions`，先调用 `get_server_info`、`get_plugin_registry` 与 `read_skill({ skillId: "videocreator-platform" })` 即可获得完整工作流路由。默认项目目录为 `.local/video-platform/projects/`，可用 `--data-root` 指定独立数据目录；本机个性化配置写入 gitignored 的 `videocreator.plugins.local.json`，避免污染仓库默认配置。

### 直接创作与计划编排

| MCP 工具集 | 用途 |
| --- | --- |
| `direct` | 用 `create_project`、`render_shot_still`、`render_blender_preset` 等工具执行单步工作。调用关联 `CreationProject` 时，输出登记为不可变 `Artifact`，并推进项目修订号。 |
| `control` | 用 `platform_capabilities` 检查领域与环境，`creation_project` 管理创作项目，`plan_manage` 管理 DAG 与模板，`run_control` 调度和查看执行，`artifact_manage` 检查和验收产物，`patch_submit` 提交带工作区修订号的结构化补丁。 |
| `worker` | 使用 `--toolset worker` 与 `--plan`、`--task`、`--attempt` 启动绑定到指定任务尝试的 MCP 会话，仅访问任务契约、授权输入、暂存输出和提交结果。 |

通过 `videocreator://platform-capabilities` 和 `videocreator://plan-templates` 发现能力与模板。一个计划可用 `modeling.generate_glb` 生成模型，再将同一不可变 GLB 并行交给视频展示与 Godot 场景。游戏工作流见 [game-godot-4](presets/skills/game-godot-4/SKILL.md)。

默认 `full` 工具集包含 `direct` 和 `control`。外部 Agent 也可通过 `--toolset direct` 或 `--toolset control` 单独接入。Web Studio 的 **计划编排 (Plans)** 标签页使用同一数据目录中的控制面状态。

### 查找资源

读取 `videocreator://production-presets` 获取本机各目录的数量与用法。`search_resource_library` 默认返回 Top 40 工程卡片和目录概览。使用 `source: "all"` 跨 14 类检索，也可以直接选表中的 `source`。每页 `limit` 为 1–40，把返回的 `nextOffset` 作为下次 `offset`。选定 `source` 和 `itemId` 后可读完整元数据，增加 `includeSource: true` 可读取 TSX、GLSL、SVG、HTML、Python、Sculta 或工作流 JSON。

| `source` | 本机内容 | 用法 |
| --- | --- | --- |
| `models`、`materials`、`hdri` | 15 个 GLB，含 3 个附 Sculta 源码的参数化件，30 套 1K PBR，8 张 2K 摄影与 6 张合成 HDRI | `import_library_asset` 给模型指定 `materialId`，或按 `map: "orm"` 等名称取单张贴图 |
| `blender-rigs` | 5 个 `bpy` 模块，覆盖影棚、转盘、剖视和材质 | `render_blender_preset` 以模型 ID 出透明产品图，也可读取模块源码 |
| `shots`、`vectors` | 16 个 TSX 镜头、24 个 SVG | `apply_shot_preset` 添加或更新自定义镜头。SVG 可绑定 `blueprintAssetId`，也可用 `pathData` 和 `viewBox` 描边 |
| `fonts`、`audio`、`luts` | 8 套 OFL 字体、69 条 CC0 音频、12 份 33³ LUT | 字体和声音导入项目，H.264 导出时使用 `lutId` |
| `shaders`、`manim` | 12 种背景、5 种转场、8 个数学和算法场景 | `render_shader` 输出 PNG 或 MP4，转场另传 `fromAssetId` 和 `toAssetId`。`render_manim_scene` 输出 MP4 |
| `image-templates`、`style-anchors` | 18 套排版、18 张带色板和提示词的风格图 | `render_image_template` 按 `defaultProps` 填字。`import_reference` 接受 `styleAnchorId` |
| `workflows` | Top 40 中 17–19 号工程的 30 份 ComfyUI 依赖映射 | 可按权重文件名、插件或节点名搜索，详情包含模型、插件和运行状态 |

13 类生产资源共 254 项，另有 30 条工作流映射。`commercialSafeOnly: true` 按目录许可和逐项例外筛选。署名要求、字体再分发条款和第三方素材范围见各目录的 `catalog.json` 与所附许可。工作流 JSON 的 MIT 许可仅覆盖工作流，模型权重、API 和生成内容各有适用条款。

### 从手机白模到海报和短片

以下示例使用已连接的 MCP SDK `client`。`itemId` 和 `presetId` 选取目录条目，`assetId` 给导入或生成的项目资产命名。重复试做时换一个 `projectId`。示例参数为虚构产品数据。

```js
async function call(name, args) {
  const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 600000 })
  const text = result.content[0].text
  if (result.isError) throw new Error(text)
  const data = JSON.parse(text)
  if (data.ok === false) throw new Error(JSON.stringify(data.diagnostics ?? data))
  return data
}

const projectId = "lightform-launch"
const run = (name, args = {}) => call(name, { projectId, ...args })
await call("create_project", { id: projectId, name: "晨光系列", templateId: "tpl-3d-hardware-showcase", theme: "obsidian-editorial" })
for (const [source, itemId, assetId] of [
  ["hdri", "photostudio-softbox", "studio"], ["fonts", "source-han-sans-sc", "cjk"],
  ["fonts", "jetbrains-mono", "mono"], ["audio", "lofi-again", "music"], ["audio", "keyboard-378085", "keys"]
]) {
  await run("import_library_asset", { source, itemId, assetId })
}
await run("import_library_asset", { source: "models", itemId: "phone", materialId: "brushed-metal", assetId: "device" })
await run("capture_ui_page", {
  assetId: "screen", width: 540, height: 1170,
  htmlContent: `<style>
    body{margin:0;padding-top:150px;text-align:center;color:white;font:28px Arial;background:linear-gradient(160deg,#302554,#815ee2 46%,#ffc69e)}
    h1{font-size:138px;margin:24px}
    section{margin:130px 36px 64px;aspect-ratio:1;border-radius:50%;border:3px solid #fff8;box-shadow:0 24px 64px #34145c80;
      background:radial-gradient(circle at 60% 90%,#ffeacc,#f98281 38%,#7a4ca8 72%,#302554)}
  </style>LIGHTFORM<h1>08:42</h1><section></section>SUNRISE &nbsp; / &nbsp; 06:44`
})
await run("render_blender_preset", {
  presetId: "phone", materialId: "brushed-metal", hdriId: "photostudio-softbox", screenAssetId: "screen",
  placement: "right", azimuth: -30, elevation: 7, width: 1920, height: 1080, assetId: "product"
})
await run("render_image_template", {
  presetId: "launch-orbit", imageAssetId: "product", assetId: "poster",
  props: { brand: "LIGHTFORM", title: "薄如晨光", subtitle: "拉丝金属机身", detail: "晨光系列 · 产品发布会" }
})

await run("set_shot_props", { shotId: "hero-3d", props: {
  title: "薄如晨光", kicker: "LIGHTFORM", subtitle: "拉丝金属机身", calloutSpecs: [], badge: "晨光系列",
  modelAssetId: "device", hdriAssetId: "studio", screenAssetId: "screen", screenMeshName: "Screen",
  cameraStartDeg: -28, cameraOrbitDeg: 58, cameraElevation: 0.3, cameraDistance: 3.9
} })
await run("render_shader", { presetId: "aurora-grid", assetId: "aurora" })
await run("apply_shot_preset", { presetId: "bento-grid", shotId: "features", durationInFrames: 60,
  props: { title: "Lightform", subtitle: "晨光系列", items: ["6.7″", "全面屏", "48 h", "续航", "168 g", "轻量机身"], screenAssetId: "aurora" }
})
const { storyboard, revision } = await run("get_project_state")
await run("update_storyboard", { expectedRevision: revision, storyboard: {
  ...storyboard, fontAssetId: "cjk", monoFontAssetId: "mono", backgroundAudioAssetId: "music",
  backgroundAudioVolume: 0.7, backgroundAudioDuckingDb: -8,
  sfxCues: [{ assetId: "keys", frame: 90, volume: 0.3, durationSec: 0.5 }]
} })
for (const shotId of ["hero-3d", "features"]) {
  await run("render_shot_still", { shotId, frame: 30, scale: 0.5 })
}
const video = await run("render_final", { scale: 1, lutId: "film-print", normalizeLoudness: true, ensureAudioTrack: true })
const qc = await run("verify_qc", { requireAudio: true })
const frames = await run("get_keyframes")
const report = await run("build_report")
console.log(video.absolutePath, qc.state, frames.contactSheetRelativePath, report.reportId)
```

`apply_shot_preset` 使用新镜头 ID 或已有自定义镜头 ID。重用同一份源码时保留已编辑的参数，切换预设时读取新模板的默认值。`update_storyboard` 接收完整分镜，版本冲突时重新读取最新状态后合并修改。长片可传 `async: true`，同一 MCP 进程中用 `get_render_status({ jobId: result.job.jobId })` 查询进度。验收时查看 `verify_qc` 的各项检查与 `get_keyframes` 返回的 3×2 联系表，核对构图、文字和转场。

### 复用与环境

- **参考图**　用 `import_reference({ projectId, shotId, styleAnchorId: "ceramic-orbit" })` 得到 `id`，然后调用 `compare_with_reference({ projectId, shotId, referenceId: id })`。外部生图结果可用 `sourcePath` 导入。可选 ComfyUI 需要匹配的运行环境、模型和节点，30 份前端 JSON 的运行状态均为 `unverified`。
- **视频片段**　调用 `render_manim_scene({ projectId, presetId: "gradient-descent" })`、`render_shader` 的 `output: "video"` 或 `record_web_scene` 后，将 `asset.id` 绑定至 `video_clip.props.videoAssetId`。网页录制生成无声画面。`source: "library"` 返回的 `recording` 提供录制参数，详见 [Top 40 目录](presets/library/CATALOG.md)。
- **混音**　SoX 可用于离线增益与重采样。FFmpeg 按旁白区间压低背景音乐，再用两遍 `loudnorm` 以 −14 LUFS 和 −1.5 dBTP 为目标处理混音。21 条 Freesound 素材采用平台的高质量 MP3 预览，原作链接见 [音频目录](presets/audio/catalog.json)。
- **本机依赖**　通过本机插件配置指定 Manim、SoX 和 `yt-dlp` 的安装位置。`.local/vite-scenes/` 保存网页离线构建和 `recording.json`。该目录与 `presets/library/` 下的工程子目录均由 Git 忽略。换机时恢复所需文件，并核对工具路径与可用的录制入口。

## 文档索引

- 多领域控制面、模块边界和工程约束见[平台架构](docs/platform-architecture.md)。
- [最终目标.md](最终目标.md)：无头程序化视频/动画引擎、全外部资源可拔插协议与可选扩散对照闭环架构规范。
- [阶段目标.md](阶段目标.md)：阶段演进路线与实测验收记录。
