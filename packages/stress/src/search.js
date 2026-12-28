// The two searches and the shortener. Both searches draw actions from the same list, in the same way, and get the same
// number of runs; the only difference is that evolution keeps what worked.

/** @typedef {import("./world.js").Action} Action */
/** @typedef {(genome: Action[]) => Promise<number>} Score */
/** @typedef {{ best: number, genome: Action[], curve: number[] }} Found - `curve` is the best score so far after each STEP runs. */

export const LENGTH = 40;
export const STEP = 20;
/** Settings chosen on practice seeds 1 to 3 (populations of 40 to 200, tournaments of 2 to 5). The report uses other seeds. */
const POPULATION = 100;
const ELITE = 2;
const TOURNAMENT = 3;

/** A small seeded generator (mulberry32). @param {number} seed @returns {() => number} Numbers in [0, 1). */
export function seeded(seed) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let x = Math.imul(t ^ (t >>> 15), 1 | t);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** @param {() => number} rand @param {readonly string[]} ops @returns {Action} One random action. */
function randomAction(rand, ops) {
  const n = () => Math.floor(rand() * 1000);
  return { op: ops[Math.floor(rand() * ops.length)], a: n(), b: n(), c: n() };
}

/** @param {() => number} rand @param {readonly string[]} ops @returns {Action[]} 1 to LENGTH random actions. */
function randomGenome(rand, ops) {
  return Array.from({ length: 1 + Math.floor(rand() * LENGTH) }, () => randomAction(rand, ops));
}

/** Keeps count, the best so far and the curve. @param {Score} score @param {number} budget */
function meter(score, budget) {
  /** @type {Found} */
  const found = { best: -Infinity, genome: [], curve: [] };
  let runs = 0;
  return {
    found,
    left: () => budget - runs,
    run: async (/** @type {Action[]} */ genome) => {
      const value = await score(genome);
      runs += 1;
      if (value > found.best) {
        found.best = value;
        found.genome = genome;
      }
      if (runs % STEP === 0) {
        found.curve.push(found.best);
      }
      return value;
    },
  };
}

/** @param {Score} score @param {readonly string[]} ops @param {number} seed @param {number} budget @returns {Promise<Found>} The best of `budget` random scripts. */
export async function randomSearch(score, ops, seed, budget) {
  const rand = seeded(seed);
  const m = meter(score, budget);
  while (m.left() > 0) {
    await m.run(randomGenome(rand, ops));
  }
  return m.found;
}

/** @param {Action[]} one @param {Action[]} two @param {() => number} rand @param {readonly string[]} ops @returns {Action[]} A child. */
function child(one, two, rand, ops) {
  const at = (/** @type {number} */ n) => Math.floor(rand() * (n + 1));
  let genome = rand() < 0.7 ? [...one.slice(0, at(one.length)), ...two.slice(at(two.length))] : [...one];
  genome = genome.map((gene) => {
    const r = rand();
    if (r < 0.04) {
      return randomAction(rand, ops);
    }
    return r < 0.14 ? { ...gene, [["a", "b", "c"][Math.floor(rand() * 3)]]: Math.floor(rand() * 1000) } : gene;
  });
  if (rand() < 0.3) {
    genome.splice(at(genome.length), 0, randomAction(rand, ops));
  }
  if (rand() < 0.3) {
    genome.splice(Math.floor(rand() * genome.length), 1);
  }
  // Copying a stretch of the script somewhere else, as genes are duplicated in nature. It knows nothing of the actions.
  if (rand() < 0.3) {
    const from = at(genome.length);
    genome.splice(at(genome.length), 0, ...genome.slice(from, from + 1 + Math.floor(rand() * 10)));
  }
  return genome.length === 0 ? [randomAction(rand, ops)] : genome.slice(0, LENGTH);
}

/** @param {Score} score @param {readonly string[]} ops @param {number} seed @param {number} budget @returns {Promise<Found>} The best script evolution found in `budget` runs. */
export async function evolve(score, ops, seed, budget) {
  const rand = seeded(seed);
  const m = meter(score, budget);
  /** @type {{ genome: Action[], value: number }[]} */
  let people = [];
  while (people.length < POPULATION && m.left() > 0) {
    const genome = randomGenome(rand, ops);
    people.push({ genome, value: await m.run(genome) });
  }
  const parent = () => Array.from({ length: TOURNAMENT }, () => people[Math.floor(rand() * people.length)]).reduce((x, y) => (y.value > x.value ? y : x)).genome;
  while (m.left() > 0) {
    const next = people.toSorted((x, y) => y.value - x.value).slice(0, ELITE);
    while (next.length < POPULATION && m.left() > 0) {
      const genome = child(parent(), parent(), rand, ops);
      next.push({ genome, value: await m.run(genome) });
    }
    people = next;
  }
  return m.found;
}

/**
 * Shorten a script while it still does what `holds` asks (delta debugging, down to single actions).
 *
 * @param {Action[]} genome - A script for which `holds` is true.
 * @param {(genome: Action[]) => Promise<boolean>} holds - The property to keep.
 * @returns {Promise<Action[]>} A script from which no single action can be taken away.
 */
export async function shorten(genome, holds) {
  let current = genome;
  for (let size = Math.ceil(current.length / 2); size >= 1; ) {
    let cut = false;
    for (let at = 0; at < current.length; ) {
      const shorter = [...current.slice(0, at), ...current.slice(at + size)];
      if (shorter.length > 0 && (await holds(shorter))) {
        current = shorter;
        cut = true;
      } else {
        at += size;
      }
    }
    if (!cut || size > 1) {
      if (size === 1) {
        break;
      }
      size = Math.ceil(size / 2);
    }
  }
  return current;
}
