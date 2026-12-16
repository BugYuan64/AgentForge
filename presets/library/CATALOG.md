# VideoCreator Local Resource Library — Top 40 Curated Catalog

> **VideoCreator 本地高质量资源库总索引（Top 40）** · 覆盖 **GPT-6.3-Astra**、**GPT-6-Astra**、**Claude Fable 5.2**、**Claude Opus 5.5**、**ComfyUI 2026 官方工作流** 与 **东京 VPS 情报源（V2EX / NodeSeek / Telegram / SearXNG）**。按 5 大专业子目录严格分类隔离，每项均含真实源码/资产（`source/`）、结构化契约（`meta.json`）与中英双语拆解文档（`README.md`）。

## 一、库容与来源总览

- **入库总量**：**40 个顶级项目**（5 大子目录 × 各 8 项，零 GPL-3.0 源码混入）
- **真实源文件**：**9,310 个文件**，合计 **301.9 MB**
- **自动化静态质检**：40/40 `meta.json` 校验通过 · 40/40 双语 `README.md` · 40/40 入口实盘存在 · 1,105/1,105 JSON 零错误 · 354/354 Python 编译零错误 · 0 密钥泄露
- **无头 Chromium WebGL 实机截图**：已捕获 **26 张真实渲染截图**（`preview/preview.png`），含 30/31 HTML 入口静态或 Vite 源码级核验
- **MCP 资源地址**：`videocreator://resource-library`（直接读取 [catalog.json](./catalog.json)）

### 模型与来源分布

| 维度 | 分布统计 |
| --- | --- |
| **模型来源 (`modelOrigin`)** | `Claude-Fable`: **14** · `GPT-6.3-Astra`: **9** · `GPT-6-Astra`: **6** · `Open-Source-Craft`: **5** · `Claude-Opus`: **4** · `Multi-Model`: **2** |
| **采集平台 (`sourcePlatform`)** | `GitHub`: **29** · `Web-Demo`: **5** · `X-Twitter`: **5** · `Tokyo-VPS-Intel`: **1** |
| **许可证 (`license`)** | `MIT`: **30** · `Public-Demo-Attribution`: **5** · `Custom-Public-Attribution`: **4** · `Apache-2.0`: **1** |

## 二、分类子目录导航

- **[`3d-modeling/`](./3d-modeling/)** — **3D 建模与电影级场景**（3D Modeling & Cinematic Scenes）：Three.js, WebGPU, Blender Python (bpy), exploded engineering cutaways, parametric GLB hardware studios, and procedural 3D worlds.
- **[`video-motion/`](./video-motion/)** — **视频与动效模板**（Video & Motion Graphics Templates）：Single-HTML procedural short films, 630+ C++/3D animation styles, viral AI promo film workflows, Motion Canvas & AI motion-video templates.
- **[`image-gen-templates/`](./image-gen-templates/)** — **图像生成与 ComfyUI 工作流模板**（Image Generation & ComfyUI Workflows）：Official 2026 ComfyUI JSON workflows (Image/Vector/Upscale, Brand/Product/9-Grid/360HDR, Wan 2.2/LTX 2.5/Hunyuan3D/Trellis 2), sprite stacking, holo cards, ink art & poster studios.
- **[`web-games-interactive/`](./web-games-interactive/)** — **可玩网页游戏与交互 3D 世界**（Playable Web Games & Interactive 3D Worlds）：High-craft browser 3D RPGs, flight/underwater sandboxes, isometric tower defense, voxel musou action, paper worlds, and Tokyo VPS V2EX soft-body physics toys.
- **[`creative-ui-showcase/`](./creative-ui-showcase/)** — **创意 UI 与 WebGL 展示网站**（Creative UI & WebGL Showcase Websites）：Anime-reactive Sakuga VFX controls, Leonardo da Vinci interactive 3D codex, sci-fi archive UIs, subsurface jelly shaders, and bioluminescent dioramas.

## 3D 建模与电影级场景（`3d-modeling/` · 8 项）

