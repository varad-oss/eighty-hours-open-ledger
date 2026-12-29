# Product and design audit, 29 December 2026

Inspected: the live sites on desktop and phone, all HTML and page scripts, and the browser tests.

## What works and must survive

The whole flow works with buttons only. Consent cards list what is sent before anything leaves. Statements are checked on the device by code. Eight named checks. English and Spanish. No third-party requests. 1,263 unit and 135 browser tests.

## What is weak

| # | Finding | Severity |
|---|---|---|
| 1 | The wallet is one page: notice, state, exemptions, places, statements, paste, form, chat, data and deletion are stacked. No destination has its own address | P0 |
| 2 | There is no public page. A first-time visitor lands inside the tool | P0 |
| 3 | An empty ring takes half the first phone screen and tells the member nothing | P1 |
| 4 | A statement, the most important object, looks like every other box | P1 |
| 5 | The deadline is a line in a list, though missing it is how people lose coverage | P1 |
| 6 | Exemptions can only be confirmed by a clinic; nobody helps the member find out whether one applies | P1 |
| 7 | The same template (banner, small label, big heading, boxes) is used for a state office, a food bank and a clinic | P1 |
| 8 | Every box has the same border, radius and weight, so nothing leads | P1 |
| 9 | The verify page explains itself in developer terms | P1 |
| 10 | Losing the phone loses everything; there is no backup | P1 |
| 11 | The signed hours depend on a roster, but nothing shows how a pantry makes one | P1 |
| 12 | A caseworker with three statements has to scan three times | P2 |

## Constraints

Static files, no framework, strict content security policy, no third-party code or fonts, both languages, WCAG 2.2 AA. The open-agent files at each site's root must stay where they are. No server copy of member data.
