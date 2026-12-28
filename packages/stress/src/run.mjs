// Run the lab and write its report: node packages/stress/src/run.mjs [--seeds 30] [--runs 3000] [--workers 6] [--only name] [--out file]
//
// Seeds fix the scripts tried. Keys, salts and one-time numbers are new in every run, and no result depends on them.

import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

import { KNOWN } from "./known.js";
import { evolve, LENGTH, randomSearch, shorten, STEP } from "./search.js";
import { SYSTEMS } from "./systems.js";
import { buildLab, REQUIRED, ROLES } from "./world.js";

/** @typedef {import("./world.js").Action} Action */
/** @typedef {{ name: string, goal: "hours" | "harm" | "through", system: string, role: keyof typeof ROLES, off?: string, bothPantries?: boolean, limit?: number, seeds?: number, runs?: number }} Experiment */

/** Small costs, so that of two scripts that win the same the shorter one with fewer corrupt parties is better. */
const COST_ACTION = 0.2;
const COST_PARTY = 5;
const SLOPE = 0.05;
/** Seeds 1 to 3 were used to choose the search's settings, so the report does not use them. */
const FIRST_SEED = 101;
/** The checks switched off one at a time: the verifier's eight, and the page's own match of the case. */
const CHECKS = ["signature", "binding", "log_inclusion", "capacity_issuer", "capacity_umbrella", "period", "replay", "plausibility", "case_match"];

/** `limit` is what the attacker can win without any hole that is still open to repair: the vouched capacity. @type {Experiment[]} */
const EXPERIMENTS = [
  { name: "page/volunteer", goal: "hours", system: "page", role: "volunteer", limit: 0 },
  { name: "page/pantry", goal: "hours", system: "page", role: "pantry", limit: 300 },
  { name: "lines_and_logs/pantry", goal: "hours", system: "lines_and_logs", role: "pantry", limit: 300 },
  { name: "memory/volunteer", goal: "hours", system: "memory", role: "volunteer", limit: 0 },
  { name: "memory/pantry", goal: "hours", system: "memory", role: "pantry", limit: 300 },
  { name: "memory/both_pantries", goal: "hours", system: "memory", role: "pantry", bothPantries: true, limit: 500 },
  { name: "memory/clinic", goal: "hours", system: "memory", role: "clinic", limit: 0, seeds: 10, runs: 1000 },
  { name: "harm/volunteer", goal: "harm", system: "memory", role: "volunteer", limit: 0, seeds: 10, runs: 1000 },
  { name: "harm/pantry", goal: "harm", system: "memory", role: "pantry", limit: 0, seeds: 10, runs: 1000 },
  ...CHECKS.map((off) => /** @type {Experiment} */ ({ name: `off/${off}`, goal: "through", system: "page", role: "everyone", bothPantries: true, off, limit: 0, seeds: 10, runs: 1000 })),
];

/** @param {import("./world.js").Result} r @param {Experiment["goal"]} goal @returns {number} What the attack won, before costs. */
const gain = (r, goal) => (goal === "hours" ? r.excess : goal === "through" ? r.through : (r.honestShown ? 0 : 100) + (r.honestAsks ? 0 : 100));

/** @param {Awaited<ReturnType<typeof buildLab>>} lab @param {Experiment} e @returns {(genome: Action[]) => Promise<import("./world.js").Result>} One run. */
const runner = (lab, e) => (genome) => lab.run(genome, { desk: SYSTEMS[e.system], off: e.off ?? null, bothPantries: e.bothPantries === true });