| # | 项目 | 模型来源 | 评分 | 许可证 | 入口与预览 | VideoCreator 复用方式 |
|---:|---|---|---:|---|---|---|
| 01 | [**BeatAPI Six-Scene Interactive Three.js 3D Showcase Suite**](./3d-modeling/01-beatapi-threejs-scenes/README.md)<br>by `BeatAPI` | `GPT-6.3-Astra` | **93** | `MIT` | `source/demos/cyber-city-orbit/index.html` · [预览图](./3d-modeling/01-beatapi-threejs-scenes/preview/preview.png) | `capture_ui_page` |
| 02 | [**Methalox Rocket Engine — Exploded 3D Interactive Tour**](./3d-modeling/02-methalox-engine-tour/README.md)<br>by `finiyang` | `GPT-6.3-Astra` | **91** | `Public-Demo-Attribution` | `source/index.html` · [预览图](./3d-modeling/02-methalox-engine-tour/preview/preview.png) | `capture_ui_page` |
| 03 | [**Kunlun Celestial Palace Above the Clouds 3D**](./3d-modeling/03-kunlun-cloud-palace/README.md)<br>by `finiyang` | `GPT-6.3-Astra` | **88** | `Public-Demo-Attribution` | `source/index.html` · [预览图](./3d-modeling/03-kunlun-cloud-palace/preview/preview.png) | `capture_ui_page` |
| 04 | [**BlenderWorld — Procedural Blender 3D Scene & World Framework**](./3d-modeling/04-blenderworld-procedural/README.md)<br>by `QwenLM` | `GPT-6-Astra` | **88** | `MIT` | `source/blenderworld/__main__.py` | `model_3d_showcase` |
| 05 | [**Model X 3D Studio — 334-Piece Interactive Exploded Showcase**](./3d-modeling/05-model-x-3d-studio/README.md)<br>by `ashemag` | `GPT-6-Astra` | **89** | `Custom-Public-Attribution` | `source/vercel-app/index.html` | `capture_ui_page` |
| 06 | [**Yonkers Rises — City Boundary Walking Mech 3D Scene**](./3d-modeling/06-yonkers-rises-mech/README.md)<br>by `simonw` | `Claude-Fable` | **90** | `Apache-2.0` | `source/yonkers-rises.html` · [预览图](./3d-modeling/06-yonkers-rises-mech/preview/preview.png) | `capture_ui_page` |
| 07 | [**Softie WebGPU — Real-Time Soft-Body 3D Physics & Shaders**](./3d-modeling/07-softie-webgpu-physics/README.md)<br>by `yuanyang749` | `GPT-6-Astra` | **83** | `MIT` | `source/index.html` · [预览图](./3d-modeling/07-softie-webgpu-physics/preview/preview.png) | `capture_ui_page` |
| 08 | [**Living Greifswald — Procedural 3D Historic City Scene**](./3d-modeling/08-living-greifswald-3d/README.md)<br>by `Leichtbier` | `Claude-Opus` | **81** | `MIT` | `source/app/index.html` · [预览图](./3d-modeling/08-living-greifswald-3d/preview/preview.png) | `model_3d_showcase` |

## 视频与动效模板（`video-motion/` · 8 项）

| # | 项目 | 模型来源 | 评分 | 许可证 | 入口与预览 | VideoCreator 复用方式 |
|---:|---|---|---:|---|---|---|
| 09 | [**C++ 3D Styles — 630 Procedural Animation Styles & 15 Films**](./video-motion/09-cpp-3d-styles-cinema/README.md)<br>by `petergpt` | `GPT-6.3-Astra` | **98** | `MIT` | `source/examples/wet-enamel/main.cpp` | `custom_shot_reference` |
| 10 | [**China — Million-View Viral AI Code Promo Film & Workflow**](./video-motion/10-china-viral-promo-film/README.md)<br>by `zahT3` | `GPT-6.3-Astra` | **94** | `MIT` | `source/docs/workflow-general-en.html` · [预览图](./video-motion/10-china-viral-promo-film/preview/preview.png) | `capture_ui_page` |
| 11 | [**Crimson Loong (赤龍) — 90-Second 3D Dragon Film in One HTML**](./video-motion/11-crimson-loong-90s-film/README.md)<br>by `ChetasLua` | `Claude-Fable` | **93** | `Custom-Public-Attribution` | `source/index.html` · [预览图](./video-motion/11-crimson-loong-90s-film/preview/preview.png) | `capture_ui_page` |
| 12 | [**Castle Cinematic — Procedural 3D Fly-Through Short Film**](./video-motion/12-castle-cinematic-3d/README.md)<br>by `Leonxlnx` | `Claude-Fable` | **92** | `MIT` | `source/build.py` | `custom_shot_reference` |
| 13 | [**Room at Dawn — Photoreal Procedural Bedroom Film in Three.js**](./video-motion/13-room-at-dawn-film/README.md)<br>by `Leonxlnx` | `Claude-Fable` | **91** | `MIT` | `source/index.html` · [预览图](./video-motion/13-room-at-dawn-film/preview/preview.png) | `custom_shot_reference` |
| 14 | [**Motion Canvas Official Programmatic Animation Templates**](./video-motion/14-motion-canvas-examples/README.md)<br>by `motion-canvas` | `Open-Source-Craft` | **90** | `MIT` | `source/examples/logo/src/project.ts` | `custom_shot_reference` |
| 15 | [**The Last Good Pelican — 60s Hand-Drawn 2D Animated Short in Code**](./video-motion/15-last-good-pelican-short/README.md)<br>by `ChetasLua` | `Claude-Fable` | **86** | `MIT` | `source/pelican.html` · [预览图](./video-motion/15-last-good-pelican-short/preview/preview.png) | `capture_ui_page` |
| 16 | [**MotionVideo.xyz — AI Motion Graphics Templates & Agent Skills**](./video-motion/16-motionvideo-ai-templates/README.md)<br>by `motionvideohq` | `Multi-Model` | **88** | `MIT` | `source/apps/videos/src/index.ts` | `remotion_template` |

