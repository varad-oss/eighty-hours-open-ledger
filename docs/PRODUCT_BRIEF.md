# Product brief: Hours Wallet and the Open Ledger

**One sentence.** Hours Wallet helps a Medicaid member who volunteers show the state 80 hours that the organizations themselves have signed, before the reply deadline.

**The problem, with evidence.** Nebraska enforced the rule first (1 May 2026). Of the people who lost coverage at renewal, 92% lost it for procedural or paperwork reasons, not because the state found they had not met the rule. Denied applicants show the same pattern: most did not answer a request for more information ([KFF](https://www.kff.org/medicaid/early-medicaid-work-requirement-insights-from-nebraska/), [KFF Health News](https://kffhealthnews.org/health-care-costs/medicaid-work-requirements-new-rules-coverage-dropped-nebraska-rollout/)). People told reporters they did not know which documents to send, or could not reach the state by phone.

**The part nobody has solved.** Payroll data can prove a job. Nothing comparable exists for volunteering. The federal rule says the organization must oversee the work, keep the type, dates and hours, and name a contact who can confirm them ([42 CFR 435.552(b)](https://www.govinfo.gov/content/pkg/FR-2026-06-03/html/2026-11094.htm)). From 2028, states must ask for documents when they are reasonably available. A small pantry has a paper sign-in sheet and one coordinator.

## People

| Who | Job | Where |
|---|---|---|
| Member (Maria, fictional) | Know whether the rule applies, what is missing and by when; send proof that will be accepted | `sites/hours-wallet` |
| Coordinator (Dana, fictional) | Turn sign-in sheets into a month's hours once, without phone calls | `sites/tri-river-food` |
| Clinic front desk | Confirm an exemption category without the diagnosis | `sites/riverbend-health` |
| Caseworker | Decide whether a page of claims can be relied on, quickly | `sites/juniper-coverage` |

## What it is not

It does not decide eligibility, file anything with a real state, or give legal advice. There is no account: records stay in the member's browser. (Sign-in is therefore *not applicable*; the protection is that there is no server copy to break into, plus an encrypted backup the member keeps.) Every state, organization and person in the demo is fictional.

## Success measures

A first-time visitor can say what it does after one screen. A member can go from notice to filled report with buttons only. A caseworker can check a whole report on one page. No number the member sees comes from a model.
