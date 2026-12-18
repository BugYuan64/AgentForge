# Static Visual Preset Galleries Index

> 由 `node scripts/build-preset-galleries.mjs` 自动生成，用于用户与视觉 Agent 快速预览并按编号/坐标选中平台内置的 18 张风格锚点图与 18 套离线 HTML 排版模板。引用单格时在 `compile_prompt_blueprint` 的 `referenceImages[].gridCell` 中填写对应 `rowX_colY`。

## 1. 风格锚点图（Style Anchors）

### Sheet A: `style-anchors-01-09.png`

| 编号 | Grid Cell | ID | 名称 | 分类 | 画幅 | 构图与视觉摘要 |
| --- | --- | --- | --- | --- | --- | --- |
| 01 | `row1_col1` | `ceramic-orbit` | 温白陶瓷 · 工业极简 | product | 16:9 (1920×1080) | 左侧留白，陶瓷产品偏右 |
| 02 | `row1_col2` | `clay-garden` | 花园手作 · 彩泥雕塑 | illustration | 3:4 (1350×1800) | 竖幅顶端留白，彩泥主形偏下 |
| 03 | `row1_col3` | `pearl-fold` | 冷蓝珠光 · 金属绸带 | abstract | 16:9 (1920×1080) | 暗蓝左留白，珠光主体偏右 |
| 04 | `row2_col1` | `resin-sun` | 琥珀日照 · 香氛静物 | product | 9:16 (1080×1920) | 斜向光影铺陈，主体居中偏下 |
| 05 | `row2_col2` | `mint-jelly` | 薄荷凝胶 · 软质积木 | illustration | 1:1 (1440×1440) | 方图中心堆叠，柔光通透凝胶 |
| 06 | `row2_col3` | `travertine-court` | 暖砂回廊 · 建筑静物 | architecture | 3:4 (1350×1800) | 中轴回廊，上方预留封面题栏 |
| 07 | `row3_col1` | `violet-core` | 紫电芯片 · 微距科技 | technology | 16:9 (1920×1080) | 右侧芯片微距，左侧暗部留白 |
| 08 | `row3_col2` | `ink-ridge` | 山水长卷 · 朱砂水墨 | ink | 9:16 (1080×1920) | 左上朱日，右上空纸下方墨山 |
| 09 | `row3_col3` | `kinetic-red` | 红黑节奏 · 瑞士网格印刷 | print | 3:4 (1080×1440) | 红黑几何下沉，顶部粗题留白 |

### Sheet B: `style-anchors-10-18.png`

| 编号 | Grid Cell | ID | 名称 | 分类 | 画幅 | 构图与视觉摘要 |
| --- | --- | --- | --- | --- | --- | --- |
| 10 | `row1_col1` | `riviera-sun` | 海岸日落 · 复古旅行杂志 | print | 16:9 (1920×1080) | 左侧海天留白，右侧落日建筑 |
| 11 | `row1_col2` | `cyan-blueprint` | 建筑蓝图 · 轴测分解 | architecture | 16:9 (1920×1080) | 右侧轴测分解，左侧说明留白 |
| 12 | `row1_col3` | `amber-scope` | 琥珀轨迹 · 暗黑科幻 HUD | technology | 16:9 (1920×1080) | 右侧琥珀轨迹，左侧深色信息区 |
| 13 | `row2_col1` | `silk-waveform` | 琥珀声场 · 生成艺术 | abstract | 1:1 (1440×1440) | 方形对称声波，上下暗边留白 |
| 14 | `row2_col2` | `layer-stack` | 分层架构 · 等距信息图 | infographic | 16:9 (1920×1080) | 左侧四层板件，右侧引线留白 |
| 15 | `row2_col3` | `cyanotype-fern` | 蓝晒蕨叶 · 植物印相 | print | 1:1 (1200×1200) | 蓝晒蕨影，中上部浅色留白 |
| 16 | `row3_col1` | `island-trail` | 等高线 · 户外地图 | infographic | 9:16 (1080×1920) | 等高线居中，上下暗带承载数据 |
| 17 | `row3_col2` | `bauhaus-columns` | 构成练习 · 包豪斯印刷 | print | 1:1 (1200×1200) | 左40%几何构成，右侧60%空 |
| 18 | `row3_col3` | `vector-desk` | 数据面板 · 扁平界面 | interface | 3:2 (1440×960) | 3:2扁平界面，面板与侧栏对齐 |

## 2. 离线 HTML 排版模板（Image Templates）

### Sheet C: `image-templates-01-09.png`

