---
name: style-papercraft-3d
description: >-
  Build hinged pop-up books, folded cardstock sets and miniature paper mechanisms in VideoCreator video_code with Remotion, @remotion/three and Three.js 0.187. Works entirely from geometry without an image-generation API.
---

# Papercraft 3D · 立体纸艺

Show how the object opens. Start with a flat pattern, name the score that moves first and decide which tab stops the final panel. Preserve approved names and copy in the requested language. Keep text-free scenes clear of lettering.

## Read by task

Use `read_skill({ skillId: "style-papercraft-3d", relativePath })` with the linked path.

| Decision | Reference |
| --- | --- |
| Stock, cuts, pivots and supports | [Material and structure](references/material-and-structure-laws.md) |
| Lens, spring timing, lighting and frame checks | [Camera, motion and checks](references/camera-motion-and-checks.md) |

## MCP workflow

1. Call `get_plugin_registry({ detail: "full" })` and check the enabled `remotion-three-3d` engine and allowed imports. Use `get_component_catalog` to identify available shots. Build working folds as a custom shot with `ThreeCanvas` from `@remotion/three`.
2. Save `stylePackId: "papercraft-3d"` with `update_storyboard`. Default to `visualDriver: "code_only"`. Describe the stock, pivot, opening order and landed silhouette in `shot.notes`. Keep the same crease and stock colors in `continuityProps` across cuts.
3. For supplied design anchors, call `import_reference` and inspect `render_reference_sheet({ projectId })`. Set `referenceId` and `visualDriver: "reference_guided_code"` when the drawing guides geometry. Use `compile_storyboard_prompts({ projectId })` to check each shot's action and routing.
4. Reuse shared folds with `write_shared_module`. Submit `write_custom_shot({ projectId, shotId, tsxCode })` and resolve diagnostics. Derive camera and hinge angles from `useCurrentFrame()` and `useVideoConfig()`. Place exact titles in a separate Remotion layer.
5. Use `render_shot_still` at rest, mid-lift, maximum travel and landing. Check clearance in `render_shot_preview`. After `render_final`, run `verify_qc({ projectId, sampleMode: "even" })` and inspect the 3×2 sheet with `get_keyframes`.

## Attribution and MIT License

Adapted from xikhar/papercraft (MIT License, Copyright (c) 2026 Shikhar). [Upstream project](https://github.com/xikhar/papercraft)

```text
MIT License

Copyright (c) 2026 Shikhar

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
