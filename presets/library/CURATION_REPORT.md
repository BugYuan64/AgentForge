# VideoCreator Top 40 Resource Curation & Codex Orchestration Report

> 本报告完整记录本次 **Codex-only MCP 调整**、**多平台（Twitter/X、GitHub、东京 VPS 情报源）并发挖掘**、**100 分制筛选漏斗**、**7 路 Codex Worker 审计遥测** 与 **阶段 4 静态+无头 Chromium 实机验收证据**。

## 1. VideoCreator MCP Worker 配置调整（Codex-Only）

- 通过 `videocreator` MCP `configure_plugins` 将 `videocreator.plugins.json` 的 `workers` 调整为 **纯 Codex 单执行器高并发池**：
  - **唯一执行器**：`codex-cli`（彻底移除 `claude-cli` 及全部 fallback）
  - **实测路由与推理档位**：`model: "apc-cpa/GPT-6.2-Sol"`、`effort: "ultra"`、`tier: "high"`、`maxConcurrency: 6`
  - **四角色全绑定**：`director`、`template_filler`、`shot_coder`、`visual_reviewer` 全部指向 `codex-cli`
- **实测排障记录**：
  1. 烟测发现 `xinchi-gpt/gpt-6.3-astra` 上游明确拒绝无头 `codex exec`（HTTP 403 `client_not_allowed`），`auto/gpt-6.3-astra` 亦会随机路由至 `xinchi` 触发 403。
  2. `apc-cpa/GPT-6.3-Astra` 在 `low` 档 17.1s 完成，但在 `medium`/`high`/`ultra` 档因发布当日高峰限流出现 >60–300s 停滞（东京 VPS NodeSeek 情报源当日亦记录了 Astra 高峰响应下降）。
  3. `apc-cpa/GPT-6.2-Sol` 在 `high` 档（14.8s）与 `ultra` 档（17.1s）均稳定高速通过，因此生产编排与默认 Worker 配置锁定为 `apc-cpa/GPT-6.2-Sol`（`effort=ultra`），待 `apc-cpa/GPT-6.3-Astra` 负载平稳后可随时通过 `configure_plugins` 一键切回。

## 2. 多源挖掘漏斗与东京 VPS 信息源覆盖

| 阶段 | 数量 | 说明 |
| --- | ---: | --- |
| 原始线索与案例池 | **1,218+** | 覆盖 X/Twitter（`flowith-ai/awesome-gpt-6.3-astra` 1,063 例、`MartinDelophy`、`MagicCreator`）、Claude Fable/Opus（`fengyiqicoder` 309 例、`xianyu110` 1,019 例、`carpentry-liu` 822 例）、GitHub 26 组定向 API 检索、Comfy-Org 2026 索引（739 模板）、以及东京 VPS（`LightSail-Tokyo`）只读采集的 `info-acquisition` SQLite（V2EX/NodeSeek/TG）、`telegram-search-mcp` 频道与 261 引擎 SearXNG |
| 去重且含真实仓库/演示 URL | **984** | 含 278 个开源 GitHub 仓库 + 827 个可访问 Live Demo（121 个两者兼备） |
| 实测活性 + 去噪后有效池 | **330** | 排除广告/VPS 测评/空列表/归档死链，经 `gh api` 并发核验 241 个真实仓库元数据 + 18 个单文件 HTML 站点 HTTP 200 实测 |
| Codex 深度评分候选集 | **140** | 5 大分类各取前 28 项（`shortlist-batch-A/B.json`）交由 Codex Scorer A/B 交叉审计 |
| 最终入库 Top 40 | **40** | 5 个分类子目录严格各 8 项，剔除 GPL-3.0 直接合入风险，保留东京 VPS V2EX 发现的 `crispy-squish` 等跨源精品 |

## 3. Codex Orchestrator 并发执行审计遥测

全部 7 次正式 Codex Worker 运行均通过隔离 Profile（`-p worker`，禁用记忆与 `obsidian` MCP，严格文件所有权隔离，流式 JSONL 审计）：

