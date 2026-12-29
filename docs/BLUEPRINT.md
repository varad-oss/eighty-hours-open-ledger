# Blueprint

See [PRODUCT_BRIEF.md](PRODUCT_BRIEF.md) for people and jobs, [REFERENCE_RESEARCH.md](REFERENCE_RESEARCH.md) for evidence and [product-design-audit.md](product-design-audit.md) for the starting point.

## Visual direction: Midnight

A dark, quiet page with one pale object on it: the signed statement. Nothing else is that bright, so the eye goes to the thing that matters. This direction was chosen from three rendered mockups; an earlier one, drawn as coloured office slips, was built and rejected.

- **Page** `#12141c`, surface `#1a1d28`, raised `#222637`, text `#f0f2f8` and `#a3aabd`. **Statement** `#e9edf8` with near-black text.
- **One accent for each site**, so a visitor can tell whose page it is: member `#c9d6ff`, state `#dfe5f2`, pantry `#ffcbbd`, clinic `#b9ecd6`, the labelled counterfeit `#f1dfb0`.
- **Status:** counted `#8fdcb4`, needs attention `#f1c886`, does not count `#ffa79d`; always with a word.
- **Type:** two self-hosted families (SIL Open Font License). Headings and large numbers: Bodoni Moda, whose thick and thin strokes come from engraving, as on a certificate. Everything a person has to read or press: Instrument Sans. No capital-letter labels above headings.
- **Shape:** controls 10px, panels 16px, the statement 18px. Icons are Phosphor's.
- **Signature:** the **seal**, a pattern drawn from the statement's own signature, the same for the member and the caseworker; and the **80-line sheet**, one line an hour, coloured by who signed.
- **The seal is not a check.** It decorates a statement; the eight checks decide.
- **Motion:** each movement shows something true about the product, and runs once or follows the hand. Only the ribbon drifts, and it can be paused. With reduced motion asked for, everything is in its final place at once.
  - The **ribbon** fills the first screen of the home page: 80 threads, one for each hour the rule asks for, in the colours of who signed. The graphics chip computes it from a few numbers (`sites/hours-wallet/ui/threads.js`; no library, no model file). It can be held and turned, it turns with the page, and it has a pause button. It is the one thing that moves by itself.
  - **Change the hours** and the browser checks the example's Ed25519 signature again. It fails, and the threads come apart.
  - **A hundred sheets** stand for the 92 percent: 92 fall.
  - The **phone** turns to the real screen of the step being read.
  - In the wallet and at the desk: a statement's seal stands off the paper (`packages/design/seal3d.js`), hours stand up one line at a time, a new signature is stamped on, results are dealt in order.
- **Not animated:** pages fading into each other. Chrome dropped the transition on this site's pages and raised a script error each time.
- **Imagery:** real screenshots of the running product.
- **Not used:** gradients, glass, glow, stock pictures, invented figures, emoji.

## Routes

**Hours Wallet, public:** `/` what it is; `rights.html` the rule and your rights, with sources; `proof.html` what this site sent, and drills.

**Hours Wallet, app** (`app.html#/…`)

| Route | Purpose | Main action |
|---|---|---|
| `today` | What to do next and how long is left | The next unfinished step |
| `statements`, `statements/get`, `statements/<id>` | What organizations have signed | Ask a place |
| `diary` | The member's own notes, compared with what was signed | Add a day |
| `exemptions` | Find out whether hours are needed at all | Answer the questions |
| `report` | Check, fill in, print, record that it was sent | Fill in the form |
| `letters` | Ask for a correction, answer the notice, ask for a hearing | Print a letter |
| `ask` | The optional assistant | |
| `data` | Language, backup, restore, history, delete | Save a backup |

**Juniper:** `/` office; `rules.html`; `organizations.html` who is recognized and how to join; `verify.html` one statement; `desk.html` a whole report; `stress.html`.
**Tri-River:** `/`, `northgate/`, `riverside/`, `coordinators.html` sign-in sheet to monthly hours.
**Riverbend:** `/`.

## Features

| Feature | Why (evidence) | Rule it must keep |
|---|---|---|
| **Essential** | | |
| Destinations and public page | Audit 1, 2 | Every existing behaviour still works |
| Deadline plan and calendar file | 92% of losses at renewal were procedural | Dates come from the notice; the file is made on the device |
| Exemption check | 57% of renewing members were excluded | Fixed questions, no AI, answers not kept unless the member says so; says "may", never "are" |
| Encrypted backup | Losing a phone loses the proof | Passphrase never stored; a wrong one changes nothing |
| **Differentiators** | | |
| Diary compared with signatures | Finds a missing shift while it can still be fixed | Diary hours never count as signed |
| Desk page for a whole report | Three scans per member do not scale | Same verifier, same eight checks, one result per statement and one total |
| Sign-in sheet to monthly hours | The federal rule asks for type, dates, hours and a contact | Runs in the coordinator's browser; refuses overlaps and missing sign-outs instead of guessing |
| Ask every place at once | The open agent web, used for a real errand | One consent card; each answer checked against that place's published record |
| Letters from checked facts | People did not know what to send | Text is fixed; only verified facts are filled in |
| **Later** | Offline install; helper view; work and school hours from signed sources; coordinator accounts | Not shown in the interface |

## Architecture

Static sites with small ES modules; the wallet's rules live in `wallet.js` and shared packages, never in a view. New logic goes into pure modules with their own tests (`diary.js`, `exemption-check.js`, `deadline.js`, `backup.js`, `letters.js`, `signin-sheet.js`), and views only draw. Shared look: `packages/design`, copied into each site by a script and checked for drift. See [ADR-0001](adr/0001-destinations-as-hash-routes.md).

**Stored on the device (new):** `diary` (day, place, start, end), `declaration` (one category, only if kept), `sent` (how and when the report was sent), `history` (what happened, without secrets). None is shown to a model.

## Done means

Every route works by keyboard, at 360 to 1600+ px, at 200% zoom, in both languages, with its empty, waiting, error and success states; tests, types and checks pass; the scored review in [QUALITY_REVIEW.md](QUALITY_REVIEW.md) reaches 90 with no hard-gate failure.
