# VideoCreator

**VideoCreator** 是面向外部 AI Agent 的**无头多领域创意编排平台（Headless Multi-Domain External-Agent Creative Orchestration Platform）**，支持程序化视频、3D 建模与展示、精排与扩散生图，以及 Godot 4.x / GDScript 游戏。外部 Agent 通过无头 CLI 与 MCP 驱动创作。扩散服务、外部 MCP、内置技能、引擎库、工具链、资产包和 Worker 通过协议接入。

---

## 核心架构特性

1. **无内置大脑，纯外部 Agent 经自描述 MCP 操控**
   - 彻底剥离内置大模型聊天大脑与审批流，由用户已有的主力外部 Agent（Antigravity、Claude Code、Codex、Cursor 等）通过极薄 4 工具 Gateway MCP（`npm run mcp:gateway`，~620 tok，统一路由 `media` / `modeling` / `game` / `control` 并支持资源读取与热子进程 `evict`）、三大独立领域 MCP（`npm run mcp:media` / `mcp:modeling` / `mcp:game`）、控制面 MCP（`npm run mcp:control`）或 0-Token CLI（`npm run vc:media` / `vc:modeling` / `vc:game`）驱动；创建项目或生成产物时须传入用户工作目录 `projectDir`（或 CLI `--project-dir`）。
   - MCP Server 内置自描述 `instructions`、`videocreator://` 资源（含 `videocreator://skills`、`videocreator://asset-packs`、`videocreator://resource-library`、`videocreator://modeling-presets`、`videocreator://game-capabilities`）与 Gateway `domain_skill`（及各域技能读取动作，从总路由技能 `videocreator-platform` 起步），跨目录挂载也能直接自助读取全部领域 SOP。
2. **单源领域优先注册表内核 v3 + 双层插件适配器架构（`agentforge.plugins.json` + `agentforge.plugins.local.json`）**
   - 根 `agentforge.plugins.json`（叠加 gitignored 的 `agentforge.plugins.local.json`）为全平台唯一配置源（`platform/config/registryKernel.ts`），Gateway、Control、Media、Modeling、Game 统一按域投影并受 Option B 开关审批锁保护；仓库内 `agentforge.plugins.json` 保持**跨平台干净默认模板**（零个人路径、零私有模型名、零密钥），未适配的 L0 空壳工具（`playwright-mcp`、`yt-dlp`、`python-audio`）已移出默认配置（“先适配、再入池”）。
   - **Layer-1 角色执行器插件 + Layer-2A 工具驱动插件 + Layer-2B 能力提供者注册表**：`platform/workers/` 统一托管 6 个标准角色执行器；`platform/plugins/toolDriver.ts` 与各域 `drivers/` 封装 `ffmpeg`、`ffprobe`、`chromium`、`blender-3d`、`sculta-mcp`、`godot`、`godot-export-templates`、`asr-whisper`、`imagemagick`、`sox` 的 5 要素版本探针、兼容垫片（FFmpeg 8.x `-/filter_complex`、Blender 5.3 合成器与 EEVEE、Chromium ANGLE）、Worker 避坑技能自动注入与校验器；五大能力提供者注册表（`ImageProviderRegistry`、`VideoGenProviderRegistry`、`TtsProviderRegistry`、`ModelingProviderRegistry`、`GameEngineRegistry`）向 `ResourceSetRegistry` 投影真实 `requiredTools` 与受限探针。
   - **外部大脑 (`brains`)**：标准 MCP 接入，零厂商绑定。
   - **可选图像与扩散生图节点 (`imageProviders`)**：遵循统一协议 `videocreator.reference.v1`，支持 `external-brain-image-gen`、`codex-image`、`agy-image`、外部 MCP（如 `comfyui-mcp`）等；默认由外部大脑生成后通过 `reference_manage(action="import")` 导入。CLI 探测说明命令可发现，生图结果以实际返回的图片产物为准。
   - **扩散视频节点 (`videoProviders`)**：遵循 `videocreator.video.v1`（`cloud-video-generic`、`kling-api`、`kling-cli`、`veo-api`、`seedance-api`、`comfyui-video-mcp`，默认全关闭）。
   - **Skills 技能库 (`skills`)**：19 个内置技能分布在 `host/skills/` 与 `domains/{media,modeling,game}/skills/`（含总路由 `videocreator-platform`、`game-godot-4`、`narrative-storytelling`、`tech-explainer`、`diffusion-video-pipeline` 等），支持 Gateway `domain_skill` 与域技能工具按需渐进读取。
   - **引擎库 (`engines`)**：`remotion-core`、`animation-primitives`（`videocreator/primitives` 动效原语）、`remotion-motion-ecosystem`、`lucide-icons`、`remotion-three-3d`，动态控制单镜 TSX 沙箱包白名单。
   - **按功能域分组的工具池**：`modelingTools`（`blender-3d`、`sculta-mcp`）、`browserCapture`（`chromium`）、`audioTools`（`edge-tts`、`kokoro-local`、`openai-tts`，及可选适配驱动 `asr-whisper`、`sox`）、`mediaTools`（`ffmpeg`、`ffprobe`、`manim`，及可选适配驱动 `imagemagick`）以及 `gameTools`（`godot`、`godot-export-templates`）。用 `media_env` / `modeling_env` / `game_env` 核对域工具，用 `platform_capabilities` 核对跨领域能力及其运行环境。
   - **可拔插资产包 (`assetPacks`)**：支持独立开关内置 14 类生产预设包（`builtin-production-presets`）、Top 40 工程库（`builtin-library-top40`）与 Modeling 3D 预设包（`domains/modeling/src/modelingPresets.ts`），也可挂载任意外部素材目录（`source: "external_pack"`），按 `priority` 去重合并并严格限制路径 containment。
   - **可选 Worker 编排与 Layer-1 执行器插件 (`workers`)**：默认关闭；内建 6 个标准执行器插件（`codex_cli`、`agy_cli`、`claude_cli`、`gemini_cli`、`builtin_api`、`deterministic_local`）并支持通过 `RoleExecutorRegistry` 注册任意自定义执行器，统一覆盖 `director`、`visual_reviewer`、`shot_coder`、`template_filler` 与 `blender_scene_coder` 槽位。
