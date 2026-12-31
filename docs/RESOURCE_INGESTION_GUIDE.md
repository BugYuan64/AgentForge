# AgentForge / VideoCreator 资源库入库与分类规范

> 本文档定义平台资源库的官方分类、目录命名、工艺分析元数据（L1/L2）与六道自动化验收门禁。所有内置预设、精选参考项目及用户外置扩展包均遵循同一标准，由 `npm run validate:presets` 自动校验。

---

## 1. 边界红线（永不混放）

| 资产类型 | 归属目录 | 是否属于资源库 |
| --- | --- | --- |
| 内置技能池（Skills） | `host/skills/`、`domains/{image,video,modeling,game}/skills/{domain,styles}/`（`.agents/skills/` 仅作宿主自动发现镜像） | **否**（独立 3 层技能池，磁盘共 **86** 个内置 `SKILL.md`（7 个角色核心与平台指南、44 个域级技能、35 个按需风格技能），v5 注册表已索引 86/86，受 Built-in 治理边界管控） |
| 角色章程（Role Charters） | `host/roles/`（`director.AGENTS.md`、`visual_reviewer.AGENTS.md`、`worker.AGENTS.md`） | **否**（平台角色契约） |
| 提示词规范包 | `examples/style-packs/`（可选示例） | 只读提示词规则/画廊参考，不走二进制素材导入 |
| 原子生产预设（Tier 1） | `domains/{video,modeling}/presets/<category>/` | **是** |
| Godot 内置预设 | `domains/game/presets/{rigs,systems,ui,shaders,test-harnesses}/` | **是**（`builtin-game-presets`，通过 `game_skills` 或 `videocreator://game-presets` 浏览） |
| 精选参考项目库（Tier 2） | `domains/video/presets/library/<domain>/<nn-slug>/` | **是**（本机可选安装，已写入 `.gitignore`） |
| 用户外置扩展包（Tier 3） | 本机任意路径 + `resources/registry/agentforge.resources.local.json` 的 `resources[]` | **是**（强制复用 Tier 1/2 同一 Schema） |

---

## 2. 三层正交分类体系

### Tier 1：原子生产预设（`domains/{video,modeling}/presets/<category>/`）

面向直接导入或单步调用的单一素材与可执行配方，每个类目根目录下维护唯一的 `catalog.json`：

- **二进制/媒体资产类（8 类）**：
  - `audio`（背景配乐 `music/`、循环垫乐 `bgm/`、拟音 `sfx/`）
  - `hdri`（环境光照 `.hdr`/`.exr`）
  - `models`（参数化/网格 3D `.glb` 及配套 `.sculta`）
  - `materials`（PBR 贴图组：`baseColor`/`normal`/`roughness`/`metalness`/`ao`/`height`/`orm`）
  - `fonts`（商用安全字体 `.woff2`/`.ttf`/`.otf`）
  - `vectors`（矢量图形/蓝图 `.svg`）
  - `luts`（电影级调色 `.cube`）
  - `style-anchors`（视觉锚点参考图 + 调色板/排版/提示词 Token）
- **可执行代码/模板配方类（6 类）**：
  - `shots`（Remotion TSX 镜头模板）
  - `shaders`（GLSL 程序化背景/转场/静帧）
  - `image-templates`（HTML/CSS 精确排版静图模板）
  - `manim`（数学/科普 Python Manim 场景脚本）
  - `blender-rigs`（Blender `bpy` 棚拍布光/相机脚本）
  - `workflows`（ComfyUI JSON 工作流依赖清单）

**命名规则**：条目 `id` 一律 `kebab-case`（`^[a-z0-9][a-z0-9_-]*$`），同一 `pack` 同类目下唯一。

### Tier 2：精选参考项目库（`domains/video/presets/library/<domain>/<nn-slug>/`）

面向**工艺学习、模块架构参考、可迁移手法提取、以及 GLB/SVG 提取或网页录屏**的高质量多文件参考工程。固定 5 大领域子目录：

1. `3d-modeling/` — 3D 建模、工程剖视、着色器与 Three.js / WebGPU / Blender 场景
2. `video-motion/` — 代码短片、动效引擎、节奏剪辑与 AI 宣传片工作流
3. `image-gen-templates/` — 图像生成模板、ComfyUI 工作流、海报/卡牌与水墨系统
4. `web-games-interactive/` — 可玩网页游戏、物理玩具、关卡循环与交互 3D 世界
5. `creative-ui-showcase/` — 创意 UI、动效交互组件、手稿/档案界面与材质视觉

**标准目录骨架**（新增项目编号从 `41-<slug>` 递增）：

```text
domains/video/presets/library/<domain>/<nn-slug>/
  meta.json            # L1 结构化索引卡片（与根目录 catalog.json 同步）
  README.md            # L2 五段式双语工艺拆解文档
  preview/
    preview.png        # 真实渲染预览图（供 MCP includePreview 直接返回 image 块）
  source/              # 清洗后的核心源码与必要运行时资产
```

### Tier 3：用户外置扩展包（`external_pack`）

当需要扩充大型私有素材、品牌字体、商业音乐库或团队内部参考工程时，**不要直接塞进主仓库**：

