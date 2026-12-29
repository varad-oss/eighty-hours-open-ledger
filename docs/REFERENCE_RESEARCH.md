# Reference research

Pages were opened on 29 December 2026 unless noted. "Not inspected" means what it says.

| Reference | Category | Screen or flow studied | Observed pattern | Why it fits | How it is adapted | What is not copied |
|---|---|---|---|---|---|---|
| [my80hours](https://my80hours.com/) and [its app](https://my80hours.com/app/) | Direct competitor | Home page; first-run screen and tabs | Two setup questions, no sign-up. Tabs: Hours, Proof, Letters, Packet, More. A ring shows "62 of 80". Entries are typed by the member | Same person, same deadline. The tabs are separate jobs, which is right | Separate destinations; no sign-up; first question is the notice, because it holds the date | The ring, rounded display type, yellow buttons and emoji. Its proof is self-entered, so our statement view is built around who signed |
| [Golden](https://goldenvolunteer.com/) | Near competitor (organization side) | Home page. Product screens need an account: not inspected | Sold to organizations: scheduling, reporting, donor conversion | Shows that the coordinator is a separate customer with a separate job | A tool for one task: sign-in sheet to monthly hours | Suite positioning, awards wall |
| [Track It Forward](https://www.trackitforward.com/) | Near competitor (organization side) | Home page. App not inspected | Volunteers log time, the organization approves it | Confirms the log-then-approve pattern | The member's diary is compared with the signed total, so a difference is found before the deadline | Accounts and per-seat model |
| [CMS Emmy](https://github.com/CMSgov/emmy-app) | Near competitor (public) | Repository description; the CMS page refused automated access | Consent-based checks through payroll and education sources. Volunteering is described as planned ([CBPP](https://www.cbpp.org/research/health/assessing-the-medicaid-work-requirement-vendor-landscape)) | Marks the gap this project fills | Positioned as the missing volunteer source, not a replacement | |
| [GetCalFresh](https://www.getcalfresh.org/) | Adjacent, public benefit | Home page | Says early that you cannot apply here and where to go; offers a real person | Honest boundary, stated beside the action | "It cannot decide your coverage" sits by the first action | Illustrated groceries, cream and green palette |
| [Propel](https://www.propel.app/) | Adjacent, same users | Home page. App not inspected | Leads with the one number people open it for | Today must answer one question first | Today leads with the next step and the days left | Rating walls, offers |
| [Wise](https://wise.com/us/) | Adjacent, high-trust consumer | Home page | One strong colour and type voice; the product itself is the hero | Confidence without decoration | The signed statement is the hero | Lime palette, display face |
| [Apple Wallet guidelines](https://developer.apple.com/design/human-interface-guidelines/wallet) | Adjacent, object design | Passes guidance | A pass is an object with its own design, recognised at a glance, details on demand | A statement is the thing people hold | Each statement is a slip with a front and a checks page | Pass layouts |
| [GOV.UK task list](https://design-system.service.gov.uk/components/task-list/), [complete multiple tasks](https://design-system.service.gov.uk/patterns/complete-multiple-tasks/), [check answers](https://design-system.service.gov.uk/patterns/check-answers/) | Design system | Component and pattern guidance | Show status at the start and on every return; completed is quiet, incomplete stands out; check before sending | The task runs over several visits | Today is a task list; the report has a check step | Visual style |
| [U.S. Web Design System](https://designsystem.digital.gov/components/overview/) | Design system | Component list; summary box | Plain summary boxes for key facts | Familiar to benefits users | Fact lists for the notice | Component skin |
| [Sigstore search](https://search.sigstore.dev/?logIndex=100000000) | Technical | One log entry | Raw certificate fields, correct but unreadable to a non-engineer | The opposite of what a caseworker needs | Plain result first, named checks second, raw fields last | Raw dump as the main view |
| [Federal Register, 3 June 2026](https://www.govinfo.gov/content/pkg/FR-2026-06-03/html/2026-11094.htm) | Primary source | 42 CFR 435.551 to 435.558 | Exclusions are checked first; half-time school counts by itself; 30 days to answer a noncompliance notice; no denial only because a document that does not exist was not produced | Product rules must follow it | Exemption check, deadline plan, reply letter | |
| [Carbonless copy paper](https://en.wikipedia.org/wiki/Carbonless_copy_paper) | Visual source | Article | Multi-part forms in different colours, one per holder | One signed statement really is held by three parties | Tried as coloured slips and dropped: it read as an office form. The idea of one statement held by three parties stays | |

### Motion and depth

| Reference | What was looked at | Observed pattern | How it is adapted | What is not copied |
|---|---|---|---|---|
| [Aceternity UI](https://ui.aceternity.com/components), [3D card](https://ui.aceternity.com/components/3d-card-effect), [container scroll](https://ui.aceternity.com/components/container-scroll-animation) | Component list and two component pages | A card leans under the pointer with its parts at different heights; a screen stands up as it is scrolled in | The ribbon leans toward the pointer and can be held and turned; the caseworker's desk stands up | Beams, glows, moving gradients, React code |
| [Codrops: Clipo's homepage](https://tympanus.net/codrops/2026/12/23/clipo/) | The article | The page sends a small recipe and the browser builds the shape, not a heavy 3D model | The ribbon is 80 threads computed on the graphics chip from one formula, in about 10 KB of code | Its scenes and rollers |
| [Magic UI](https://magicui.design/docs/components) | Component list | Items arrive in order, as events do | Checks and results arrive in the order they matter | Confetti, shimmer, aurora |
| [Awwwards, 3D](https://www.awwwards.com/websites/3d/), [GSAP Showcase](https://gsap.com/showcase/), [Three.js examples](https://threejs.org/examples/) | Listing pages only | One object carries the page | One object carries ours. A 3D library was not needed | Smooth-scroll takeover, custom pointers |

Libraries named in the rules (Awwwards, Siteinspire, Mobbin, SaaSFrame, Refero, Page Flows) were opened. Their flow libraries sit behind accounts, so no private flow is claimed as inspected.

## What the research changed

1. Exemptions come before hours. In Nebraska more renewing members qualified for an exclusion (57%) than met the hours or income test (34%).
2. The deadline is the product. People lost coverage for not answering.
3. The ring goes. The closest competitor has the same one, and it hides whose hours they are.
4. The organization needs a tool. Every competitor's volunteer proof starts with someone typing.
5. The caseworker needs one page per report, not one scan per statement.
