---
name: style-hard-surface-industrial-pbr
description: Present precision industrial 3D hardware with physically plausible metallic/anodized PBR shaders, clean edge-bevel highlights, and calibrated darkroom studio sweeps.
domain: modeling
kind: style
targetRoles: [director, worker, visual_reviewer]
loadPolicy: on_demand
styleKeywords: ["hard-surface pbr", "industrial pbr", "anodized studio pbr", "硬表面pbr", "工业设计质感", "金属棚拍渲染"]
---

# Hard-Surface Industrial PBR · 硬表面棚拍质感

## Material & lighting anchors

- Pair chamfered hard-surface topology (consistent bevel widths, weighted normals, crisp panel gaps) with physically plausible PBR values: anisotropic brushed aluminum, micro-blasted anodized alloy, satin polycarbonate, and optical glass (`IOR ~ 1.49–1.52`).
- Use subtle roughness micro-variation (no noisy procedural grime unless requested) so softbox area lights sweep smoothly across curved fillets and machined bevels.
- Light inside an AgX-managed darkroom or neutral architectural sweep with long strip softboxes positioned to trace hero silhouettes, controlled dark reflectors for contrast, and a grounded contact shadow plane.
- Keep focal length (50–85 mm) and camera elevation disciplined across turntable and macro-detail inspection stills.

## Review checks

- Inspect bevel specular continuity, seam alignment, metallic albedo energy conservation, and crisp glass/screen reflections in `inspect_glb(visual_review)`.
- Reject faceted silhouettes, unshaded flat plastic look, floating fasteners, blown-out mirror highlights, or flipped normals.