## 图像生成与 ComfyUI 工作流模板（`image-gen-templates/` · 8 项）

| # | 项目 | 模型来源 | 评分 | 许可证 | 入口与预览 | VideoCreator 复用方式 |
|---:|---|---|---:|---|---|---|
| 17 | [**ComfyUI Official 2026 Image, Edit, Vector SVG & Upscale Pack**](./image-gen-templates/17-comfyui-2026-image-vector/README.md)<br>by `Comfy-Org` | `Open-Source-Craft` | **93** | `MIT` | `source/workflows/image_z_image_turbo.json` | `comfyui_workflow` |
| 18 | [**ComfyUI Official 2026 Commercial Product, 9-Grid Ads & 360 HDR Pack**](./image-gen-templates/18-comfyui-2026-brand-product/README.md)<br>by `Comfy-Org` | `Open-Source-Craft` | **92** | `MIT` | `source/workflows/templates-9grid_social_media-v2.0.json` | `comfyui_workflow` |
| 19 | [**ComfyUI Official 2026 Video (Wan 2.2 / LTX 2.5) & 3D (Hunyuan3D / Trellis 2) Pack**](./image-gen-templates/19-comfyui-2026-video-3d/README.md)<br>by `Comfy-Org` | `Open-Source-Craft` | **91** | `MIT` | `source/workflows/video_wan2_2_14B_i2v.json` | `comfyui_workflow` |
| 20 | [**Sprite Stacking — 4-View Pixel-Art to Fake-3D Asset Generator**](./image-gen-templates/20-sprite-stacking-generator/README.md)<br>by `danielwh2` | `GPT-6.3-Astra` | **90** | `MIT` | `source/skills/sprite-stacking/scripts/viewer.html` · [预览图](./image-gen-templates/20-sprite-stacking-generator/preview/preview.png) | `capture_ui_page` |
| 21 | [**Holo Card Studio — Interactive Holographic Foil Card Generator**](./image-gen-templates/21-holo-card-studio/README.md)<br>by `EverettFish` | `Multi-Model` | **89** | `Custom-Public-Attribution` | `source/scripts/run_pipeline.py` | `capture_ui_page` |
| 22 | [**OpenShanshui — Procedural Chinese Ink Shanshui Generator**](./image-gen-templates/22-openshanshui-ink-art/README.md)<br>by `flowith-ai` | `GPT-6.3-Astra` | **90** | `MIT` | `source/examples/web/index.html` · [预览图](./image-gen-templates/22-openshanshui-ink-art/preview/preview.png) | `remotion_template` |
| 23 | [**Joka — Instant Text-to-HD Editorial Poster Studio**](./image-gen-templates/23-joka-hd-poster-studio/README.md)<br>by `joeseesun` | `GPT-6.3-Astra` | **86** | `MIT` | `source/index.html` | `capture_ui_page` |
| 24 | [**Godzilla Nights — Procedural Animated Canvas Posters & Art**](./image-gen-templates/24-godzilla-canvas-posters/README.md)<br>by `ChetasLua` | `Claude-Fable` | **81** | `MIT` | `source/index.html` · [预览图](./image-gen-templates/24-godzilla-canvas-posters/preview/preview.png) | `capture_ui_page` |

## 可玩网页游戏与交互 3D 世界（`web-games-interactive/` · 8 项）

