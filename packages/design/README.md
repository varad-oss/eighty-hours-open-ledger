# The shared look

Everything here except this file is copied into every site as `design/` by `node scripts/sync-design.mjs`. A test fails when a copy differs. `assistant.css` restyles the assistant runtime, and `office.css` shapes the state, pantry and clinic pages.

Font: Instrument Sans, SIL Open Font License 1.1 (`fonts/OFL.txt`). Icons: Phosphor Icons 2.1.1, MIT (`icons.svg`). `seal.js` draws the pattern on a statement from its own signature, so the member and the caseworker see the same one. `seal3d.js` draws the same pattern in depth with WebGL; it does nothing while nothing changes, and it respects reduced motion. `fonts/display.woff2` is Bodoni Moda, for headings and large numbers only; the rest is Instrument Sans.
