# 3D Modeling 6-Axis Visual Review Scorecard (`modelingScorecard`)

Every `modeling` visual review MUST output `modelingScorecard` with numeric scores (`0..10`) on all 6 axes. Any axis `< 6` is an automatic blocking failure (`verdict: "revise"`).

| Axis | 8–10 (Production Ready) | 6–7 (Acceptable with Minor Polish) | 0–5 (Blocking — MUST `revise`) |
| --- | --- | --- | --- |
| `geometryCraft` | Clean multi-scale silhouette, authentic folds/bevels/seams, credible anatomy or machined precision | Minor silhouette softness or secondary prop simplification | Obvious sphere/cube primitive blockout, sausage limbs, stiff flat planes pretending to be draped cloth, broken bevels, flipped normals, faceted curves |
| `referenceFidelity` | Faithful to user brief & staged `REF_*` anchors across subjects, framing, mood, and modality | Minor stylistic interpretation while keeping core subjects & framing | Missing primary subject/character without authorization, wrong medium/mood, or severe visual quality gap vs `REF_*` |
| `opticalSharpness` | Crisp hero focus, clean micro-textures/hair/edges, controlled bokeh restricted to peripheral frame | Slight foreground/background softness while hero stays sharp | Aggressive shallow DoF (`f/2.x`) blurring focal props, heavy OIDN denoising smudge on fur/dark textures, muddy low-res reflections |
| `materialLighting` | Distinct PBR roughness/metalness/IOR/SSS separation, natural AgX highlights & shadow depth | Slight specularity or bounce imbalance | Uniform plastic sheen, flat unshaded albedo, crushed shapeless black silhouette, blown-out clipped clay highlights |
| `groundingCleanEdges` | Every prop sits solidly with contact shadows; clean frame borders with zero clipping | Minor tangent touch or tight margin | Floating props, grass/mesh interpenetration, stray cylinder/branch poking into frame corner, unintended cropped hero prop |
| `deliveryParity` | Clay and Beauty passes align pixel-for-pixel; GLB has valid UVs & baked PBR matching Cycles | Minor lighting shift between Blender and real-time preview | Misaligned clay-vs-render framing, rippled water leaking into flat-clay pass, bare untextured/zero-UV GLB delivered for WebGL/Godot |