| # | 项目 | 模型来源 | 评分 | 许可证 | 入口与预览 | VideoCreator 复用方式 |
|---:|---|---|---:|---|---|---|
| 25 | [**Windward — Walk, Dive & Fly Through a Procedural 3D Island**](./web-games-interactive/25-windward-island-3d/README.md)<br>by `jordanz00` | `Claude-Fable` | **95** | `MIT` | `source/index.html` · [预览图](./web-games-interactive/25-windward-island-3d/preview/preview.png) | `capture_ui_page` |
| 26 | [**Brushwild — Procedural Open-World 3D RPG in One HTML File**](./web-games-interactive/26-brushwild-procedural-rpg/README.md)<br>by `kevintngo` | `Claude-Fable` | **95** | `MIT` | `source/index.html` | `capture_ui_page` |
| 27 | [**Atlantis — Fly Through a Procedural Underwater City**](./web-games-interactive/27-atlantis-underwater-flight/README.md)<br>by `Noniv` | `Claude-Fable` | **94** | `MIT` | `source/index.html` · [预览图](./web-games-interactive/27-atlantis-underwater-flight/preview/preview.png) | `capture_ui_page` |
| 28 | [**Cinderwatch — Isometric 3D Tower Defense in One HTML File**](./web-games-interactive/28-cinderwatch-tower-defense/README.md)<br>by `kevintngo` | `Claude-Fable` | **93** | `MIT` | `source/index.html` · [预览图](./web-games-interactive/28-cinderwatch-tower-defense/preview/preview.png) | `capture_ui_page` |
| 29 | [**Papertrails — Explore an Endless Procedural Paper 3D World**](./web-games-interactive/29-papertrails-paper-world/README.md)<br>by `xikhar` | `Claude-Fable` | **91** | `MIT` | `source/index.html` · [预览图](./web-games-interactive/29-papertrails-paper-world/preview/preview.png) | `capture_ui_page` |
| 30 | [**Voxel Musou — Dynasty Warriors-Style 3D Voxel Action Game**](./web-games-interactive/30-voxel-musou-3d-action/README.md)<br>by `mike007jd` | `Claude-Opus` | **90** | `MIT` | `source/index.html` · [预览图](./web-games-interactive/30-voxel-musou-3d-action/preview/preview.png) | `capture_ui_page` |
| 31 | [**Little City — Hand-Drawn 3D Sandbox City Builder**](./web-games-interactive/31-littlecity-sandbox-3d/README.md)<br>by `yaoderek` | `Claude-Fable` | **89** | `MIT` | `source/index.html` | `capture_ui_page` |
| 32 | [**Crispy Squish — 3D Soft-Body Squishy Toy (Tokyo VPS V2EX Discovery)**](./web-games-interactive/32-crispy-squish-tokyo-vps/README.md)<br>by `luogao` | `Open-Source-Craft` | **87** | `Custom-Public-Attribution` | `source/index.html` · [预览图](./web-games-interactive/32-crispy-squish-tokyo-vps/preview/preview.png) | `capture_ui_page` |

## 创意 UI 与 WebGL 展示网站（`creative-ui-showcase/` · 8 项）

