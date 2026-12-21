# Material and structure

## Cut the sheet before rigging it

Lay out the closed spread in one unit system. For a 200 mm page modeled two units wide, 0.3 mm cardstock is `0.003` units thick. Give tabs, slots and exposed edges the same scale. Check the narrowest paper bridge at delivery resolution.

| Part | Build in Three.js 0.187 | Check in the folded state |
| --- | --- | --- |
| Board or straight flap | Use thin `boxGeometry` and keep all faces planar. | Its lower face clears the desk and its free edge stays inside the page. |
| Cut silhouette | Draw a closed `THREE.Shape` in local XY. Put closed cutouts with opposite winding in `shape.holes`. Extrude along Z with `depth` equal to the stock thickness and `bevelEnabled: false`. | Look through each hole from both sides. A bridge must connect every island of paper. |
| Score and tab | Split the stock into rigid panels at the score. Parent each moving panel to a group on that edge. Add a folded foot or glued tab to show the support. | The pivot stays on the page. The tab fits the slot with space for its thickness. |
| Layered backdrop | Stack distinct sheets with spacers, narrow supports and deliberate gaps. | The side view explains each gap. Adjacent cut edges never flicker. |

For an extruded outline, set its origin on the score and center the thickness by translating the geometry by `-depth / 2` along Z. Give the two caps dyed stock and the side walls a slightly lighter core. Keep a single stock's thickness constant across shots.

## Make paper read at a distance

- Use `meshStandardMaterial` with `metalness={0}` and `roughness={0.9}`. Pick two contrasting stocks, a neutral board and a small accent for the pull tab. Test their silhouettes in grayscale.
- If a close-up needs fiber, generate a small seeded grain map once per stock and map it in sheet coordinates. Keep the grain direction aligned with the cut part as it rotates. Assign color maps `THREE.SRGBColorSpace` and leave roughness maps as data.
- Let the edge and its shadow convey thickness. A small fixed nick in the silhouette can identify the same piece in the next view. Keep the hinge line straight and the foot planted.

## Test the linkage

A window lifts as the spread opens. Mount the wall group on the base, the shutter group on the wall's window jamb and the latch on the shutter. Moving the wall now carries both children. Delay the shutter until it clears the opposing page. Reverse that order to close the book.

Inspect the side view at the extremes and halfway through travel. If a tip crosses another sheet, shorten the tip, shift its score or change the opening order. Then check [hinge timing and light](camera-motion-and-checks.md) from the delivery camera.
