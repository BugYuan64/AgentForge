---
name: style-guofeng-craft-macro
description: >-
  Direct traditional East Asian craft macro shots for video_diffusion. 用宣纸、瓷、绣、漆、木刻和剪纸的受力细节组织微距转场、首尾帧交接、同步拟音与书法后合成。
domain: video
domains: [video, media]
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["guofeng craft", "chinese craft macro", "oriental craft", "国风微距", "国风工艺", "非遗微距", "宣纸瓷绣"]
---

# 国风工艺微距 · Guofeng Craft Macro

让器物带镜头往前走。观众从受力点看见一层材质移开，另一层的纹理和声音接过叙事。

沿用用户指定的语言、题字与器物名称，无字需求贯穿成片。

## 适用场景

- 适合器物特写与工艺短片、博物馆细节导览、以材质变化串联的片头、节气与手作故事。
- 依赖全景调度的群戏、看不清受力点的高速混剪、要求模型精确书写题字的镜头，适配度低。

## 按需读取

把下列相对路径传给 `media_catalog({ action: "read_skill", skillId: "style-guofeng-craft-macro", relativePath })`。

| 需要决定的内容 | 参考 |
| --- | --- |
| 材质反应、动作五元组、转场四阶段 | [由器物带动转场](references/object-driven-transitions.md) |
| 用色布光、微距机位、节奏、四帧检查、接帧、拟音与题字 | [微距机位与接帧](references/macro-camera-and-handoff.md) |

## MCP 工作流

1. **定物件与光。** 用 `media_env(action="registry")` 核对 `imageProviders` 和 `videoProviders`，只使用 `enabled: true` 的资源。用 `reference_manage(action="import")` 登记实物图。把纹理样张归为 `texture_anchor`，把器形与纹样依据归为 `identity_truth`。用 `reference_manage({ action: "sheet", projectId })` 核对光向、比例与细节位置。
2. **写一镜。** 先用 `media_catalog({ action: "read_skill", skillId: "style-guofeng-craft-macro" })` 读取本技能及所需参考。用 `storyboard_manage(action="replace")` 将全片沿用的用色、光线与构图规则写入 `styleBible`，通过 `themeOverrides` 按用户主题应用配色。在 `shot.notes` 写五元组「起态 → 动作与阻力 → 镜头与焦点 → 终态 → 同步拟音」。在 `continuityProps` 记录交给下一镜的缺口、工具位置、纹样朝向、焦点和运动方向。
3. **排动作。** 同一镜内保留接近、触发、中段共存、交接四个时刻（approach → trigger → mid-transition coexistence → handoff）。前一镜实际采用的 `last_frame` 作为后一镜的 `first_frame`。让同一张交接帧在时间线上只出现一次。
4. **核实路由。** 绑定 `referenceId` 后调用 `prompt_manage({ action: "compile_storyboard", projectId })`，逐镜看 `routing` 与参考角色。按 `media_catalog({ action: "read_skill", skillId: "diffusion-video-pipeline" })` 处理首尾帧生成。缺少合适的已启用视频提供方时，须向用户申请批准启用扩散提供方（Option B），或显式切换为 `code_motion` 纯程序化水墨/宣纸剧场渲染（不再退回 2.5D 静图幻灯片）。
5. **合成与验收。** 只让视频模型生成无字底片。动作锁定后，用 Remotion 叠入核准的书法与印章，把 `sfxCues` 对准受力帧。用 `render_media(action="still")` 检查镜内四个时刻，再看接缝。完成 `render_media(action="final")` 后运行 `qc_and_report({ action: "verify_qc", projectId, sampleMode: "even" })`，用 `qc_and_report(action="keyframes")` 查看 3×2 总览并按原速核听。

## 禁用做法

- 用全屏溶解、烟雾或闪白代替接触过程。
- 纸、釉、木纹和丝线无缘由地互相熔化。
- 受力点被虚焦遮住或工具穿透器物。
- 交接时纹样翻转、缺口复原、光向跳变。
- 让视频模型书写最终片名、书法题字或印文。

## 许可与署名

VideoCreator 原创规范，采用 MIT 许可。

VideoCreator original clean-room specification (MIT)