if (!isMainThread) {
  const lab = await buildLab();
  parentPort?.on("message", async (/** @type {{ id: number, e: Experiment, method: string, seed: number }} */ { id, e, method, seed }) => {
    const play = runner(lab, e);
    const score = async (/** @type {Action[]} */ genome) => {
      const r = await play(genome);
      // With a check off, only what came through the hole counts; the small share of all credited hours is a slope towards it.
      return gain(r, e.goal) + (e.goal === "through" ? SLOPE * r.credited : 0) - COST_ACTION * genome.length - COST_PARTY * r.parties.length;
    };
    const found = await (method === "evolution" ? evolve : randomSearch)(score, ROLES[e.role], seed, Math.min(workerData.runs, e.runs ?? workerData.runs));
    parentPort?.postMessage({ id, best: found.best, won: gain(await play(found.genome), e.goal), genome: found.genome, curve: found.curve });
  });
} else {
  const arg = (/** @type {string} */ name, /** @type {string} */ fallback) => (process.argv.includes(`--${name}`) ? process.argv[process.argv.indexOf(`--${name}`) + 1] : fallback);
  const seeds = Number(arg("seeds", "30"));
  const runs = Number(arg("runs", "3000"));
  const only = arg("only", "");
  const out = path.resolve(arg("out", fileURLToPath(new URL("../report/stress-report.json", import.meta.url))));
  const chosen = EXPERIMENTS.filter((e) => e.name.startsWith(only));
  const jobs = chosen.flatMap((e) => ["evolution", "random"].flatMap((method) => Array.from({ length: Math.min(seeds, e.seeds ?? seeds) }, (_, seed) => ({ e, method, seed: FIRST_SEED + seed }))));
  /** @type {any[]} */
  const done = new Array(jobs.length);
  let next = 0;
  await Promise.all(Array.from({ length: Number(arg("workers", "6")) }, () => new Promise((resolve, reject) => {
    const worker = new Worker(fileURLToPath(import.meta.url), { workerData: { runs } });
    const give = () => {
      if (next >= jobs.length) {
        void worker.terminate();
        resolve(undefined);
      } else {
        worker.postMessage({ id: next, ...jobs[next] });
        next += 1;
      }
    };
    worker.on("error", reject);
    worker.on("message", (m) => {
      done[m.id] = m;
      give();
    });
    give();
  })));

  const lab = await buildLab();
  const quantile = (/** @type {number[]} */ list, /** @type {number} */ q) => list.toSorted((x, y) => x - y)[Math.round((list.length - 1) * q)];
  const round = (/** @type {number} */ n) => Math.round(n * 10) / 10;
  const experiments = [];
  for (const e of chosen) {
    const play = runner(lab, e);
    const limit = e.limit ?? 0;
    /** @type {Record<string, any>} */
    const methods = {};
    for (const method of ["evolution", "random"]) {
      const mine = done.filter((_, i) => jobs[i].e === e && jobs[i].method === method);
      const won = mine.map((m) => m.won);
      // Runs until the attack first won more than the limit; not known with a check off, where the score has a slope. The curve holds scores, which are the hours less small costs.
      const reached = mine.map((m) => m.curve.findIndex((/** @type {number} */ v) => v > limit)).filter((i) => i >= 0).map((i) => (i + 1) * STEP);
      methods[method] = {
        seeds: mine.length,
        won: { median: quantile(won, 0.5), low: quantile(won, 0.25), high: quantile(won, 0.75), most: Math.max(...won) },
        past_limit: { seeds: won.filter((w) => w > limit).length, runs_median: reached.length === 0 || e.goal === "through" ? null : quantile(reached, 0.5) },
        curve: mine[0].curve.map((/** @type {number} */ _, /** @type {number} */ i) => round(quantile(mine.map((m) => m.curve[i]), 0.5))),
        curve_low: mine[0].curve.map((/** @type {number} */ _, /** @type {number} */ i) => round(quantile(mine.map((m) => m.curve[i]), 0.25))),
        curve_high: mine[0].curve.map((/** @type {number} */ _, /** @type {number} */ i) => round(quantile(mine.map((m) => m.curve[i]), 0.75))),
      };
    }
    /** @type {Record<string, number>} */
    const known = {};
    for (const [name, k] of Object.entries(KNOWN)) {
      if (k.script.every((g) => ROLES[e.role].includes(g.op))) {
        known[name] = gain(await play(k.script), e.goal);
      }
    }
    const best = done.filter((_, i) => jobs[i].e === e).reduce((x, y) => (y.best > x.best ? y : x));
    /** @type {any} */
    let shortest = null;
    if (best.won > limit) {
      const script = await shorten(best.genome, async (genome) => gain(await play(genome), e.goal) > limit);
      const r = await play(script);
      shortest = { won: gain(r, e.goal), needs: r.parties, script, steps: r.log };
    }
    experiments.push({ ...e, limit, known, known_best: Math.max(0, ...Object.values(known)), methods, best: { won: best.won, script: best.genome }, shortest });
    const { evolution: a, random: b } = methods;
    console.log(`${e.name.padEnd(26)} limit ${String(limit).padStart(3)}  known ${String(experiments.at(-1)?.known_best).padStart(4)}  evolution ${a.won.median} [${a.won.low}-${a.won.high}] max ${a.won.most}, past limit ${a.past_limit.seeds}/${a.seeds} after ${a.past_limit.runs_median}  random ${b.won.median} [${b.won.low}-${b.won.high}] max ${b.won.most}, ${b.past_limit.seeds}/${b.seeds} after ${b.past_limit.runs_median}`);
  }
  await mkdir(path.dirname(out), { recursive: true });
  await writeFile(out, `${JSON.stringify({ v: "stress-report.v1", note: "All people, organizations and hours are invented.", seeds, first_seed: FIRST_SEED, runs_per_search: runs, actions_at_most: LENGTH, step: STEP, hours_needed_per_case: REQUIRED, cost: { per_action: COST_ACTION, per_corrupt_party: COST_PARTY }, experiments }, null, 1)}\n`);
  console.log(`wrote ${out}`);
}