3. **确定性代码视频 + 动效原语 + 3D + 扩散对照闭环**
   - **秒级静帧出图 (`render_media(action="still")`) 与非阻塞异步渲染 (`render_media(action="final", async=true)` → `status` / `cancel`)**：静帧 1~2 秒直出；长 3D 成片支持异步作业返回 `jobId` 并实时查询帧进度与 ETA，杜绝 MCP 超时。
   - **原生音画混音与语速控制**：支持 `backgroundAudioLoop` 无缝循环、`backgroundAudioVolume` / `backgroundAudioDuckingDb` 自动人声避让、`sfxCues` 帧级音效事件轨、`enableCompositionAudio` 保留 Remotion 原生 `<Audio>`，以及 `edge-tts` `--rate` / `--pitch` 参数。
   - **3D 建模协同 (`model_3d_showcase`) 与跨镜真转场**：基于 `@remotion/three` + Three.js 加载外部 `.glb` 与 `.svg` 蓝图，内置程序化 `RoomEnvironment` IBL 环境反射与 `BlueprintOverlay` 浅色底自动剔除；支持 `@remotion/transitions` `TransitionSeries` 跨镜重叠转场、`overlay`/`hidden` 浮动字幕与 `@remotion/captions` 词级高亮，以及项目内 `shots/_shared/*` 共享模块（支持 `.ts` 与 `.tsx`）。
   - **用户素材非破坏性剪辑与派生不可变物化（`asset_manage` / `audio_manage`）**：不新增任何额外 MCP 工具，直接复用 `asset_manage` 提供 `trim_video`（视频起止裁切/画幅裁剪/缩放）、`crop_image`（静图框选与焦点裁切）、`slice_audio`（音频切段与淡入淡出）与 `extract_frame`（任意时刻抽帧），并在 `audio_manage` 提供 `transcribe_asr`（基于 `asr-whisper` 驱动）。所有派生产物写入 `<projectDir>/assets/derived/*` 并记录源血缘字段（`derivedFromAssetId` / `editOperation` / `editParams`），用户原始素材保持只读不改写；同时 `video_clip` 支持非破坏性 `trimEndSec`/`cropRect`/`focalPoint`，`musicTracks` 支持 `sourceTrimStartSec`/`sourceTrimEndSec`/`fadeInSec`/`fadeOutSec`。
   - **扩散视觉对照 (`reference_manage(action="generate"|"import")` → `compare`)**：支持暗场霓虹高饱和强调色提取与 `backdrop_candidate` 氛围对照模式，拼出 **左参考 / 右代码渲染** 并排对照图；可选 `reference_manage(action="promote")` 提升底图。
   - **缓存防护、项目后构建清理与独立机器验收 (`qc_and_report(action="verify_qc"|"visual_review"|"build_report")` + `media_project(action="cleanup"|"clear_cache")`)**：无头渲染使用临时 `127.0.0.1` 令牌静态服务并关闭 Webpack 持久化磁盘缓存（`enableCaching: false` + `cache: false`）以根治 `node_modules/.cache/webpack` 几十 GB 膨胀；自动清理 `.tmp`/`.cache`/分镜预览/静帧/旧版成片与构建缓存，同时严格保留最终成片、分镜、资产、最新 QC 与证据报告且不触发 `stale`。

