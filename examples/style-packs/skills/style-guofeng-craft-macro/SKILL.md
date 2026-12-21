---
name: style-guofeng-craft-macro
description: >-
  Direct traditional East Asian craft macro shots for video_diffusion. 用宣纸、瓷、绣、漆、木刻和剪纸的受力细节组织微距转场、首尾帧交接、同步拟音与书法后合成。
---

# 国风工艺微距 · Guofeng Craft Macro

先找观众能追踪的细节，再决定机位。镊尖挑起纸燕，纸影掠过青花，焦点落到鱼眼。三次变化都由同一次提拉引起。沿用用户指定的语言、题字与器物名称，无字需求贯穿成片。

## 按需读取

把下列相对路径传给 `read_skill({ skillId: "style-guofeng-craft-macro", relativePath })`。

| 需要决定的内容 | 参考 |
| --- | --- |
| 材质反应、动作五元组、转场四阶段 | [由器物带动转场](references/object-driven-transitions.md) |
| 微距机位、四帧检查、接帧、拟音与题字 | [微距机位与接帧](references/macro-camera-and-handoff.md) |

## MCP 工作流

1. **定物件与光。** 用 `get_plugin_registry` 核对 `imageProviders` 和 `videoProviders`，只使用 `enabled: true` 的资源。用 `import_reference` 登记实物图。把纹理样张归为 `texture_anchor`，把器形与纹样依据归为 `identity_truth`。用 `render_reference_sheet({ projectId })` 核对光向、比例与细节位置。
2. **写一镜。** 用 `update_storyboard` 保存 `stylePackId: "guofeng-craft-macro"`。在 `shot.notes` 写五元组「起态 → 动作与阻力 → 镜头与焦点 → 终态 → 同步拟音」。在 `continuityProps` 记录交给下一镜的缺口、方向和焦点。
3. **排动作。** 同一镜内保留接近、触发、中段共存、交接四个时刻（approach → trigger → mid-transition coexistence → handoff）。前一镜实际采用的 `last_frame` 作为后一镜的 `first_frame`。让同一张交接帧在时间线上只出现一次。
4. **核实路由。** 绑定 `referenceId` 后调用 `compile_storyboard_prompts({ projectId })`，逐镜看 `routing` 与参考角色。按 `read_skill({ skillId: "diffusion-video-pipeline" })` 处理首尾帧生成。缺少合适的已启用视频提供方时，用 `plate_animated` 驱动分层底图、纸影与移焦。
5. **合成与验收。** 只让视频模型生成无字底片。用 Remotion 叠入核准的书法与印章，把 `sfxCues` 对准受力帧。用 `render_shot_still` 检查镜内四个时刻，再看接缝。完成 `render_final` 后运行 `verify_qc({ projectId, sampleMode: "even" })`，用 `get_keyframes` 查看 3×2 总览并按原速核听。

VideoCreator 原创规范，采用 MIT 许可。
