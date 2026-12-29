// The rules behind the deadline plan, the diary, the exemption check, the backup and the letters.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import { makeBackup, openBackup } from "../backup.js";
import { calendarFile, localDay, timeLeft } from "../deadline.js";
import { compare, makeNote, notesIn } from "../diary.js";
import { QUESTIONS, readAnswers } from "../exemption-check.js";
import { LETTERS, letterBlocked, writeLetter } from "../letters.js";
import { MemoryBackend, Vault } from "../vault.js";

const dict = async (/** @type {string} */ lang) => JSON.parse(await readFile(new URL(`../i18n/${lang}.json`, import.meta.url), "utf8"));

test("time left counts calendar days, across a daylight-saving change, and refuses a date that does not exist", () => {
  assert.deepEqual(timeLeft("2026-11-20", "2026-10-31"), { days: 20, stage: "open" });
  assert.deepEqual(timeLeft("2026-11-20", "2026-11-13"), { days: 7, stage: "soon" });
  assert.deepEqual(timeLeft("2026-11-20", "2026-11-20"), { days: 0, stage: "today" });
  assert.deepEqual(timeLeft("2026-11-20", "2026-11-21"), { days: -1, stage: "past" });
  assert.equal(timeLeft("2026-02-30", "2026-02-01"), null);
  assert.equal(localDay(new Date(2026, 0, 5, 23, 59)), "2026-01-05");
});

test("the calendar file is one all-day entry with three reminders, escaped and folded", () => {
  const file = calendarFile({ deadline: "2026-12-31", title: "Reply to the state; Medicaid, October", body: `${"ñ".repeat(80)}\nSecond line`, stamp: new Date("2026-11-05T12:00:00.000Z") });
  assert.match(file, /DTSTART;VALUE=DATE:20261231\r\n/);
  assert.match(file, /DTEND;VALUE=DATE:20270101\r\n/, "the end is the next day, across the year");
  assert.match(file, /DTSTAMP:20261105T120000Z/);
  assert.match(file, /SUMMARY:Reply to the state\\; Medicaid\\, October/);
  assert.equal(file.match(/BEGIN:VALARM/g)?.length, 3);
  for (const line of file.split("\r\n")) {
    assert.ok(new TextEncoder().encode(line).length <= 75, line);
  }
  assert.throws(() => calendarFile({ deadline: "soon", title: "", body: "", stamp: new Date() }), TypeError);
});

const place = { networks: ["a", "b"], today: "2026-10-31" };

test("a diary note needs a known place, a real past day, and an end after its start; it cannot overlap another", () => {
  const good = { day: "2026-10-03", network: "a", start: "08:30", end: "12:30" };
  const first = makeNote(good, { ...place, notes: [], id: "1" });
  assert.ok(first.ok);
  assert.equal(first.note.end - first.note.start, 240);
  const notes = [first.note];
  const reason = (/** @type {object} */ change) => {
    const r = makeNote({ ...good, ...change }, { ...place, notes, id: "2" });
    return r.ok ? "ok" : r.reason;
  };
  assert.equal(reason({ network: "c" }), "place");
  assert.equal(reason({ day: "2026-10-32" }), "day");
  assert.equal(reason({ day: "2026-11-01" }), "future");
  assert.equal(reason({ start: "25:00" }), "time");
  assert.equal(reason({ start: "12:30", end: "08:30" }), "order");
  assert.equal(reason({ network: "b", start: "12:00", end: "13:00" }), "overlap", "nobody is in two places at once");
  assert.equal(reason({ start: "12:30", end: "14:30" }), "ok", "back to back is fine");
});

test("the diary is compared with signatures per organization, and only within the month", () => {
  const n = (/** @type {string} */ day, /** @type {string} */ network, /** @type {number} */ hours) => ({ id: day + network, day, network, start: 480, end: 480 + hours * 60 });
  const notes = [n("2026-10-03", "a", 6), n("2026-10-10", "a", 6), n("2026-10-11", "b", 4.5), n("2026-11-01", "a", 8)];
  assert.equal(notesIn(notes, "2026-10").length, 3);
  assert.deepEqual(compare(notes, [{ network: "a", hours: 8 }, { network: "c", hours: 3 }], "2026-10"), [
    { network: "a", noted: 12, signed: 8, difference: 4, state: "signed_less" },
    { network: "b", noted: 4.5, signed: null, difference: 4.5, state: "not_signed" },
    { network: "c", noted: null, signed: 3, difference: 0, state: "not_noted" },
  ]);
  assert.equal(compare(notes, [{ network: "b", hours: 4 }], "2026-10")[1].state, "agree", "whole hours are signed, so half an hour is not a dispute");
  assert.equal(compare(notes, [{ network: "a", hours: 20 }], "2026-10")[0].state, "signed_more");
});

