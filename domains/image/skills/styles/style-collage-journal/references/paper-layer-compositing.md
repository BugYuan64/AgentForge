# Paper layer compositing

1. Build one paper base and a separate cutout for each photo, scrap, and tape tab. Put fiber on the base and exposed paper, with a quiet backing behind captions. Keep the white border and photo in one group so their corners move together.
2. For an upper-left key on a 1200 px-wide canvas, start with a 3 px right and 6 px down offset for a lifted print, with an 8–12 px blur. Give flat tape a narrower shadow and a short shadow beneath a lifted end. Scale these offsets with the canvas and orient them to the page.
3. Lay out the four-strip canary as separate rectangles of different lengths. Alternate the anchor edge, give each a small 2–4° rotation, and preview overlaps before adding tape. Fix critical labels to level text layers and leave their whole read area exposed.
4. Render an individual page with `image_generate(action="render_html")` or composite prepared layers with `image_edit(action="composite")`. Inspect at thumbnail size for reading order and at full size for halos, clipped tape, and paper grain behind copy. Audit the photo source recorded for each visible crop.
