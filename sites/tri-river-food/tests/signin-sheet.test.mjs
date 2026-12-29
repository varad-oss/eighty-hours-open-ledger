// The sign-in sheet: what counts, what is listed to fix, and what is never guessed.
import assert from "node:assert/strict";
import test from "node:test";

import { readText } from "./site_harness.mjs";

const { MAX_LINES, PROBLEMS, addUp, clock, readDay, readTime, toCsv } = await import("../signin-sheet.js");

test("shifts add up for each person and month, and whole hours are rounded down once", () => {
  const { rows, problems, counted } = addUp("Name,Date,In,Out\nAna B,2026-10-03,8:30 am,12:15 pm\n ana  b ,10/10/2026,08:30,12:15\nAna B,2026-11-07,1:00 pm,2:00 pm\n\n");
  assert.deepEqual(problems, []);
  assert.equal(counted, 3);
  assert.deepEqual(rows, [
    { who: "Ana B", month: "2026-10", shifts: 2, minutes: 450, hours: 7, open: 0 },
    { who: "Ana B", month: "2026-11", shifts: 1, minutes: 60, hours: 1, open: 0 },
  ]);
});

test("a paste from a spreadsheet, with tabs and a comma in a name, reads the same", () => {
  assert.equal(addUp("Bell, Ana\t2026-10-03\t8:30\t12:30").rows[0].hours, 4);
});

test("a line that cannot be read is listed with its number and is not counted", () => {
  const { rows, problems } = addUp(["A,2026-10-01,9:00,", "A,2026-02-30,9:00,10:00", "A,2026-10-02,25:00,10:00", "A,2026-10-02,9:00,soon", "A,2026-10-02,9:00 pm,8:00 pm", ",2026-10-02,9:00,10:00", "A 2026-10-02", "A,2026-10-04,9:00,11:00"].join("\n"));
  assert.deepEqual(problems.map((p) => [p.line, p.text]), [[1, PROBLEMS.no_out], [2, PROBLEMS.day], [3, PROBLEMS.start], [4, PROBLEMS.end], [5, PROBLEMS.order], [6, PROBLEMS.who], [7, PROBLEMS.columns]]);
  assert.deepEqual([rows.length, rows[0].shifts, rows[0].hours, rows[0].open], [1, 1, 2, 4]);
});

test("overlapping shifts of one person count for nothing; back-to-back shifts and other people's do", () => {
  const { rows, problems } = addUp("A,2026-10-03,9:00,12:00\nA,2026-10-03,11:30,14:00\nA,2026-10-03,14:00,15:00\nB,2026-10-03,9:00,12:00\nA,2026-10-04,9:00,12:00");
  assert.deepEqual(problems.map((p) => p.line), [1, 2]);
  assert.match(problems[0].text, /overlaps line 2/);
  assert.deepEqual(rows.map((r) => [r.who, r.hours, r.open]), [["A", 4, 2], ["B", 3, 0]]);
});

test("the same shift written twice is an overlap, so it cannot count twice", () => {
  assert.equal(addUp("A,2026-10-03,9:00,12:00\nA,2026-10-03,9:00,12:00").counted, 0);
});

test("dates and times are read strictly", () => {
  assert.deepEqual([readDay("2026-10-3"), readDay("10/3/2026"), readDay("13/3/2026"), readDay("0099-01-01")], ["2026-10-03", "2026-10-03", null, null]);
  assert.deepEqual(["12:00 am", "12:00 pm", "0:05", "11:59 PM", "13:00 pm", "9:60", "9"].map(readTime), [0, 720, 5, 1439, null, null, null]);
  assert.deepEqual([0, 720, 1439].map(clock), ["12:00 am", "12:00 pm", "11:59 pm"]);
});

test("the copied table leaves out people with lines to fix, and no cell can run as a formula", () => {
  assert.equal(toCsv(addUp('=1+1,2026-10-03,9:00,12:00\nA "x",2026-10-03,9:00,12:00\nB,2026-10-03,9:00,').rows), '"Volunteer","Month","Shifts","Hours"\r\n"\'=1+1","2026-10","1","3"\r\n"A ""x""","2026-10","1","3"');
});

test("a very long sheet is cut, and the result says so", () => {
  const { cut, counted } = addUp(Array.from({ length: MAX_LINES + 5 }, (_, i) => `P${i},2026-10-03,9:00,10:00`).join("\n"));
  assert.deepEqual([cut, counted], [true, MAX_LINES]);
});

test("the page sends and stores nothing, and never sets text as HTML", async () => {
  const code = (await readText("coordinators.js")) + (await readText("signin-sheet.js"));
  assert.doesNotMatch(code, /\bfetch\(|XMLHttpRequest|sendBeacon|WebSocket|localStorage|sessionStorage|indexedDB|document\.cookie|innerHTML|outerHTML|insertAdjacentHTML/);
});