| Worker | 模型 / 档位 | 耗时 | 退出码 | 缓存命中 / 输入 Token | 输出 Token | 可疑行为 |
| --- | --- | ---: | ---: | ---: | ---: | --- |
| `scorer-A`（3D/Video/Image 评分） | `apc-cpa/GPT-6.2-Sol` / `high` | 571.0s | `0` | 1,000,704 / 1,196,586 | 20,098 | `none` |
| `scorer-B`（Games/UI 评分） | `apc-cpa/GPT-6.2-Sol` / `high` | 302.1s | `0` | 376,320 / 500,168 | 10,931 | `none` |
| `pkg-3d`（#01–#08 深度打包） | `apc-cpa/GPT-6.2-Sol` / `ultra` | 546.3s | `0` | 1,160,960 / 1,390,782 | 16,850 | `none` |
| `pkg-video`（#09–#16 深度打包） | `apc-cpa/GPT-6.2-Sol` / `ultra` | 610.6s | `0` | 1,814,784 / 2,084,207 | 17,272 | `none` |
| `pkg-image`（#17–#24 深度打包） | `apc-cpa/GPT-6.2-Sol` / `ultra` | 493.5s | `0` | 1,053,696 / 1,270,070 | 18,114 | `none` |
| `pkg-games`（#25–#32 深度打包） | `apc-cpa/GPT-6.2-Sol` / `ultra` | 481.5s | `0` | 1,289,728 / 1,557,995 | 15,688 | `none` |
| `pkg-ui`（#33–#40 深度打包） | `apc-cpa/GPT-6.2-Sol` / `ultra` | 431.8s | `0` | 1,102,592 / 1,329,253 | 13,626 | `none` |

## 4. 阶段 4 静态与实机无头浏览器质检结果

- **结构与静态校验**：`40/40` `meta.json` 全字段通过、`40/40` 双语 `README.md`、`40/40` `entryPoint` 存在、`1,105` 份 JSON 零解析错误、`354` 份 Python 文件 `py_compile` 零语法错误、`0` 处密钥泄露、`0` 个 `.git`/`node_modules` 残留。
- **无头 Chromium WebGL 实机渲染验证**：覆盖 31 个含 HTML 入口的项目（其中 5 个为 TypeScript/Vite 源码项目需本地 `npm install && npm run dev` 启动；其余 26 个直接通过本地 HTTP 服务在 Chromium SwiftShader WebGL 下渲染），**30/31 通过核验并捕获 26 张真实 `preview/preview.png`**，已人工视觉抽检 11 张代表性截图（含 GPT-6.3-Astra 液氧甲烷发动机剖视、昆仑悬空天宫、果冻小河豚，Claude Fable 5.2 达芬奇活体手稿、Cinderwatch、哥斯拉四联代码海报、60 秒 Pelican 短片、赤龍、Sakuga VFX，以及 Claude Opus 5.5 萤火虫红树林与 Greifswald 3D 广场）。
- **如实披露的边界与缺口**：
  - 5 个 Vite/TS 源码工程（`05-model-x-3d-studio`、`23-joka-hd-poster-studio`、`26-brushwild-procedural-rpg`、`31-littlecity-sandbox-3d`、`37-rhinelab-archive-ui`）及 3 个使用裸模块导入的 Vite 工程（`13-room-at-dawn-film`、`29-papertrails-paper-world`、`32-crispy-squish-tokyo-vps`）需按各项目 `README.md` 执行 `npm install && npm run dev` 运行，不以静态 HTML 直接挂载运行。
  - 为保持资源库轻量可移植（总计约 301.9 MB），已排除各上游仓库中体积巨大的纯展示 `.mp4`/`.gif`/`.blend`/论文 PDF 文件；关键运行时 `.glb` 模型（`model-x.glb`、`fischerbrunnen.glb`、`tiles.glb`）已全部完整保留，个别缺失的大体积资源（如 `OpenShanshui` 67 张高分山峰贴图、`RhineLabUI` 2 个构建期 GLB）已在各自 `README.md` 与 `meta.json` 中如实注明。