1. 在本机任意独立目录按 Tier 1（`<root>/<category>/catalog.json`）或 Tier 2（`<root>/library/catalog.json`）组织文件；
2. 以 `resources/registry/agentforge.resources.json`（`schemaVersion: 5`）为模板，在 `resources/registry/agentforge.resources.local.json` 的 `resources[]` 中登记外置包。填写唯一的 `id`、显示名称 `name` 与 `enabled`。使用 `adapterId: "asset_pack_fs"`，在 `tags` 中声明 `category:asset_pack`、适用的 `domain:*` 和 `transport:fs_pack`，在 `binding` 中设置 `kind: "fs_pack"`、`source: "external_pack"` 和 `rootPath`，并在 `config` 中设置 `categories` 和 `priority`。启用项受 Option B 审批锁管控；
3. 运行 `npm run validate:presets -- --pack-id <id>`，并确认报告包含该扩展包的校验结果。

---

## 3. 必填工艺分析元数据（L1 + L2）

资源库的核心价值不仅是“存文件”，而是让外部 Agent 与 Worker **一眼看懂为什么好、模块怎么拆、怎么迁移复用**。

### 3.1 Tier 2 参考项目必填字段（`meta.json` & `domains/video/presets/library/catalog.json`）

| 字段 | 类型 | 必填要求 |
| --- | --- | --- |
| `whyItShines` | `string[]`（2–6 条） | 写具体视觉/技术/交互亮点（如“采用 3 层半透明剖视 + 燃料管路粒子流”），禁止“画面很好”类空话 |
| `moduleMap` | `Array<{ module, role, files }>`（1–12 项） | 列出核心模块名、职责分工与真实源文件路径 |
| `extractablePatterns` | `string[]`（2–8 条） | 提炼可迁移到 Remotion / Blender / Godot / 生图的具体手法或参数公式 |
| `reuseModes` | `ResourceReuseMode[]`（1–6 项） | 多值枚举：`inspect_pattern` / `extract_glb_or_svg` / `record_web_scene` / `capture_ui_page` / `reference_style` / `run_workflow` |
| `searchKeywordsZh` | `string[]`（3–24 项） | 中文高频检索词（如“爆炸图”、“液氧发动机”、“赛博档案”、“粒子拖尾”） |

### 3.2 Tier 2 `README.md` 统一五段式模板

1. **核心亮点与适用场景（Why It Shines）**
2. **目录与模块架构拆解（Module Architecture）**
3. **关键参数 / 着色器 / 节奏与动效配方（Key Parameters & Formulas）**
4. **可迁移复用指南与运行边界（Reuse & Runtime Notes）**（明确静态可录 vs 需 Vite 构建，说明已精简项）
5. **来源与许可声明（Provenance & License）**

### 3.3 Tier 1 原子预设扩展字段（`domains/{video,modeling}/presets/<category>/catalog.json`）

- 全类目标准字段：`summary`（一句话定位）、`whyGood`（为什么值得选）、`tagsZh`（中文检索词数组）、`domains`（适用领域：`video`/`image`/`modeling`/`game`）。
- `audio` 音乐/垫乐条目额外必填：`bpm`（实测或准确节拍，纯单次拟音/环境白噪可省略）、`mood`（情绪词数组）、`energyCurve`（`ambient` / `steady` / `gradual_build` / `build_drop` / `percussive_pulse` / `one_shot`）。
- 视觉类条目支持 `previewImage`（单图路径或指向 3×3 画廊图）。

---

## 4. 六道自动化入库门禁

运行 `npm run validate:presets` 自动执行以下 6 项检查：

1. **许可与商用门禁（`license_commercial`）**：`license` 不得为空；商用白名单为 `MIT`、`Apache-2.0`、`CC0-1.0`、`OFL-1.1`；其他许可必须显式标注 `commercialSafe: false`；**严禁静态合入 GPL/AGPL 传染性源码**。
2. **仓库卫生与安全门禁（`hygiene_security`）**：禁止 `.git`、`node_modules`、`__pycache__`、`.DS_Store`；扫描明文 API Key/私钥模式；对超大未声明展示文件（> 25 MiB 非运行时媒体）告警。
3. **路径与引用完整门禁（`path_integrity`）**：所有 `relativeDir`、`entryPoint`、`relativePath`、`previewImage`、`maps`、`moduleMap[].files` 必须严格落在 pack 根目录内且真实存在。
4. **语法与媒体门禁（`syntax_media`）**：所有 `catalog.json` / `meta.json` 合法 JSON；`README.md` 非空且达到最小信息量；Tier 2 含真实源码文件。
5. **工艺元数据门禁（`craft_metadata`）**：Tier 2 校验 `whyItShines` / `moduleMap` / `extractablePatterns` / `reuseModes` / `searchKeywordsZh`；Tier 1 校验 `summary` / `whyGood` / `tagsZh` / `domains`（音乐类校验 `bpm` / `mood` / `energyCurve`）。
6. **去重与同源同步门禁（`dedupe_sync`）**：同 pack 同类目禁止重复 ID；Tier 2 根目录 `catalog.json` 与各子目录 `meta.json` 核心字段保持一致。

---

## 5. 日常扩充 3 步操作

```bash
# 1. 生成 Tier 1 或 Tier 2 骨架（自动创建标准目录、meta.json 与五段式 README.md）
npx tsx adapters/devCli.ts resource-scaffold --tier library --category video-motion --id 41-my-showcase --title "My Showcase"

# 2. 放入 source/ 源码与 preview/preview.png，填写 meta.json 工艺字段与 README.md
# 3. 跑全库校验（含外置扩展包）
npm run validate:presets
```