---

## 目录结构

```text
AgentForge/
├─ gateway/            极薄 4 工具路由 Gateway MCP（domain_discover / domain_call / domain_resource / domain_skill，路由 media/modeling/game/control，~620 tok）
├─ platform/           零领域依赖微内核（@agentforge/core：SQLite、DAG、CAS、handoff、projectRoots、单源注册表内核、Layer-1 执行器插件、Layer-2A/2B 插件契约与核心驱动、methodology）
├─ adapters/           跨领域适配器、DAG 守护进程与独立控制面 MCP（npm run mcp:control，8 工具）
├─ host/               跨领域平台资产（host/roles/ 专家角色章程 + host/skills/ 总控与视觉审片内置技能）
├─ domains/
│  ├─ media/           独立音视频与生图子项目（image / video-code / video-diffusion / presets / skills / mcp:media / vc:media）
│  ├─ modeling/        独立 3D 建模子项目（procedural / Blender / 内置 sculta-mcp / presets / skills / mcp:modeling / vc:modeling）
│  └─ game/            独立游戏子项目（Godot 4.x / GDScript / skills / mcp:game / vc:game）
├─ examples/style-packs/  可选参考风格包与示例技能（默认不自动加载）
├─ docs/               多领域平台架构与资源入库参考
├─ tests-ts/           TypeScript 单元测试与 Stdio MCP / 渲染集成测试
└─ agentforge.plugins.json  跨平台通用 v3 插件与资产包注册表（本机覆盖写入 gitignored 的 agentforge.plugins.local.json）
```

---

## 快速命令

