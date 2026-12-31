# Bevel and reflection tests

1. Apply object scale before tuning bevel width. Pick a real-scale width from the part drawing or use a measured test section. Check adjoining panel gaps with the bevels active and preserve highlight continuity from the main profile to the closeup.
2. In Blender, build a material test strip with brushed metal, satin polymer, and the specified glass. Align metal anisotropy to the brush direction with the UV tangent. Use an IOR near 1.5 for the glass as a starting point and match the material spec where available.
3. Set a long rectangular area light and move it through three positions while keeping exposure fixed. Follow the strip reflection across large curved surfaces and seams. If it pinches or breaks away from an intended crease, inspect topology and normals before changing material roughness.
4. Inspect the final model with `inspect_glb(action="qc")`. For a GLB handoff, compare the closeup in the target viewer with the Blender preview. Verify the intended roughness and reflected detail, especially where procedural layers or anisotropy need viewer support or a compatible approximation.
