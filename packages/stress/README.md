# Stress lab

A seeded evolutionary search for ways to get false hours past the checks, run against the real code: the issuer handler
in `workers/issuer`, the published logs it serves, and `verifyBundle` in `packages/ledger`. Results:
[`report/stress-report.json`](report/stress-report.json), drawn as `sites/juniper-coverage/stress.html`.

```sh
node packages/stress/src/run.mjs            # 30 seeds, 3,000 runs each, about 20 minutes on ten cores with --workers 7
node packages/stress/src/run.mjs --only memory/volunteer --seeds 3 --runs 400 --out /tmp/try.json
node packages/stress/src/page.mjs           # draw the page again from the report
```

**An attack** is a script of up to 40 actions: ask an organization for a statement, show one to the state's desk, wait,
type wrong codes, edit a statement, and, for a corrupt organization with its own keys, sign false hours (logged,
under-logged, unlogged, left out of the total, or replacing an earlier entry), cut its log short, show two different
logs, or sign exemptions.

**Its score** is the hours credited, at most 80 for a case, minus the hours the people behind them worked, minus 0.2 for
each action and 5 for each corrupt organization. A second score counts harm to an honest volunteer.

**Compared with it**, on the same number of runs: random scripts, and [`known.js`](src/known.js), the attacks we already
knew, written by hand.

**Three desks** ([`systems.js`](src/systems.js)): the checks alone; a half repair that was never shipped; and the desk
memory in `packages/ledger/src/desk.js`, which the verify page uses.

## What to know before quoting it

- The reuse of replaced hours was found by a review, not by this lab. The hole in the half repair (shrinking a counted
  entry) was expected when the lab was written; the lab shows that a search reaches it from random scripts.
- "Nothing found" covers only what these actions can express.
- The search has blind spots. With `plausibility` off it never found the hole, and with `capacity_umbrella` off few seeds
  did; `test/lab.test.mjs` shows by hand that both holes are there. On the desk without a memory, the hand-written attacks
  win more than evolution does in 3,000 runs.
- When a check is switched off, the checks that need its result do not run either, so they are off too.
- The search's settings were chosen on seeds 1 to 3, which the report does not use.
- Ed25519 and SHA-256 come from Node's own library here, not the browser's interface, for speed. The algorithms are the same.