| # | 项目 | 模型来源 | 评分 | 许可证 | 入口与预览 | VideoCreator 复用方式 |
|---:|---|---|---:|---|---|---|
| 33 | [**Sakuga VFX — 31 Ordinary UI Controls That React Like Anime**](./creative-ui-showcase/33-sakuga-vfx-ui-controls/README.md)<br>by `finktheartist` | `Claude-Fable` | **96** | `MIT` | `source/index.html` · [预览图](./creative-ui-showcase/33-sakuga-vfx-ui-controls/preview/preview.png) | `capture_ui_page` |
| 34 | [**Da Vinci's Living Codex — Sketch to Interactive 3D Exploded View**](./creative-ui-showcase/34-davinci-living-codex/README.md)<br>by `coding-nanami` | `Claude-Fable` | **95** | `MIT` | `source/index.html` · [预览图](./creative-ui-showcase/34-davinci-living-codex/preview/preview.png) | `capture_ui_page` |
| 35 | [**Abyssal Living Deep — Seeded Procedural Underwater Ecosystem Showcase**](./creative-ui-showcase/35-abyssal-living-deep/README.md)<br>by `emollick` | `GPT-6-Astra` | **95** | `MIT` | `source/index.html` · [预览图](./creative-ui-showcase/35-abyssal-living-deep/preview/preview.png) | `capture_ui_page` |
| 36 | [**Jelly Pufferfish — Interactive Soft-Body 3D Shader Showcase**](./creative-ui-showcase/36-jelly-pufferfish-astra/README.md)<br>by `finiyang` | `GPT-6.3-Astra` | **92** | `Public-Demo-Attribution` | `source/index.html` · [预览图](./creative-ui-showcase/36-jelly-pufferfish-astra/preview/preview.png) | `capture_ui_page` |
| 37 | [**RhineLabUI — Sci-Fi Archive Interface in TypeScript + Three.js**](./creative-ui-showcase/37-rhinelab-archive-ui/README.md)<br>by `LBEILC` | `GPT-6-Astra` | **91** | `MIT` | `source/index.html` | `custom_shot_reference` |
| 38 | [**Launch Jelly — Spaceport Inside a Translucent Jelly Cube**](./creative-ui-showcase/38-launch-jelly-diorama/README.md)<br>by `vibecoded1` | `Claude-Opus` | **89** | `Public-Demo-Attribution` | `source/index.html` · [预览图](./creative-ui-showcase/38-launch-jelly-diorama/preview/preview.png) | `capture_ui_page` |
| 39 | [**Mangrove Lights — Bioluminescent Tidal Firefly Diorama**](./creative-ui-showcase/39-mangrove-lights-diorama/README.md)<br>by `vibecoded1` | `Claude-Opus` | **87** | `Public-Demo-Attribution` | `source/index.html` · [预览图](./creative-ui-showcase/39-mangrove-lights-diorama/preview/preview.png) | `capture_ui_page` |
| 40 | [**Orbital Core — Interactive 3D WebGL Showcase Website**](./creative-ui-showcase/40-orbital-core-showcase/README.md)<br>by `wangruofeng` | `GPT-6-Astra` | **87** | `MIT` | `source/index.html` · [预览图](./creative-ui-showcase/40-orbital-core-showcase/preview/preview.png) | `model_3d_showcase` |

## 三、在 VideoCreator MCP 中的标准调用方式

1. **发现资产**　外部大脑读取 `videocreator://resource-library`，或调用 `search_resource_library({ source: "library", limit: 40 })`。查找可组合的生产素材时读取 `videocreator://production-presets`，按 `source` 和 `itemId` 选取条目。完整制作示例见 [README](../../README.md#外部大脑通过-mcp-制作作品)。
2. **真实网页采集镜头 (`capture_ui_page`)**：使用本地静态服务器（如 `npx http-server` 或 `vite`）挂载任意 WebGL/Three.js/游戏/创意 UI 项目的 `source/`，调用 `capture_ui_page` 抓取高分辨率关键帧绑定至 `ui_demo` / `title_card`。
3. **3D 模型与蓝图镜头 (`model_3d_showcase`)**：直接通过 `import_asset` 导入 `05-model-x-3d-studio`（`model-x.glb`）、`08-living-greifswald-3d`（`fischerbrunnen.glb`）、`29-papertrails-paper-world`（`tiles.glb`）等 `.glb` 模型资产。
4. **ComfyUI 图像、视频与 3D**　17、18、19 号工程提供 30 份前端工作流 JSON。使用 `search_resource_library({ source: "workflows", query: "z_image_turbo_bf16.safetensors" })` 检索 [依赖清单](../workflows/catalog.json)。启用外部 `comfy-mcp` 前核对权重、节点版本、API 需求与插件支持的输入格式。MIT 适用于 JSON，运行时验证状态为 `unverified`。
5. **定制 TSX 动效参考 (`write_custom_shot` + `render_shot_still`)**：参考 `09-cpp-3d-styles-cinema`、`11-crimson-loong-90s-film`、`14-motion-canvas-examples`、`16-motionvideo-ai-templates`、`24-godzilla-canvas-posters` 与 `33-sakuga-vfx-ui-controls` 的时间轴、缓动曲线与着色器配方。

## 四、将网页录成项目素材

优先选检索结果里带 `recording` 的条目。例如 `record_web_scene({ projectId, libraryItemId: "03", clean: true, frameMode: "renderAt", width: 1280, height: 720, fps: 30, durationSec: 4 })`。将返回的 `asset.id` 填入 `video_clip.props.videoAssetId`。录制只包含画面，旁白、拟音和音乐分别在项目中编排。

| 编号 | 本机录制方式 |
| --- | --- |
| 02、03、36 | 仅显示主画布，按帧设置场景时钟。原作标注 `Public-Demo-Attribution`，使用前核对授权范围与署名 |
| 13 | 纯净模式逐帧调用 `window.renderAt(seconds)`。单独复用原声时按构建目录 `dist/CREDITS.md` 的 CC BY 4.0 条款署名 |
| 07、26、29、31、35、40 | 离线构建，纯净模式实时采集。07 使用 WebGPU |
| 23 | 实时录制海报编辑器界面，使用 `clean: false` |

本地构建位于 `.local/vite-scenes/<完整条目 ID>/dist/`，同级 `recording.json` 给出默认值。显式设置 `clean: false` 时默认实时录制。05、32、37 保留为参考工程，加载其 Vite 源码前需另行解决许可、素材和构建依赖。