```powershell
# 1. 安装依赖与环境自检
npm install
npm run doctor

# 2. 极薄 4 工具 Gateway MCP（推荐日常唯一挂载给外部大脑，统一路由 3 域 + control，约 ~620 tok）
npm run mcp:gateway

# 3. 独立领域 MCP / 跨领域控制面 MCP / 0-Token CLI（创建项目请传入用户工作目录 --project-dir / projectDir）
npm run mcp:media
npm run mcp:modeling
npm run mcp:game
npm run mcp:control
npm run vc:media -- help
npm run vc:modeling -- help
npm run vc:game -- help

# 4. 典型 CLI 调用示例（输出均落在用户工作目录 D:\MyWork\DemoProject）
npm run vc:media -- media_project --project-dir "D:\MyWork\DemoProject" --json '{"action":"create","projectId":"demo-3d","title":"Hardware Launch"}'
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

- **必需依赖**：**Node.js >= 22**（内置 `node:sqlite`）、`ffmpeg`、`ffprobe` 以及本地 Chrome / Edge / Chromium（可用 `VIDEOCREATOR_BROWSER_PATH` 指定）。运行 `npm install && npm run doctor` 核验。
- **可选增强工具**（按需安装并在 `agentforge.plugins.local.json` 或 `media_env` / `modeling_env` / `game_env` `action="configure"` 中经用户批准启用）：Blender（3D 棚拍 `render_studio_still` / 写渲分离并行 3D 场景）、`sculta-mcp`（硬表面参数化 `.glb`/`.svg`）、Manim（数学动画 `media_produce(action="manim")`）、`edge-tts` / `kokoro-local` / `openai-tts`（配音与字幕）、`asr-whisper` / `imagemagick` / `sox`（可选适配驱动）。游戏项目按需启用 `godot` 与 `godot-export-templates`。图形截图需要真实图形会话，打包需要与 Godot 二进制版本完全一致的导出模板。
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

接入后无需手工翻文档：MCP 握手自带 `instructions`，先调用 `domain_discover`、`domain_skill({ domain: "media", skillId: "videocreator-platform" })` 与 `domain_call({ domain: "media", tool: "media_env", arguments: { action: "registry" } })` 即可获得完整工作流路由。创建项目与生成产物时必须传入平台仓库之外的用户绝对目录 `projectDir`（或 CLI `--project-dir`）；本机个性化配置写入 gitignored 的 `agentforge.plugins.local.json`，避免污染仓库默认配置。

### 6 个独立 MCP Server（50 个唯一工具）与跨领域 DAG 编排

| MCP Server | 启动方式 | 工具数 | 用途 |
| --- | --- | ---: | --- |
| `agentforge-gateway` | `npm run mcp:gateway` | **4** | 推荐唯一全局挂载（~620 tok）：`domain_discover`、`domain_call`、`domain_resource`、`domain_skill`，懒启动并热复用 `media` / `modeling` / `game` / `control`。 |
| `agentforge-media` | `npm run mcp:media` | **15** | 图像、代码视频、扩散视频、音字幕、用户素材非破坏性剪辑、参考图、渲染、QC 与媒体 Worker。 |
| `agentforge-modeling` | `npm run mcp:modeling` | **10** | 程序化/Blender 5.3/Sculta 建模、PBR 贴图、写渲分离 3D 场景脚本与 `handoff_bundle`。 |
| `agentforge-game` | `npm run mcp:game` | **9** | Godot 4.x 脚手架、原子脚本补丁、GLB 导入、四级验证与 `handoff_bundle`。 |
| `agentforge-control` | `npm run mcp:control` | **8** | `platform_capabilities`、`creation_project`、`plan_manage`、`run_control`、`artifact_manage`、`patch_submit`、`get_server_info`、`preflight_check`。 |
| `agentforge-worker` | `platform/mcp/workerCli.ts` | **4** | 绑定单个 DAG 任务尝试的极窄 Worker MCP（仅任务契约、授权输入、暂存输出与提交）。 |

通过 `videocreator://platform-capabilities`、`videocreator://workflow-nodes` 和 `videocreator://plan-templates` 发现能力与模板。一个计划可用 `modeling.generate_glb` 生成模型，再将同一不可变 GLB 并行交给视频展示与 Godot 场景。游戏工作流见 [game-godot-4](domains/game/skills/game-godot-4/SKILL.md)。

### 查找资源

读取 `videocreator://resource-library` 或调用 `media_catalog(action="search_library")` 获取本机各目录的数量与用法（默认返回 Top 40 工程卡片和目录概览）。使用 `source: "all"` 跨 14 类检索，也可以直接选表中的 `source`。每页 `limit` 为 1–40，把返回的 `nextOffset` 作为下次 `offset`。选定 `source` 和 `itemId` 后可读完整元数据，增加 `includeSource: true` 可读取 TSX、GLSL、SVG、HTML、Python、Sculta 或工作流 JSON。