| 编号 | Grid Cell | ID | 名称 | 类型 | 画幅 | 默认底图 / 字体 | 版式摘要 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 01 | `row1_col1` | `launch-orbit` | 声学产品发布会主视觉 | launch | 16:9 (1920×1080) | `ceramic-orbit` / `source-han-sans-sc` | 左对齐发布标题，右侧陶瓷主视觉 |
| 02 | `row1_col2` | `clay-market` | 彩泥花园市集图文卡 | social | 3:4 (1080×1440) | `clay-garden` / `smiley-sans` | 顶部题签与活动信息，中景市集 |
| 03 | `row1_col3` | `creative-summit` | 创意峰会宽屏邀请函 | event | 16:9 (1920×1080) | `pearl-fold` / `source-han-sans-sc` | 左栏峰会信息，右侧珠光主视觉 |
| 04 | `row2_col1` | `amber-fragrance` | 琥珀香氛竖版广告 | poster | 9:16 (1080×1920) | `resin-sun` / `source-han-serif-sc` | 竖版香氛海报，上下信息留白 |
| 05 | `row2_col2` | `jelly-class` | 透明材质教程封面 | cover | 16:9 (1920×1080) | `mint-jelly` / `smiley-sans` | 左侧大标题，右侧凝胶教程标签 |
| 06 | `row2_col3` | `courtyard-journal` | 建筑杂志竖版封面 | editorial | 3:4 (1080×1440) | `travertine-court` / `source-han-serif-sc` | 刊头与底部标题，建筑中景 |
| 07 | `row3_col1` | `silicon-compare` | 硬件产品参数对比卡 | comparison | 16:9 (1920×1080) | `violet-core` / `source-han-sans-sc` | 左侧标题，右侧双列参数表 |
| 08 | `row3_col2` | `ink-folio` | 水墨竖题文化海报 | poster | 9:16 (1080×1920) | `ink-ridge` / `lxgw-wenkai` | 水墨竖排题栏，右侧留白画境 |
| 09 | `row3_col3` | `swiss-press` | 瑞士网格平面设计展 | event | 3:4 (1080×1440) | `kinetic-red` / `source-han-sans-sc` | 瑞士网格标题，底部展期地点 |

### Sheet D: `image-templates-10-18.png`

| 编号 | Grid Cell | ID | 名称 | 类型 | 画幅 | 默认底图 / 字体 | 版式摘要 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 10 | `row1_col1` | `coastal-issue` | 海岸旅行视频封面 | cover | 16:9 (1920×1080) | `riviera-sun` / `source-han-serif-sc` | 刊头与底部标题，海岸图文 |
| 11 | `row1_col2` | `blueprint-cut` | 建筑分解图解封面 | infographic | 16:9 (1920×1080) | `cyan-blueprint` / `source-han-sans-sc` | 左侧分层标题，右侧建筑轴测图 |
| 12 | `row1_col3` | `telemetry-report` | 飞行轨迹数据大屏 | infographic | 16:9 (1920×1080) | `amber-scope` / `source-han-sans-sc` | 左侧数据读数，右侧卫星轨迹 |
| 13 | `row2_col1` | `frequency-record` | 生成声波专辑封面 | cover | 1:1 (1200×1200) | `silk-waveform` / `source-han-serif-sc` | 方形封面，顶部标题与底部标签 |
| 14 | `row2_col2` | `platform-layers` | 四层系统架构信息图 | infographic | 16:9 (1920×1080) | `layer-stack` / `source-han-sans-sc` | 左侧标题，右侧四层系统架构 |
| 15 | `row2_col3` | `fern-notes` | 蓝晒植物读书卡 | social | 1:1 (1200×1200) | `cyanotype-fern` / `lxgw-wenkai` | 蓝晒植物底图，上方标题与正文 |
| 16 | `row3_col1` | `trail-guide` | 徒步路线竖屏攻略 | infographic | 9:16 (1080×1920) | `island-trail` / `smiley-sans` | 顶部标题，中部路线，底部三组数据 |
| 17 | `row3_col2` | `type-workshop` | 包豪斯课程方形海报 | poster | 1:1 (1200×1200) | `bauhaus-columns` / `source-han-sans-sc` | 左侧包豪斯标题，右侧几何构成 |
| 18 | `row3_col3` | `desk-preview` | 软件界面演示封面 | cover | 16:9 (1920×1080) | `vector-desk` / `source-han-sans-sc` | 左侧标题步骤，右侧仪表盘截图 |