test("the exemption check is complete only when every question is answered, and keeps yes and not sure apart", () => {
  assert.equal(readAnswers({}).unanswered.length, QUESTIONS.length);
  const answers = Object.fromEntries(QUESTIONS.map((q) => [q.id, /** @type {const} */ ("no")]));
  assert.deepEqual(readAnswers(answers), { complete: true, unanswered: [], may: [], ask: [] });
  const r = readAnswers({ ...answers, child: "yes", health: "unsure" });
  assert.deepEqual([r.may.map((q) => q.id), r.ask.map((q) => q.id)], [["child"], ["health"]]);
});

test("each exemption question uses a category the state's rules publish, and has its words in both languages", async () => {
  const rules = JSON.parse(await readFile(new URL("../../juniper-coverage/rules/medicaid-ce.json", import.meta.url), "utf8"));
  const [en, es] = [await dict("en"), await dict("es")];
  for (const q of QUESTIONS) {
    assert.ok(q.category === null || rules.exemption_categories.includes(q.category), q.id);
    for (const d of [en, es]) {
      assert.ok(d[`check.q.${q.id}`] && d[`check.tell.${q.id}`], q.id);
    }
  }
});

test("a backup opens only with its passphrase, and a changed file does not open", async () => {
  const vault = new Vault(new MemoryBackend());
  await vault.set("legal_name", "Maria Alvarez");
  await vault.memberSecret();
  await vault.updateList("diary", () => [{ id: "1", day: "2026-10-03", network: "a", start: 1, end: 2 }]);
  const text = await makeBackup(vault.exportAll(), "correct horse battery");
  assert.ok(!text.includes("Maria"), "nothing readable is in the file");
  const opened = await openBackup(text, "correct horse battery");
  assert.ok(opened.ok);
  assert.deepEqual(opened.record, vault.exportAll());
  assert.deepEqual(await openBackup(text, "correct horse batterx"), { ok: false, reason: "wrong_passphrase" });
  const file = JSON.parse(text);
  const flipped = (file.data[5] === "A" ? "B" : "A");
  file.data = file.data.slice(0, 5) + flipped + file.data.slice(6);
  assert.equal((await openBackup(JSON.stringify(file), "correct horse battery")).ok, false);
  for (const junk of ["", "{}", "[]", "null", '{"v":"hours-wallet-backup.v1"}', '{"v":"hours-wallet-backup.v1","salt":"%","iv":"%","data":"%"}']) {
    assert.deepEqual(await openBackup(junk, "correct horse battery"), { ok: false, reason: "not_a_backup" });
  }
  await assert.rejects(makeBackup({}, "short"), RangeError);
  const fresh = new Vault(new MemoryBackend());
  await fresh.set("lang", "es");
  await fresh.replaceAll(opened.record);
  assert.deepEqual(fresh.exportAll(), vault.exportAll(), "restoring replaces, it does not mix");
});

test("the member's notes, declaration and history are never in what a model may see", async () => {
  const vault = new Vault(new MemoryBackend());
  const before = Object.keys(vault.modelView());
  await vault.set("declaration", { questions: ["health", "SENTINEL"] });
  await vault.updateList("diary", () => [{ id: "SENTINEL", day: "2026-10-01", network: "a", start: 1, end: 2 }]);
  await vault.updateList("history", () => [{ at: "2026-10-01", kind: "SENTINEL" }]);
  assert.deepEqual(Object.keys(vault.modelView()), before);
  assert.doesNotMatch(JSON.stringify(vault.modelView()), /SENTINEL|health/);
});

const facts = { name: "Maria Alvarez", caseRef: "JNP-1", month: "October 2026", today: "November 5, 2026", deadline: "November 20, 2026", required: 80, total: 52, exempt: false, counted: [{ name: "Northgate", hours: 52 }], mismatch: { org: "Northgate", contact: "Dana", noted: 56, signed: 52, days: ["October 3: 4 hours"] } };

test("a letter is written only when its facts exist, and leaves no placeholder in either language", async () => {
  assert.equal(letterBlocked("reply", { ...facts, name: "" }), "name");
  assert.equal(letterBlocked("reply", { ...facts, counted: [] }), "counted");
  assert.equal(letterBlocked("correction", { ...facts, mismatch: null }), "mismatch");
  assert.equal(letterBlocked("hearing", { ...facts, counted: [], mismatch: null }), null);
  for (const lang of ["en", "es"]) {
    const d = await dict(lang);
    const t = (/** @type {string} */ key, /** @type {Record<string, any>} */ p = {}) => {
      assert.ok(d[key], `${lang} ${key}`);
      return d[key].replace(/\{([a-z_]+)\}/g, (/** @type {string} */ w, /** @type {string} */ n) => (n in p ? String(p[n]) : w));
    };
    for (const kind of LETTERS) {
      for (const change of [{}, { exempt: true }, { total: 84 }, { mismatch: { ...facts.mismatch, signed: null } }]) {
        const text = JSON.stringify(writeLetter(kind, { ...facts, ...change }, t));
        assert.doesNotMatch(text, /\{[a-z_]+\}/, `${lang} ${kind}`);
        if (kind === "correction") {
          assert.doesNotMatch(text, /JNP/, "the organization is never told the case number");
        }
      }
    }
  }
});