| `source` | 本机内容 | 用法 |
| --- | --- | --- |
| `models`、`materials`、`hdri` | 15 个 GLB，含 3 个附 Sculta 源码的参数化件，30 套 1K PBR，8 张 2K 摄影与 6 张合成 HDRI | `asset_manage(action="import_library")` 给模型指定 `materialId`，或在 Modeling MCP 用 `render_studio_still` 棚拍 |
| `blender-rigs` | 5 个 `bpy` 模块，覆盖影棚、转盘、剖视和材质 | Modeling MCP `render_studio_still` 出透明产品图，也可读取模块源码 |
| `shots`、`vectors` | 20 个 TSX 镜头、24 个 SVG | `shot_code(action="apply_preset")` 添加或更新自定义镜头。SVG 可绑定 `blueprintAssetId`，也可用 `pathData` 和 `viewBox` 描边 |
| `fonts`、`audio`、`luts` | 8 套 OFL 字体、69 条 CC0 音频、12 份 33³ LUT | 字体和声音导入项目，H.264 导出时使用 `lutId` |
| `shaders`、`manim` | 12 种背景、5 种转场、8 个数学和算法场景 | `media_produce(action="shader")` 输出 PNG 或 MP4（转场另传 `fromAssetId`/`toAssetId`）；`media_produce(action="manim")` 输出 MP4 |
| `image-templates`、`style-anchors` | 18 套排版、18 张带色板和提示词的风格图 | `media_produce(action="image_template")` 按 `defaultProps` 填字；`reference_manage(action="import", styleAnchorId=...)` 导入风格锚点 |
| `workflows` | Top 40 中 17–19 号工程的 30 份 ComfyUI 依赖映射 | 可按权重文件名、插件或节点名搜索，详情包含模型、插件和运行状态 |

13 类生产资源共 254+ 项，另有 30 条工作流映射。`commercialSafeOnly: true` 按目录许可和逐项例外筛选。署名要求、字体再分发条款和第三方素材范围见各目录的 `catalog.json` 与所附许可。工作流 JSON 的 MIT 许可仅覆盖工作流，模型权重、API 和生成内容各有适用条款。

### 从手机白模到海报和短片（Gateway / 独立域 MCP 样例）

以下示例使用已连接的 `agentforge-gateway` MCP SDK `client`。`projectDir` 为用户仓外工作目录，`itemId` 和 `presetId` 选取目录条目，`assetId` 给导入或生成的项目资产命名。示例参数为虚构产品数据。

