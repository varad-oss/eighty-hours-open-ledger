// A month's sign-in sheet, added up. Pure: text in, hours and problems out. Nothing is sent or stored.
//
// One line is one shift: who, the date, time in, time out, separated by commas or tabs (a paste from a spreadsheet has
// tabs). A line that cannot be read, or that disagrees with another line, is listed and is not counted: a coordinator
// fixes it, this module never guesses.

/**
 * @typedef {{ line: number, who: string, key: string, day: string, start: number, end: number }} Shift
 *   `start` and `end` are minutes after midnight; `day` is `YYYY-MM-DD`.
 * @typedef {{ line: number, who: string, text: string }} Problem
 * @typedef {{ who: string, month: string, shifts: number, minutes: number, hours: number, open: number }} Row
 *   `hours` is whole hours, rounded down; `open` is how many of the person's lines still need fixing.
 */

export const MAX_LINES = 2000;

/** Fixed sentences for what can be wrong with a line. */
export const PROBLEMS = Object.freeze({
  columns: "This line needs four things: name or ID, date, time in, time out.",
  who: "No name or volunteer ID.",
  day: "The date could not be read. Write it like 2026-10-03 or 10/3/2026.",
  start: "The time in could not be read. Write it like 8:30 am or 08:30.",
  no_out: "No time out. Ask the shift lead when this person left.",
  end: "The time out could not be read. Write it like 12:30 pm or 12:30.",
  order: "The time out is not after the time in. Check am and pm.",
});

/** @param {string} text @returns {string | null} `YYYY-MM-DD`, or null when it is not a real date. */
export function readDay(text) {
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(text);
  const [y, m, d] = iso ? [iso[1], iso[2], iso[3]].map(Number) : us ? [us[3], us[1], us[2]].map(Number) : [0, 0, 0];
  const date = new Date(Date.UTC(y, m - 1, d));
  return y >= 2000 && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date.toISOString().slice(0, 10) : null;
}

/** @param {string} text @returns {number | null} Minutes after midnight, or null when it is not a time. */
export function readTime(text) {
  const m = /^(\d{1,2})[:.](\d{2})\s*([ap])?\.?(?:m\.?)?$/i.exec(text);
  if (m === null) {
    return null;
  }
  let hour = Number(m[1]);
  const half = m[3]?.toLowerCase();
  if (Number(m[2]) > 59 || hour > 23 || (half !== undefined && (hour < 1 || hour > 12))) {
    return null;
  }
  if (half !== undefined) {
    hour = (hour % 12) + (half === "p" ? 12 : 0);
  }
  return hour * 60 + Number(m[2]);
}

/** @param {number} minutes @returns {string} Such as "8:30 am". */
export function clock(minutes) {
  const h = Math.floor(minutes / 60);
  return `${h % 12 || 12}:${String(minutes % 60).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
}

/**
 * Add up a sign-in sheet.
 *
 * @param {string} text - The sheet.
 * @returns {{ rows: Row[], problems: Problem[], counted: number, cut: boolean }} Hours for each person and month, the lines to fix in order, how many lines counted, and whether lines after `MAX_LINES` were left out.
 */
export function addUp(text) {
  const all = text.split(/\r?\n/);
  /** @type {Shift[]} */
  const shifts = [];
  /** @type {Array<Problem & { key: string, month: string | null }>} */
  const problems = [];
  for (const [i, raw] of all.slice(0, MAX_LINES).entries()) {
    const cells = raw.split(raw.includes("\t") ? "\t" : ",").map((c) => c.trim());
    if (cells.every((c) => c === "") || (i === 0 && !/\d/.test(raw))) {
      continue; // An empty line, or the column names.
    }
    const line = i + 1;
    const who = (cells[0] ?? "").replace(/\s+/g, " ").slice(0, 60);
    const key = who.toLowerCase();
    const day = readDay(cells[1] ?? "");
    const fail = (/** @type {keyof typeof PROBLEMS} */ id) => void problems.push({ line, who, key, month: day?.slice(0, 7) ?? null, text: PROBLEMS[id] });
    if (cells.length < 3 || cells.slice(4).some((c) => c !== "")) {
      fail("columns");
      continue;
    }
    const start = readTime(cells[2]);
    const out = cells[3] ?? "";
    const end = readTime(out);
    if (who === "") fail("who");
    else if (day === null) fail("day");
    else if (start === null) fail("start");
    else if (out === "") fail("no_out");
    else if (end === null) fail("end");
    else if (end <= start) fail("order");
    else shifts.push({ line, who, key, day, start, end });
  }

  // Two shifts of one person that overlap: neither counts, because the sheet does not say which one is right.
  /** @type {Map<number, number>} */
  const clash = new Map();
  /** @type {Map<string, Shift[]>} */
  const byDay = new Map();
  for (const s of shifts) {
    const id = `${s.day} ${s.key}`;
    byDay.set(id, [...(byDay.get(id) ?? []), s]);
  }
  for (const day of byDay.values()) {
    for (const a of day) {
      const other = day.find((b) => b !== a && a.start < b.end && b.start < a.end);
      if (other !== undefined) {
        clash.set(a.line, other.line);
      }
    }
  }
  for (const s of shifts) {
    const other = clash.get(s.line);
    if (other !== undefined) {
      problems.push({ line: s.line, who: s.who, key: s.key, month: s.day.slice(0, 7), text: `${clock(s.start)} to ${clock(s.end)} overlaps line ${other} on the same day. Keep one, or correct the times.` });
    }
  }

  /** @type {Map<string, Row>} */
  const rows = new Map();
  const good = shifts.filter((s) => !clash.has(s.line));
  const row = (/** @type {string} */ who, /** @type {string} */ key, /** @type {string} */ month) => {
    const id = `${month} ${key}`;
    const found = rows.get(id) ?? { who, month, shifts: 0, minutes: 0, hours: 0, open: 0 };
    rows.set(id, found);
    return found;
  };
  for (const s of good) {
    const r = row(s.who, s.key, s.day.slice(0, 7));
    r.shifts += 1;
    r.minutes += s.end - s.start;
    r.hours = Math.floor(r.minutes / 60);
  }
  for (const p of problems) {
    if (p.key !== "" && p.month !== null) {
      row(p.who, p.key, p.month).open += 1;
    }
  }
  return {
    rows: [...rows.values()].sort((a, b) => a.month.localeCompare(b.month) || a.who.localeCompare(b.who)),
    problems: problems.sort((a, b) => a.line - b.line).map(({ line, who, text: words }) => ({ line, who, text: words })),
    counted: good.length,
    cut: all.length > MAX_LINES,
  };
}

/**
 * The finished rows as a table for a spreadsheet. A cell that a spreadsheet would run as a formula gets a quote before it.
 *
 * @param {Row[]} rows - From `addUp`. Rows with lines still to fix are left out.
 * @returns {string} CSV.
 */
export function toCsv(rows) {
  const cell = (/** @type {string | number} */ v) => `"${String(v).replace(/^[=+\-@]/, "'$&").replaceAll('"', '""')}"`;
  return [["Volunteer", "Month", "Shifts", "Hours"], ...rows.filter((r) => r.open === 0).map((r) => [r.who, r.month, r.shifts, r.hours])].map((r) => r.map(cell).join(",")).join("\r\n");
}
