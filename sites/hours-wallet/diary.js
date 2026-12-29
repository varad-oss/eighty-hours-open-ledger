// The member's own notes of when they volunteered, and how they compare with what organizations signed.
// Notes are the member's word. They never count toward the total: only signed statements do.

/** The most notes the diary keeps. */
export const MAX_NOTES = 400;

/** How far apart notes and a statement may be and still agree: organizations sign whole hours. */
const CLOSE_MINUTES = 60;

/**
 * @typedef {object} Note
 * @property {string} id - A random id.
 * @property {string} day - YYYY-MM-DD.
 * @property {string} network - The organization from the state's list.
 * @property {number} start - Minutes after midnight.
 * @property {number} end - Minutes after midnight.
 */

/** @param {unknown} text - "HH:MM". @returns {number} Minutes after midnight, NaN when it is not a time. */
export function minutesOf(text) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(text));
  return m === null ? NaN : Number(m[1]) * 60 + Number(m[2]);
}

/** @param {number} minutes @returns {string} "HH:MM". */
export const clockOf = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;

/**
 * @param {{ day: string, network: string, start: string, end: string }} input - What the member typed.
 * @param {{ notes: Note[], networks: string[], today: string, id: string }} context - The notes so far, the known organizations, today and the new note's id.
 * @returns {{ ok: true, note: Note } | { ok: false, reason: "place" | "day" | "future" | "time" | "order" | "overlap" | "full" }} The note, or what is wrong.
 */
export function makeNote(input, { notes, networks, today, id }) {
  if (!networks.includes(input.network)) {
    return { ok: false, reason: "place" };
  }
  const stamp = /^\d{4}-\d{2}-\d{2}$/.test(input.day) ? Date.parse(`${input.day}T00:00:00Z`) : NaN;
  if (Number.isNaN(stamp) || new Date(stamp).toISOString().slice(0, 10) !== input.day) {
    return { ok: false, reason: "day" };
  }
  if (input.day > today) {
    return { ok: false, reason: "future" };
  }
  const start = minutesOf(input.start);
  const end = minutesOf(input.end);
  if (Number.isNaN(start) || Number.isNaN(end)) {
    return { ok: false, reason: "time" };
  }
  if (end <= start) {
    return { ok: false, reason: "order" };
  }
  if (notes.some((n) => n.day === input.day && start < n.end && n.start < end)) {
    return { ok: false, reason: "overlap" };
  }
  if (notes.length >= MAX_NOTES) {
    return { ok: false, reason: "full" };
  }
  return { ok: true, note: { id, day: input.day, network: input.network, start, end } };
}

/**
 * @param {Note[]} notes - The diary.
 * @param {string} month - YYYY-MM.
 * @returns {Note[]} That month's notes, latest first.
 */
export function notesIn(notes, month) {
  return notes.filter((n) => n.day.startsWith(`${month}-`)).sort((a, b) => (a.day === b.day ? b.start - a.start : a.day < b.day ? 1 : -1));
}

/** @param {number} minutes @returns {number} Hours, to one decimal place. */
export const hoursOf = (minutes) => Math.round(minutes / 6) / 10;

/**
 * Compare a month's notes with the statements that count, one line per organization that appears in either.
 *
 * @param {Note[]} notes - The diary.
 * @param {Array<{ network: string, hours: number }>} signed - The counted hours statements.
 * @param {string} month - YYYY-MM.
 * @returns {Array<{ network: string, noted: number | null, signed: number | null, difference: number, state: "agree" | "signed_less" | "signed_more" | "not_signed" | "not_noted" }>} The lines.
 */
export function compare(notes, signed, month) {
  /** @type {Map<string, number>} */
  const minutes = new Map();
  for (const n of notesIn(notes, month)) {
    minutes.set(n.network, (minutes.get(n.network) ?? 0) + n.end - n.start);
  }
  /** @type {Map<string, number>} */
  const hours = new Map();
  for (const s of signed) {
    hours.set(s.network, (hours.get(s.network) ?? 0) + s.hours);
  }
  return [...new Set([...minutes.keys(), ...hours.keys()])].sort().map((network) => {
    const own = minutes.get(network);
    const theirs = hours.get(network);
    if (own === undefined) {
      return { network, noted: null, signed: theirs ?? 0, difference: 0, state: "not_noted" };
    }
    if (theirs === undefined) {
      return { network, noted: hoursOf(own), signed: null, difference: hoursOf(own), state: "not_signed" };
    }
    const gap = own - theirs * 60;
    return { network, noted: hoursOf(own), signed: theirs, difference: hoursOf(Math.abs(gap)), state: Math.abs(gap) < CLOSE_MINUTES ? "agree" : gap > 0 ? "signed_less" : "signed_more" };
  });
}