```js
async function domainCall(domain, tool, args) {
  const result = await client.callTool(
    { name: "domain_call", arguments: { domain, tool, arguments: args } },
    undefined,
    { timeout: 600000 },
  )
  const text = result.content[0].text
  if (result.isError) throw new Error(text)
  const data = JSON.parse(text)
  if (data.ok === false) throw new Error(JSON.stringify(data.diagnostics ?? data))
  return data
}

const projectId = "lightform-launch"
const projectDir = "D:/MyWork/lightform-launch"
const media = (tool, args = {}) => domainCall("media", tool, { projectId, ...args })
await domainCall("media", "media_project", {
  action: "create", projectId, projectDir, name: "晨光系列",
  templateId: "tpl-3d-hardware-showcase", theme: "obsidian-editorial",
})
for (const [source, itemId, assetId] of [
  ["hdri", "photostudio-softbox", "studio"], ["fonts", "source-han-sans-sc", "cjk"],
  ["fonts", "jetbrains-mono", "mono"], ["audio", "lofi-again", "music"], ["audio", "keyboard-378085", "keys"],
]) {
  await media("asset_manage", { action: "import_library", source, itemId, assetId })
}
await media("asset_manage", { action: "import_library", source: "models", itemId: "phone", assetId: "device" })
await media("web_capture", {
  action: "still", assetId: "screen", width: 540, height: 1170,
  htmlContent: `<style>body{margin:0;padding-top:150px;text-align:center;color:white;font:28px Arial;background:linear-gradient(160deg,#302554,#815ee2 46%,#ffc69e)}h1{font-size:138px;margin:24px}</style>LIGHTFORM<h1>08:42</h1>`,
})
const still = await domainCall("modeling", "render_studio_still", {
  action: "still", projectDir, presetModelId: "phone", hdriId: "photostudio-softbox",
  placement: "right", azimuth: -30, elevation: 7, width: 1920, height: 1080,
})
await media("asset_manage", { action: "import", sourcePath: still.outputPath, kind: "image", assetId: "product" })
await media("media_produce", {
  action: "image_template", presetId: "launch-orbit", imageAssetId: "product", assetId: "poster",
  props: { brand: "LIGHTFORM", title: "薄如晨光", subtitle: "拉丝金属机身", detail: "晨光系列 · 产品发布会" },
})
await media("storyboard_manage", {
  action: "set_props", shotId: "hero-3d",
  props: { title: "薄如晨光", kicker: "LIGHTFORM", subtitle: "拉丝金属机身", modelAssetId: "device", hdriAssetId: "studio", screenAssetId: "screen", screenMeshName: "Screen" },
})
await media("media_produce", { action: "shader", presetId: "aurora-grid", assetId: "aurora" })
await media("shot_code", {
  action: "apply_preset", presetId: "bento-grid", shotId: "features", durationInFrames: 60,
  props: { title: "Lightform", subtitle: "晨光系列", items: ["6.7″", "全面屏", "48 h", "续航", "168 g", "轻量机身"], screenAssetId: "aurora" },
})
await media("render_media", { action: "still", shotId: "hero-3d", frame: 30, scale: 0.5 })
const video = await media("render_media", { action: "final", scale: 1, lutId: "film-print", normalizeLoudness: true, ensureAudioTrack: true })
const qc = await media("qc_and_report", { action: "verify_qc", requireAudio: true })
const frames = await media("qc_and_report", { action: "keyframes" })
const report = await media("qc_and_report", { action: "build_report" })
console.log(video.absolutePath, qc.state, frames.contactSheet, report.reportId)
```

`shot_code(action="apply_preset")` 使用新镜头 ID 或已有自定义镜头 ID。`storyboard_manage(action="replace")` 接收完整分镜，版本冲突时重新读取最新状态后合并修改。长片可传 `async: true`，同一 MCP 进程中用 `render_media(action="status", jobId=...)` 查询进度。验收时查看 `qc_and_report(action="verify_qc")` 的各项检查与 `keyframes` 返回的 3×2 联系表（可叠加 `action="visual_review"`），核对构图、文字和转场。

### 复用与环境

- **参考图**　用 `reference_manage(action="import", projectId=..., shotId=..., styleAnchorId="ceramic-orbit")` 得到 `id`，然后调用 `reference_manage(action="compare", ...)`。外部生图结果可用 `sourcePath` 导入。可选 ComfyUI 需要匹配的运行环境、模型和节点，30 份前端 JSON 的运行状态均为 `unverified`。
- **视频片段与非破坏性裁剪**　调用 `media_produce(action="manim"|"shader"|"diffusion_video")` 或 `web_capture(action="record")` 后，将 `asset.id` 绑定至 `video_clip.props.videoAssetId`；用户原始素材可通过 `asset_manage(action="trim_video"|"crop_image"|"slice_audio"|"extract_frame")` 非破坏性派生至 `assets/derived/*`。`source: "library"` 返回的 `recording` 提供录制参数，详见本机 `domains/media/presets/library/CATALOG.md`（第三方工程库为本机可选安装，已写入 `.gitignore`）。
- **混音**　FFmpeg 按旁白区间压低背景音乐，再用两遍 `loudnorm` 以 −14 LUFS 和 −1.5 dBTP 为目标处理混音；`musicTracks` 支持源区间裁切循环（`sourceTrimStartSec`/`sourceTrimEndSec`）与淡入淡出。音频素材目录位于本机 `domains/media/presets/audio/catalog.json`（重型二进制预设资源已写入 `.gitignore`，仅仓库内保留轻量代码/文本配方）。
- **本机依赖**　通过本机 `agentforge.plugins.local.json` 指定 Manim、Blender、Godot 等工具的安装位置。`.local/vite-scenes/` 保存网页离线构建和 `recording.json`。该目录与全部重型预设目录（`domains/media/presets/{library,audio,fonts,style-anchors,luts}/`、`domains/modeling/presets/{materials,hdri,models}/`、`examples/style-packs/static-visual/galleries/*.png`）均由 Git 忽略。换机时恢复所需文件，并核对工具路径与可用的录制入口。

## 文档索引

- 多领域控制面、模块边界和工程约束见 [平台架构](docs/platform-architecture.md)。
- 完整系统架构、6 个 MCP Server / 50 工具拓扑与功能实现详单见 [项目当前架构与功能实现文档](docs/ARCHITECTURE_AND_IMPLEMENTATION.md)。
- 外部资源入库与 6 道门禁规范见 [资源入库指南](docs/RESOURCE_INGESTION_GUIDE.md)。
