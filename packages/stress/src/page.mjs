// Write the results page from the report: node packages/stress/src/page.mjs
// The page is static: no script, no request, and every number on it comes from report/stress-report.json.

import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

/** @typedef {any} Report */

const REPORT = new URL("../report/stress-report.json", import.meta.url);
export const PAGE = new URL("../../../sites/juniper-coverage/stress.html", import.meta.url);

const esc = (/** @type {unknown} */ v) => String(v).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const num = (/** @type {number} */ n) => Math.round(n).toLocaleString("en-US");

const PLOTS = [
  ["page/pantry", "A corrupt pantry, no memory at the desk"],
  ["lines_and_logs/pantry", "A corrupt pantry, desk half repaired"],
  ["memory/pantry", "A corrupt pantry, desk with its full memory"],
];

/** @param {Report} report @param {any} e @param {string} title @param {number} top @returns {string} One small chart: median score so far, with the middle half of the seeds. */
function plot(report, e, title, top) {
  const [w, h, left, right, up, down] = [340, 230, 44, 10, 12, 34];
  const n = e.methods.evolution.curve.length;
  const x = (/** @type {number} */ i) => left + ((w - left - right) * (i + 1)) / n;
  const y = (/** @type {number} */ v) => up + (h - up - down) * (1 - Math.max(0, v) / top);
  const line = (/** @type {number[]} */ c) => c.map((v, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)} ${y(v).toFixed(1)}`).join("");
  const band = (/** @type {any} */ m) => `${line(m.curve_high)}${m.curve_low.map((/** @type {number} */ v, /** @type {number} */ i) => `L${x(i).toFixed(1)} ${y(v).toFixed(1)}`).reverse().join("")}Z`;
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * top);
  const total = n * report.step;
  const { evolution, random } = e.methods;
  return `<figure class="plot">
    <figcaption>${esc(title)}</figcaption>
    <svg viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(`${title}. After ${num(total)} runs the middle seed of evolution won ${num(evolution.won.median)} false hours, and of random search ${num(random.won.median)}.`)}">
      ${ticks.map((t) => `<line class="grid" x1="${left}" x2="${w - right}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}"/><text class="tick" x="${left - 6}" y="${(y(t) + 4).toFixed(1)}" text-anchor="end">${num(t)}</text>`).join("")}
      ${[0, total / 2, total].map((t, i) => `<text class="tick" x="${(left + ((w - left - right) * t) / total).toFixed(1)}" y="${h - 14}" text-anchor="${["start", "middle", "end"][i]}">${num(t)}${i === 2 ? " runs" : ""}</text>`).join("")}
      ${e.limit > 0 ? `<line class="limit" x1="${left}" x2="${w - right}" y1="${y(e.limit).toFixed(1)}" y2="${y(e.limit).toFixed(1)}"/><text class="tick" x="${left + 4}" y="${(y(e.limit) - 5).toFixed(1)}">vouched capacity, ${num(e.limit)}</text>` : ""}
      <path class="band random" d="${band(random)}"/><path class="band evolution" d="${band(evolution)}"/>
      <path class="line random" d="${line(random.curve)}"/><path class="line evolution" d="${line(evolution.curve)}"/>
    </svg>
  </figure>`;
}

const NAMES = /** @type {Record<string, string>} */ ({
  "page/volunteer": "Volunteers who lend their codes; the checks alone",
  "page/pantry": "A corrupt pantry; the checks alone",
  "lines_and_logs/pantry": "A corrupt pantry; desk half repaired",
  "memory/volunteer": "Volunteers who lend their codes; desk with its memory",
  "memory/pantry": "A corrupt pantry; desk with its memory",
  "memory/both_pantries": "Both pantries corrupt; desk with its memory",
  "memory/clinic": "A corrupt clinic; desk with its memory",
});
const OFF = /** @type {Record<string, string>} */ ({ case_match: "the match of the case reference" });

/** @param {Report} report @returns {string} The whole page. */
export function render(report) {
  const by = Object.fromEntries(report.experiments.map((/** @type {any} */ e) => [e.name, e]));
  const top = Math.ceil(Math.max(...PLOTS.flatMap(([name]) => [...by[name].methods.evolution.curve_high, by[name].limit])) / 200) * 200;
  const cell = (/** @type {any} */ m) => `${num(m.won.median)} <span class="spread">(${num(m.won.low)} to ${num(m.won.high)}; most ${num(m.won.most)})</span>`;
  const main = Object.keys(NAMES).map((name) => {
    const e = by[name];
    return `<tr><th scope="row">${esc(NAMES[name])}</th><td>${num(e.limit)}</td><td>${num(e.known_best)}</td><td>${cell(e.methods.evolution)}</td><td>${cell(e.methods.random)}</td><td>${e.methods.evolution.past_limit.seeds} of ${e.methods.evolution.seeds}</td><td>${e.methods.random.past_limit.seeds} of ${e.methods.random.seeds}</td></tr>`;
  });
  const off = report.experiments.filter((/** @type {any} */ e) => e.off).map((/** @type {any} */ e) => {
    const m = e.methods;
    return `<tr><th scope="row">${e.off in OFF ? esc(OFF[e.off]) : `<code>${esc(e.off)}</code>`}</th><td>${m.evolution.past_limit.seeds} of ${m.evolution.seeds}</td><td>${m.random.past_limit.seeds} of ${m.random.seeds}</td><td>${e.shortest === null ? "none found" : `${e.shortest.script.length} actions`}</td></tr>`;
  });
  const steps = (/** @type {string} */ name) => (by[name].shortest === null ? "<p>None was found.</p>" : `<ol class="steps">${by[name].shortest.steps.map((/** @type {string} */ s) => `<li>${esc(s)}</li>`).join("")}</ol>`);
  const missed = report.experiments.filter((/** @type {any} */ e) => e.off && e.shortest === null).map((/** @type {any} */ e) => e.off);
  const half = by["lines_and_logs/pantry"].methods;
  const full = by["memory/pantry"].methods;
  const people = by["memory/volunteer"].methods;
  return `<!doctype html>
