# Editorial grid and crop proofs

1. Set a six-column grid inside the 8% safe area. On a 1200 px-wide page, 96 px margins and five 24 px gutters leave six 148 px columns. Align copy, hairlines, and image edges to that grid. Set body and caption spacing on an 8 px baseline increment at this size.
2. On three proof pages, place the approved subject as a two-column detail, a four-column mid crop, and a six-column hero. Mark identity-critical features before clipping each frame. Keep the paper color fixed across the proofs and use the accent on one editorial cue per page.
3. For the diagonal ribbon canary, reserve a continuous strip of open ground and keep the caption on a level baseline. For the stacked mini-frame canary, maintain a shared column edge and gutter while varying frame height and subject crop.
4. Typeset and capture with `image_generate(action="render_html")` or a matching template. Assemble a proof with `image_edit(action="contact_sheet")`. Read the exact copy on the full-size pages and check the proof for scale variation, continuous whites, and repeatable alignment.
