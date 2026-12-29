# Quality review, 29 December 2026

Scored by the builder on the running product, on this computer and at the live addresses. It is not an independent score, and nobody outside the project has used the product yet.

## What was looked at

- 23 screens in Chromium at 390 and 1440 px, the phone in Spanish where a page has it: all pages, and the wallet and the desk with real statements in them. The axe rules for WCAG 2.2 A and AA found nothing. Automated rules find only part of what can be wrong.
- Every page at 360, 768, 1280 and 1920 px, in both languages (`e2e/tests/pages.spec.mjs`): no sideways scrolling, one main heading, no script error, every control named and at least 24 px.
- 1,289 unit tests on Node 22, 24 and 26; 158 browser tests pass and 4 are skipped, in Chromium, phone size, Firefox and WebKit.
- **Live:** the whole journey with buttons (notice, two statements, 84 of 80 hours, form, the caseworker's desk with one total), and a pantry's own assistant answering with the real model in 19 seconds. On a simulated slow phone (1.6 Mbit/s, 4 times slower processor), one load each: largest content after 1.1 s on the home page, 1.0 s in the wallet and on the desk; layout shift 0.04 or less.

- **After the home page was redrawn** (the ribbon, the new lettering), on this computer with the same simulated slow phone: largest content after 1.1 s, layout shift 0.01, longest single task 0.11 s, 277 KB before scrolling. The scores below were given before that change and have not been raised for it.

## Score, system design playbook

| Dimension | Weight | Score | Evidence | Biggest gap | Next action |
|---|---:|---:|---|---|---|
| Product understanding and scope | 10 | 9 | [Product brief](PRODUCT_BRIEF.md): four people, their jobs, what it is not | Success measures not tried with real people | Ask a navigator or a food bank |
| Research and reference quality | 8 | 7 | [Reference research](REFERENCE_RESEARCH.md); the federal rule and reporting on Nebraska, linked | Desk research only | The same conversation |
| Information architecture and UX | 12 | 11 | Eight destinations, each with its own job; "Today" names the next step | The full journey is about ten presses | Watch someone do it, then cut |
| Visual design and craft | 12 | 10.5 | One look on six sites; the statement and its seal; real screenshots | Office pages are plain; the assistant panel still shows its origins | Polish after the video |
| Feature and workflow completeness | 12 | 11.5 | Notice to receipt; diary, letters, exemption check, backup; desk; sign-in sheet | Paid work and school hours have no signed source yet | Later |
| Architecture and maintainability | 10 | 9 | Rules in pure modules; shared packages with drift tests; [decisions](decisions.md) | `ui/app.js` is 1,300 lines | Split it after the freeze |
| Data and API correctness | 10 | 9.5 | Append-only signed log, replacement rules, limits, replay tests | No outside witness of the logs | Stated on the page |
| Security, privacy and trust | 10 | 9 | Consent before each request, pinned trust list, hostile-partner tests, strict CSP | No outside security review | Ask for one before any real use |
| Accessibility, responsive and platform quality | 8 | 7.5 | The checks above; keyboard and focus tests; reduced motion | No screen reader user has tried it; Spanish not checked by a native speaker | Both |
| Testing, reliability and operations | 8 | 7.5 | The tests above; limits; [recovery](deploy.md) | The Cloudflare recovery steps have not been practised; no alerting | Practise once |
| **TOTAL** | **100** | **91.5** | | | |

## Score, web design rules

| Dimension | Weight | Rating | Points |
|---|---:|---:|---:|
| Product understanding and IA | 15 | 5 | 15 |
| End-to-end task completeness | 15 | 5 | 15 |
| Depth of each major module | 15 | 4 | 12 |
| Visual design quality | 15 | 4 | 12 |
| Responsive behavior | 10 | 5 | 10 |
| States and recovery | 10 | 5 | 10 |
| Accessibility | 10 | 4 | 8 |
| Technical correctness and trust | 10 | 5 | 10 |
| **Total** | **100** | | **92** |

## Top gaps

1. No member, caseworker or coordinator has tried it.
2. The Spanish needs a native speaker.
3. The real model has been tried a handful of times, not measured.
4. The first reply of the model can take about 15 seconds.
5. A few of the assistant's own controls and messages stay in English on the Spanish page.

## Changes made in this iteration

- The caseworker's desk was a dead end without a report. It now says where to make one.
- The pantry menu took three lines on a phone. It takes one.
- Dates on the rules page are written in words; one Spanish term for "caseworker" everywhere.
- "Today" no longer sends a member who has enough hours to steps that are not needed.
- A recovery plan was missing. It is in the hosting guide.
- The home page opens on a ribbon of 80 threads that can be turned, and comes apart when a signed number is changed. Paused, it draws nothing. Headings are set in Bodoni Moda.
- The page checks run with the browser tests from now on.

## Remaining limitations

It is a demonstration with a fictional state and fictional people. Real use would need the state's agreement, legal and privacy review, real identity checks at the organizations, and a shared record of counted statements between offices. What a passed check does not show is listed in the [README](../README.md).

## Hard-gate status

- [x] No known hard-gate failure for a demonstration
- [ ] Ready for real members: **no**. The legal, privacy and domain review that real use requires has not been done.

## Final decision

- [x] Meets target (90) for its scope
- [ ] Iterate again