<html lang="en" data-copy="state">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'self'; font-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'">
  <title>Stress lab: attacking our own checks (fictional)</title>
  <meta name="description" content="A seeded search for ways to get false hours past the checks, what it found, and what stays open. Fictional State of Juniper, demo data.">
  <meta name="color-scheme" content="dark">
  <meta name="theme-color" content="#12141c">
  <link rel="stylesheet" href="design/open-ledger.css">
  <link rel="stylesheet" href="design/office.css">
  <link rel="stylesheet" href="styles.css">
</head>
<body class="stress">
<a class="skip" href="#main">Skip to the content</a>
<div class="made-up" role="note"><p><strong>Fictional state, demo data.</strong></p></div>
<header class="bar">
  <div class="bar-in">
    <a class="brand" href="./"><svg class="ico" aria-hidden="true"><use href="design/icons.svg#bank"/></svg>Juniper Coverage Office</a>
    <nav aria-label="Main">
      <a href="rules.html">Rules and form</a>
      <a href="organizations.html">Organizations</a>
      <a href="desk.html">Caseworker desk</a>
      <a href="stress.html" aria-current="page">Tests we failed</a>
    </nav>
  </div>
</header>
<main id="main" tabindex="-1">
  <div class="page-head">
    <h1>We attacked our own checks</h1>
    <p class="lead">A search program wrote attack scripts of up to ${num(report.actions_at_most)} actions and ran them against the same issuer and verifier code this site uses. It was scored on one thing: hours a caseworker credited that nobody worked.</p>
  </div>

  <section>
    <h2>What happened</h2>
    <div class="body">
  <ul class="limits">
    <li><strong>Checks alone are not enough.</strong> A volunteer who lends a code can have the same hours credited for several cases, one after another, because each check sees one statement. We knew this from a review before the lab existed.</li>
    <li><strong>A half repair was beaten.</strong> Remembering which hours were used, and that a log may only grow, still let a pantry replace a counted entry with a smaller one and use the freed capacity again. We expected this one when we wrote the lab. Evolution reached it from random scripts with ${half.evolution.past_limit.seeds} of ${half.evolution.seeds} seeds, random search with ${half.random.past_limit.seeds} of ${half.random.seeds}.</li>
    <li><strong>With the full memory</strong>, where the desk also adds up what it has accepted itself, ${full.evolution.past_limit.seeds + full.random.past_limit.seeds === 0 ? "neither search got a pantry past its vouched capacity" : `${full.evolution.past_limit.seeds + full.random.past_limit.seeds} searches got a pantry past its vouched capacity`}, and ${people.evolution.past_limit.seeds + people.random.past_limit.seeds === 0 ? "volunteers alone won nothing" : "volunteers alone still won something"}. The <a href="desk.html">caseworker desk</a> now has this memory, for one browser.</li>
  </ul>
  <p>Finding nothing is not proof that nothing is there. It covers only the actions this lab can write, and the search has blind spots: ${missed.length === 0 ? "" : `with ${missed.map((/** @type {string} */ m) => `<code>${m}</code>`).join(" and ")} switched off, no seed found the hole, though a script written by hand does. `}Few seeds found the one behind <code>capacity_umbrella</code>. Where the desk has no memory, attacks we wrote by hand still win more than evolution did.</p>
    </div>
  </section>

  <section>
    <h2>False hours won, as the search goes on</h2>
    <div class="body">
  <p class="key"><span class="swatch evolution"></span>Evolution <span class="swatch random"></span>Random scripts <span class="quiet">Line: the middle of ${num(report.seeds)} seeds. Shade: the middle half.</span></p>
  <div class="plots">${PLOTS.map(([name, title]) => plot(report, by[name], title, top)).join("\n")}</div>
  <p class="quiet">The lines show each search's own score: false hours, less ${report.cost.per_action} for each action and ${report.cost.per_corrupt_party} for each corrupt party. The table shows hours.</p>

  <div class="table-wrap"><table class="stacks">
    <caption>False hours won in ${num(report.runs_per_search)} runs for each seed (clinic: ${num(by["memory/clinic"].runs)}): the middle seed, then the middle half of the seeds and the most. "Cannot be helped" is the capacity others vouched for.</caption>
    <thead><tr><th scope="col">Attacker and desk</th><th scope="col">Cannot be helped</th><th scope="col">Best attack written by hand</th><th scope="col">Evolution</th><th scope="col">Random scripts</th><th scope="col">Evolution past the limit</th><th scope="col">Random past the limit</th></tr></thead>
    <tbody>${main.join("\n")}</tbody>
  </table></div>
    </div>
  </section>

  <section>
    <h2>Would the search notice a missing check?</h2>
    <div class="body">
  <p>We switched off one check at a time, together with those that cannot run without it, and let both searches look for the hole.</p>
  <div class="table-wrap"><table class="stacks">
    <caption>Seeds that found the hole in ${num(report.experiments.find((/** @type {any} */ e) => e.off).runs)} runs, and the shortest script for it.</caption>
    <thead><tr><th scope="col">Check switched off</th><th scope="col">Evolution</th><th scope="col">Random scripts</th><th scope="col">Shortest script</th></tr></thead>
    <tbody>${off.join("\n")}</tbody>
  </table></div>
    </div>
  </section>

  <section>
    <h2>The attacks, made as short as they go</h2>
    <div class="body">
  <h3>Volunteers, checks alone</h3>
  ${steps("page/volunteer")}
  <h3>A corrupt pantry, desk half repaired: past its capacity</h3>
  ${steps("lines_and_logs/pantry")}
    </div>
  </section>

  <section>
    <h2>What stays open</h2>
    <div class="body">
  <ul class="limits">
    <li><strong>False hours inside the vouched capacity.</strong> A corrupt pantry can still sign up to its limit, ${num(by["memory/pantry"].limit)} hours a month in this demo, and both pantries together ${num(by["memory/both_pantries"].limit)}.</li>
    <li><strong>Exemptions have no limit.</strong> A corrupt clinic had ${num(by["memory/clinic"].known_best)} hours' worth credited with twenty signatures. Nothing here bounds that but trust in the clinic.</li>
    <li><strong>Offices that do not share a memory.</strong> The page's memory is one browser. A real state would need one shared record.</li>
    <li><strong>An honest volunteer can be made to wait.</strong> Wrong codes typed for them lock their record for ten minutes, and a corrupt pantry that signs too much puts its sister pantry's statements on hold until the network sorts it out.</li>
  </ul>
  <p class="quiet">Settings were chosen on seeds 1 to 3; this report uses seeds ${report.first_seed} to ${report.first_seed + report.seeds - 1}. The scripts are fixed by the seed; the keys are new each time.</p>
    </div>
  </section>

</main>
<footer class="foot"><div class="wrap"><p>The State of Juniper is invented for a demonstration. Every person, organization and hour in these tests is invented too.</p><p>Juniper Coverage Office (fictional). Demo data: not a real agency.</p></div></footer>
</body>
</html>
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await writeFile(PAGE, render(JSON.parse(await readFile(REPORT, "utf8"))));
  console.log(`wrote ${fileURLToPath(PAGE)}`);
}
