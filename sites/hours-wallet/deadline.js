// The reply date: how long is left, and a calendar file with reminders. Pure functions; the caller gives today's date.

const DAY_MS = 86_400_000;

/** @param {string} iso - YYYY-MM-DD. @returns {number} Days since 1970 (UTC), NaN when it is not a real date. */
function dayNumber(iso) {
  const ms = /^\d{4}-\d{2}-\d{2}$/.test(iso) ? Date.parse(`${iso}T00:00:00Z`) : NaN;
  return Number.isNaN(ms) || new Date(ms).toISOString().slice(0, 10) !== iso ? NaN : ms / DAY_MS;
}

/**
 * @param {string} deadline - The reply date, YYYY-MM-DD.
 * @param {string} today - Today, YYYY-MM-DD.
 * @returns {{ days: number, stage: "open" | "soon" | "today" | "past" } | null} Days left (negative once past) and how urgent it is; null for a bad date.
 */
export function timeLeft(deadline, today) {
  const days = dayNumber(deadline) - dayNumber(today);
  if (Number.isNaN(days)) {
    return null;
  }
  return { days, stage: days < 0 ? "past" : days === 0 ? "today" : days <= 7 ? "soon" : "open" };
}

/** @param {Date} date - A moment. @returns {string} Its date where the member is, YYYY-MM-DD. */
export function localDay(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** @param {string} text @returns {string} Text escaped for a calendar file. */
const escapeText = (text) => text.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");

/** @param {string} line @returns {string} The line folded at 74 bytes, as calendar files require. */
function fold(line) {
  const encoder = new TextEncoder();
  const out = [];
  let part = "";
  let size = 0;
  for (const ch of line) {
    const bytes = encoder.encode(ch).length;
    if (size + bytes > 73) {
      out.push(part);
      part = "";
      size = 0;
    }
    part += ch;
    size += bytes;
  }
  out.push(part);
  return out.join("\r\n ");
}

/**
 * A calendar file with one all-day entry on the reply date and reminders 14, 7 and 1 days before. It holds no case number and no name.
 *
 * @param {{ deadline: string, title: string, body: string, stamp: Date }} what - The date, the words and the moment it is made.
 * @returns {string} The .ics file.
 */
export function calendarFile({ deadline, title, body, stamp }) {
  const day = dayNumber(deadline);
  if (Number.isNaN(day)) {
    throw new TypeError("calendarFile: deadline must be a date");
  }
  const compact = (/** @type {number} */ n) => new Date(n * DAY_MS).toISOString().slice(0, 10).replaceAll("-", "");
  const alarms = [14, 7, 1].flatMap((n) => ["BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${escapeText(title)}`, `TRIGGER:-P${n}D`, "END:VALARM"]);
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Hours Wallet demo//EN",
    "BEGIN:VEVENT",
    `UID:reply-${compact(day)}@hours-wallet.invalid`,
    `DTSTAMP:${stamp.toISOString().replace(/[-:]|\.\d{3}/g, "")}`,
    `DTSTART;VALUE=DATE:${compact(day)}`,
    `DTEND;VALUE=DATE:${compact(day + 1)}`,
    `SUMMARY:${escapeText(title)}`,
    `DESCRIPTION:${escapeText(body)}`,
    ...alarms,
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return `${lines.map(fold).join("\r\n")}\r\n`;
}
