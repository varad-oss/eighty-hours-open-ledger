// The destinations that only draw: Today, one statement, the diary, the question check, the report's checklist, the letters
// and the member's data. They read the wallet through `ctx` and change it only through the vault's own methods.

import { liveSeal } from "../design/seal3d.js";
import { makeBackup, MIN_PASSPHRASE, openBackup } from "../backup.js";
import { calendarFile, localDay, timeLeft } from "../deadline.js";
import { compare, hoursOf, makeNote, notesIn } from "../diary.js";
import { QUESTIONS, readAnswers } from "../exemption-check.js";
import { LETTERS, letterBlocked, writeLetter } from "../letters.js";
import { clear, focusTo, h } from "./dom.js";
import { DEMO } from "./model.js";
import { go } from "./router.js";

/** The live seal on the statement's page: one at a time, so that a redraw does not leave another behind. */
let live = /** @type {import("../design/seal3d.js").LiveSeal | null} */ (null);

/**
 * Let the seal on a statement's own page stand off the paper and lean with the pointer.
 *
 * @param {HTMLElement} statement - The statement on the page.
 * @param {string} signature - The signature its seal is drawn from, or "" when there is none.
 */
function liftSeal(statement, signature) {
  live?.stop();
  live = null;
  const flat = statement.querySelector(".seal");
  if (flat === null || signature === "") {
    return;
  }
  const box = document.createElement("div");
  box.className = "seal-box";
  flat.replaceWith(box);
  box.append(flat);
  live = liveSeal(box, signature);
  statement.addEventListener("pointermove", (event) => {
    const area = statement.getBoundingClientRect();
    live?.tilt(((event.clientY - area.top) / area.height - 0.5) * 0.9, ((event.clientX - area.left) / area.width - 0.5) * 1.1);
  });
  statement.addEventListener("pointerleave", () => live?.tilt(0, 0));
}

/**
 * @typedef {object} PageContext
 * @property {import("../session.js").Session} S - The session.
 * @property {(id: string) => any} $ - An element by id.
 * @property {(key: string, params?: Record<string, string | number>) => string} t - The words.
 * @property {(iso: string, kind: "month" | "day") => string} fmtDate - A date in the member's language.
 * @property {() => string} monthText - The notice's month in words.
 * @property {{ [k: string]: any }} ui - The page's memory: results, evaluation, form.
 * @property {(text: string) => void} announce - Say something to a screen reader.
 * @property {(el: HTMLElement, text: string, good?: boolean) => void} showMsg - Show a message.
 * @property {(name: string, work: () => Promise<void>, where?: HTMLElement | null) => Promise<void>} once - Run one handler at a time.
 * @property {(force?: boolean) => Promise<void>} refresh - Check and redraw.
 * @property {() => void} render - Redraw.
 * @property {(r: any, options?: { full?: boolean }) => HTMLElement} card - A statement's slip.
 */

/** How many events the history keeps. */
const MAX_HISTORY = 200;

/**
 * Save a text as a file on this device.
 *
 * @param {string} name - The file's name.
 * @param {string} type - Its media type.
 * @param {string} text - What is in it.
 */
export function saveFile(name, type, text) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = h("a", { href: url, download: name });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * @param {PageContext} ctx - What the pages use.
 * @returns {{ render: () => void, enter: (route: { view: string, id: string }) => void, wire: () => void, log: (kind: string, org?: string) => Promise<void> }} The pages.
 */
export function createPages(ctx) {
  const { S, $, t, fmtDate, ui } = ctx;
  /** The answers to the question check: in memory only. */
  /** @type {{ on: boolean, at: number, answers: Record<string, import("../exemption-check.js").Answer | undefined> }} */
  const check = { on: false, at: 0, answers: {} };
  let statementId = "";
  let letterKind = "";

  const vault = () => S.wallet.vault;
  const notice = () => S.wallet.noticeSummary();
  /** @returns {string} Today where the member is. The sample notice has its own day, and the page says so. */
  const today = () => (S.wallet.isDemoNotice() ? DEMO.today : localDay(new Date()));
  const month = () => notice()?.period.start.slice(0, 7) ?? "";
  const hourOrgs = () => S.wallet.issuers().filter((i) => i.kind === "hours");
  const orgName = (/** @type {string} */ network) => hourOrgs().find((o) => o.network === network)?.name ?? network;
  const countedHours = () => ui.results.filter((/** @type {any} */ r) => r.counted && r.kind === "hours");
  const totalHours = () => countedHours().reduce((/** @type {number} */ sum, /** @type {any} */ r) => sum + r.hours, 0);
  const required = () => S.wallet.rulesStatus().requirement ?? 80;
  const link = (/** @type {string} */ route, /** @type {string} */ text, cls = "") => h("a", { href: `#/${route}`, ...(cls === "" ? {} : { class: cls }), text });

  const locale = () => (S.i18n.lang === "es" ? "es-US" : "en-US");
  /** @param {{ day: string, start: number, end: number }} n - A shift. @returns {string} Its hours of the day, such as "8:30 AM to 12:30 PM". */
  const timesOf = (n) => {
    const at = (/** @type {number} */ minutes) => new Date(Date.UTC(2000, 0, 1, 0, minutes));
    return new Intl.DateTimeFormat(locale(), { timeStyle: "short", timeZone: "UTC" }).formatRange(at(n.start), at(n.end)).replace(/\s*[\u2013\u2014]\s*/, S.i18n.lang === "es" ? " a " : " to ");
  };
  const shortDay = (/** @type {string} */ iso) => new Intl.DateTimeFormat(locale(), { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${iso}T00:00:00Z`));

  /** @param {string} kind - What happened. @param {string} [org] - Which organization, by its listed name. */
  async function log(kind, org) {
    await vault()
      .updateList("history", (list) => [...list, { at: new Date().toISOString(), kind, ...(org === undefined ? {} : { org }) }].slice(-MAX_HISTORY))
      .catch(() => undefined);
  }

  // -------------------------------------------------------------------------------------------- Today

  /** The five steps, whether each is done, and what to say about it. */
  function tasks() {
    const consents = vault().get("consents") ?? {};
    const ev = ui.evaluation;
    const exempt = ev?.ok === true && ev.evaluation.exemption.applies;
    const met = ev?.ok === true && ev.evaluation.met;
    const hours = totalHours();
    // With enough hours or an exemption, the first steps are no longer worth sending anyone to.
    const enough = exempt || met;
    const asked = S.wallet.stateRecords() !== null || consents.state_skipped === true;
    const exemptionDone = typeof consents.exemption === "string" || exempt || vault().get("declaration") !== undefined;
    const spareNote = (/** @type {boolean} */ done) => (!done && enough ? t("task.optional") : "");
    return [
      { id: "state", to: "exemptions", focus: "state-h", done: asked, spare: enough, note: spareNote(asked) },
      { id: "exemption", to: "exemptions", focus: "check-h", done: exemptionDone, spare: enough, note: spareNote(exemptionDone) },
      { id: "gap", to: "statements", focus: "gap-h", done: enough, spare: false, note: exempt ? t("task.optional") : t("task.hours", { hours, required: required() }) },
      { id: "form", to: "report", focus: "form-h", done: ui.form !== null || vault().get("sent") !== undefined, spare: false, note: "" },
      { id: "sent", to: "report", focus: "sent-h", done: vault().get("sent") !== undefined, spare: false, note: "" },
    ];
  }

  function renderToday() {
    const n = notice();
    $("today-body").hidden = n === null;
    $("principle").hidden = n !== null;
    $("deadline").hidden = n === null;
    $("next").hidden = n === null;
    if (n === null) {
      return;
    }
    const sent = vault().get("sent");
    const left = timeLeft(n.deadline, today());
    const box = clear($("deadline"));
    box.className = `deadline is-${sent === undefined ? (left?.stage ?? "open") : "sent"}`;
    if (sent === undefined && left !== null) {
      const words = left.stage === "open" || left.stage === "soon" ? (left.days === 1 ? t("today.left.one") : t(`today.left.${left.stage}`, { days: left.days })) : t(`today.left.${left.stage}`);
      box.append(h("p", { class: "deadline-days", id: "days-left", text: words }));
    }
    box.append(h("p", { text: t("today.reply_by", { date: fmtDate(n.deadline, "day") }) }));
    if (sent !== undefined) {
      box.append(h("p", { class: "ok-line", text: sentLine(sent) }));
    } else if (left?.stage === "past") {
      box.append(h("p", { text: t("today.past.body") }), h("p", null, link("letter/hearing", t("today.past.go"))));
    } else {
      const add = h("button", { type: "button", class: "btn", id: "calendar", text: t("today.calendar") });
      add.addEventListener("click", () => {
        saveFile("reply-reminder.ics", "text/calendar", calendarFile({ deadline: n.deadline, title: t("today.calendar.title"), body: t("today.calendar.body"), stamp: new Date() }));
        ctx.announce(t("today.calendar.done"));
        ctx.showMsg($("calendar-msg"), t("today.calendar.done"), true);
      });
      box.append(h("div", { class: "actions" }, add), h("p", { id: "calendar-msg", class: "ok-line", hidden: true }));
    }
    if (S.wallet.isDemoNotice()) {
      box.append(h("p", { class: "quiet", id: "notice-demo-date", text: t("today.demo_day") }));
    }

    const list = tasks();
    const next = list.find((task) => !task.done && !task.spare);
    const open = (/** @type {{ to: string, focus: string }} */ task) => (/** @type {Event} */ event) => {
      event.preventDefault();
      ui.focusNext = task.focus;
      go(task.to);
    };
    const nextBox = clear($("next"));
    nextBox.hidden = next === undefined;
    if (next !== undefined) {
      const a = h("a", { class: "btn primary", id: "next-go", href: `#/${next.to}`, text: t(`task.${next.id}.go`) });
      a.addEventListener("click", open(next));
      nextBox.append(h("div", null, h("h2", { text: t(`task.${next.id}`) }), h("p", { text: t(`task.${next.id}.why`) })), a);
    }
    const ol = clear($("tasks"));
    for (const task of list) {
      const a = h("a", { href: `#/${task.to}`, text: t(`task.${task.id}`) });
      a.addEventListener("click", open(task));
      ol.append(h("li", { "data-task": task.id, "data-done": String(task.done), ...(task === next ? { "aria-current": "step" } : {}) }, a, h("span", { class: "task-state", text: task.done ? (task.note !== "" ? `${t("task.done")}, ${task.note}` : t("task.done")) : task.note !== "" ? task.note : t("task.todo") })));
    }
  }

  // -------------------------------------------------------------------------------------------- one statement

  function renderStatement() {
    const body = clear($("statement-body"));
    const r = ui.results.find((/** @type {any} */ x) => x.nonce === statementId);
    $("statement-h").textContent = r === undefined ? t("slip.missing") : t("statement.title");
    if (r !== undefined) {
      const statement = ctx.card(r, { full: true });
      body.append(statement);
      liftSeal(statement, r.seal);
    }
  }

  // -------------------------------------------------------------------------------------------- diary

  const signedByNetwork = () => countedHours().map((/** @type {any} */ r) => ({ network: r.network, hours: r.hours }));
  const comparison = () => compare(vault().get("diary") ?? [], signedByNetwork(), month());

  function renderDiary() {
    if (notice() === null) {
      return;
    }
    const orgs = hourOrgs();
    const select = $("d-place");
    const key = orgs.map((o) => o.network).join();
    if (select.dataset.key !== key) {
      const was = select.value;
      select.dataset.key = key;
      clear(select).append(...orgs.map((o) => h("option", { value: o.network, text: o.name })));
      select.value = was !== "" && orgs.some((o) => o.network === was) ? was : (orgs[0]?.network ?? "");
    }
    const day = $("d-day");
    day.max = today();
    if (day.value === "") {
      day.value = `${month()}-01` <= today() ? `${month()}-01` : today();
    }
    const notes = notesIn(vault().get("diary") ?? [], month());
    $("diary-sample").hidden = !S.wallet.isDemoNotice() || notes.length > 0;
    $("diary-month-h").textContent = t("diary.month", { month: ctx.monthText() });
    const list = clear($("diary-list"));
    if (notes.length === 0) {
      list.append(h("p", { class: "quiet", text: t("diary.empty", { month: ctx.monthText() }) }));
    } else {
      list.append(
        h(
          "ul",
          { class: "shifts" },
          ...notes.map((n) => {
            const remove = h("button", { type: "button", class: "btn quiet-btn", text: t("diary.remove"), "aria-label": `${t("diary.remove")}: ${fmtDate(n.day, "day")}, ${orgName(n.network)}` });
            remove.addEventListener("click", () =>
              ctx.once("diary", async () => {
                await vault().updateList("diary", (all) => all.filter((x) => x.id !== n.id));
                ctx.render();
                ctx.announce(t("diary.removed"));
                focusTo($("diary-month-h"));
              }, $("diary-msg")),
            );
            return h("li", null, h("span", { class: "shift-day", text: shortDay(n.day) }), h("span", { class: "shift-place" }, orgName(n.network).replace(/ \(fictional\)$/, ""), h("span", { class: "shift-time", text: timesOf(n) })), h("strong", { text: t("diary.hours", { hours: hoursOf(n.end - n.start) }) }), remove);
          }),
        ),
      );
    }
    const lines = comparison();
    const table = clear($("compare"));
    if (lines.length === 0) {
      table.append(h("p", { class: "quiet", text: t("diary.compare.empty") }));
      return;
    }
    const cell = (/** @type {string} */ head, /** @type {any[]} */ ...kids) => h("td", { "data-head": t(head) }, ...kids);
    table.append(
      h(
        "table",
        { class: "folds" },
        h("thead", null, h("tr", null, ...["place", "noted", "signed", "means"].map((c) => h("th", { scope: "col", text: t(`diary.col.${c}`) })))),
        h(
          "tbody",
          null,
          ...lines.map((l) =>
            h(
              "tr",
              { "data-network": l.network, "data-state": l.state },
              h("th", { scope: "row", text: orgName(l.network) }),
              cell("diary.col.noted", l.noted === null ? t("diary.none") : String(l.noted)),
              cell("diary.col.signed", l.signed === null ? t("diary.none") : String(l.signed)),
              cell("diary.col.means", h("span", { class: "means", text: t(`diary.state.${l.state}`, { difference: l.difference }) }), " ", l.state === "signed_less" ? link("letter/correction", t("diary.fix")) : l.state === "not_signed" ? link("statements", t("diary.ask")) : null),
            ),
          ),
        ),
      ),
    );
  }

  /** @param {{ day: string, network: string, start: string, end: string }} input - A shift. @returns {Promise<string | null>} What is wrong, or null when it was saved. */
  async function addShift(input) {
    const made = makeNote(input, { notes: vault().get("diary") ?? [], networks: hourOrgs().map((o) => o.network), today: today(), id: crypto.randomUUID() });
    if (!made.ok) {
      return made.reason;
    }
    await vault().updateList("diary", (all) => [...all, made.note]);
    return null;
  }

  // -------------------------------------------------------------------------------------------- do I need hours?

  function renderCheck() {
    const host = clear($("check"));
    host.setAttribute("aria-live", "polite");
    const kept = vault().get("declaration");
    if (!check.on) {
      const start = h("button", { type: "button", class: "btn primary", id: "check-start", text: t(readAnswers(check.answers).complete || kept !== undefined ? "check.again" : "check.start") });
      start.addEventListener("click", () => {
        Object.assign(check, { on: true, at: 0, answers: {} });
        renderCheck();
        focusTo($("check-q"));
      });
      if (readAnswers(check.answers).complete) {
        host.append(...checkResult());
      } else {
        host.append(h("p", { text: t("check.intro") }));
      }
      if (kept !== undefined) {
        const forget = h("button", { type: "button", class: "btn quiet-btn", id: "check-forget", text: t("check.forget") });
        forget.addEventListener("click", () =>
          ctx.once("declaration", async () => {
            await vault().remove("declaration");
            ctx.render();
            focusTo($("check-h"));
          }),
        );
        host.append(h("div", { class: "ok-line", id: "check-kept" }, h("p", { text: t("check.kept", { items: declaredWords().join(" ") }) }), forget));
      }
      host.append(h("div", { class: "actions" }, start));
      return;
    }
    const q = QUESTIONS[check.at];
    const move = (/** @type {number} */ to) => {
      check.at = to;
      check.on = to < QUESTIONS.length;
      renderCheck();
      focusTo($(check.on ? "check-q" : "check-result-h"));
    };
    const answer = (/** @type {import("../exemption-check.js").Answer} */ value) => {
      const b = h("button", { type: "button", class: "btn", "data-answer": value, "aria-pressed": String(check.answers[q.id] === value), text: t(`check.${value}`) });
      b.addEventListener("click", () => {
        check.answers[q.id] = value;
        move(check.at + 1);
      });
      return b;
    };
    const back = h("button", { type: "button", class: "btn quiet-btn", text: t("check.back") });
    back.disabled = check.at === 0;
    back.addEventListener("click", () => move(check.at - 1));
    const stop = h("button", { type: "button", class: "btn quiet-btn", text: t("check.stop") });
    stop.addEventListener("click", () => {
      Object.assign(check, { on: false, at: 0, answers: {} });
      renderCheck();
      focusTo($("check-h"));
    });
    host.append(
      h("p", { class: "quiet", text: t("check.progress", { n: check.at + 1, total: QUESTIONS.length }) }),
      h("h3", { class: "question", id: "check-q", tabindex: "-1", text: t(`check.q.${q.id}`) }),
      h("div", { class: "actions answers" }, answer("yes"), answer("no"), answer("unsure")),
      h("p", { class: "quiet", text: t("check.rule", { rule: q.rule }) }),
      h("div", { class: "actions" }, back, stop),
    );
  }

  /** @returns {HTMLElement[]} What the answers mean. */
  function checkResult() {
    const { may, ask } = readAnswers(check.answers);
    const items = (/** @type {readonly import("../exemption-check.js").Question[]} */ list) =>
      h("ul", { class: "found" }, ...list.map((q) => h("li", null, h("strong", { text: t(`check.q.${q.id}`) }), h("span", { text: t(`check.tell.${q.id}`) }), h("span", { class: "quiet", text: `${t("check.rule", { rule: q.rule })}.${q.clinic ? ` ${t("check.clinic")}` : ""}` }))));
    const out = [];
    const excluded = may.filter((q) => q.means === "excluded");
    const met = may.filter((q) => q.means === "met");
    if (excluded.length > 0) {
      out.push(h("h3", { text: t("check.result.may") }), items(excluded));
    }
    if (met.length > 0) {
      out.push(h("h3", { text: t("check.result.met") }), items(met));
    }
    if (ask.length > 0) {
      out.push(h("h3", { text: t("check.result.ask") }), items(ask));
    }
    if (may.length === 0 && ask.length === 0) {
      out.push(h("h3", { text: t("check.result.none") }), h("p", { text: t("check.result.none.body") }), h("p", null, link("statements", t("check.result.go"), "btn")));
    }
    out[0].id = "check-result-h";
    if (may.length > 0 && notice() !== null) {
      const keep = h("button", { type: "button", class: "btn", id: "check-keep", text: t("check.keep") });
      keep.addEventListener("click", () =>
        ctx.once("declaration", async () => {
          await vault().set("declaration", { questions: may.map((q) => q.id) });
          check.answers = {};
          ctx.render();
          focusTo($("check-h"));
        }),
      );
      out.push(h("div", { class: "actions" }, keep), h("p", { class: "hint", text: t("check.keep.hint") }));
    }
    return out;
  }

  /** @returns {string[]} What the member chose to declare, as the questions they said yes to. */
  function declaredWords() {
    const ids = vault().get("declaration")?.questions ?? [];
    return QUESTIONS.filter((q) => ids.includes(q.id)).map((q) => t(`check.q.${q.id}`));
  }

  // -------------------------------------------------------------------------------------------- report

  const sentLine = (/** @type {any} */ sent) => `${t("sent.done", { date: fmtDate(sent.on, "day"), how: t(`sent.how.${sent.how}`) })}${sent.reference === "" ? "" : ` ${t("sent.ref", { reference: sent.reference })}`}`;

  function renderReport() {
    const n = notice();
    if (n === null) {
      return;
    }
    const name = vault().get("legal_name");
    const counted = ui.results.filter((/** @type {any} */ r) => r.counted);
    const gaps = comparison().filter((l) => l.state === "signed_less" || l.state === "not_signed");
    const facts = clear($("report-facts"));
    const row = (/** @type {string} */ key, /** @type {string | HTMLElement} */ value) => facts.append(h("dt", { text: t(key) }), h("dd", null, value));
    row("report.check.name", typeof name === "string" && name !== "" ? name : link("today", t("notice.change")));
    row("report.check.count", counted.length === 0 ? link("statements", t("statements.ask")) : counted.map((/** @type {any} */ r) => r.name).join(", "));
    row("report.check.total", t("task.hours", { hours: totalHours(), required: required() }));
    if ((vault().get("diary") ?? []).length > 0) {
      row("report.check.diary", gaps.length === 0 ? t("report.check.diary.ok") : link("diary", t("report.check.diary.gap")));
    }
    const declared = declaredWords();
    if (declared.length > 0) {
      row("report.check.declared", declared.join(" "));
    }
    const own = clear($("own-statement"));
    own.hidden = declared.length === 0;
    if (declared.length > 0) {
      own.append(h("h3", { text: t("report.own.title") }), h("p", { text: t("report.own.body") }), h("ul", null, ...declared.map((d) => h("li", { text: d }))), h("p", { class: "sign-line", text: t("report.own.sign") }));
    }
    const sent = vault().get("sent");
    $("sent-form").hidden = sent !== undefined && ui.editingSent !== true;
    const done = clear($("sent-done"));
    done.hidden = sent === undefined || ui.editingSent === true;
    if (sent !== undefined) {
      const change = h("button", { type: "button", class: "btn quiet-btn", text: t("sent.change") });
      change.addEventListener("click", () => {
        ui.editingSent = true;
        $("sent-how").value = sent.how;
        $("sent-on").value = sent.on;
        $("sent-ref").value = sent.reference;
        renderReport();
        focusTo($("sent-how"));
      });
      done.append(h("p", { class: "ok-line", text: sentLine(sent) }), change);
    } else if ($("sent-on").value === "") {
      $("sent-on").value = today();
    }
    $("sent-on").max = today();
  }

  // -------------------------------------------------------------------------------------------- letters

  /** @returns {import("../letters.js").LetterFacts} What this wallet has checked. */
  function letterFacts() {
    const n = /** @type {NonNullable<ReturnType<typeof notice>>} */ (notice());
    const gap = comparison().find((l) => l.state === "signed_less") ?? comparison().find((l) => l.state === "not_signed");
    const result = countedHours().find((/** @type {any} */ r) => r.network === gap?.network);
    const name = vault().get("legal_name");
    return {
      name: typeof name === "string" ? name.trim() : "",
      caseRef: n.case_ref,
      month: ctx.monthText(),
      today: fmtDate(today(), "day"),
      deadline: fmtDate(n.deadline, "day"),
      required: required(),
      total: totalHours(),
      exempt: ui.evaluation?.ok === true && ui.evaluation.evaluation.exemption.applies,
      counted: countedHours().map((/** @type {any} */ r) => ({ name: r.name, hours: r.hours })),
      mismatch:
        gap === undefined
          ? null
          : {
              org: orgName(gap.network),
              contact: result?.contact ?? "",
              noted: gap.noted ?? 0,
              signed: gap.signed,
              days: notesIn(vault().get("diary") ?? [], month())
                .filter((x) => x.network === gap.network)
                .reverse()
                .map((x) => `${fmtDate(x.day, "day")}, ${timesOf(x)}: ${t("diary.hours", { hours: hoursOf(x.end - x.start) })}`),
            },
    };
  }

  function renderLetters() {
    if (notice() === null) {
      $("letter-h").textContent = t("empty.notice.title");
      clear($("letter-body")).append(h("p", null, link("today", t("empty.notice.go"), "btn primary")));
      return;
    }
    const facts = letterFacts();
    const list = clear($("letters"));
    list.append(
      h(
        "ul",
        { class: "letter-list" },
        ...LETTERS.map((kind) => {
          const blocked = letterBlocked(kind, facts);
          return h("li", { "data-letter": kind }, h("h2", { text: t(`letters.${kind}`) }), h("p", { text: t(`letters.${kind}.when`) }), blocked === null ? link(`letter/${kind}`, t("letters.write"), "btn") : h("p", { class: "quiet", text: t(`letters.blocked.${blocked}`) }));
        }),
      ),
    );
    const kind = LETTERS.includes(letterKind) ? letterKind : LETTERS[0];
    const body = clear($("letter-body"));
    $("letter-h").textContent = t(`letters.${kind}`);
    const blocked = letterBlocked(kind, facts);
    if (blocked !== null) {
      body.append(h("p", { class: "msg", text: t(`letters.blocked.${blocked}`) }), h("p", null, link(blocked === "name" ? "today" : blocked === "mismatch" ? "diary" : "statements", t(blocked === "name" ? "notice.change" : blocked === "mismatch" ? "diary.title" : "statements.ask"), "btn")));
      return;
    }
    const letter = writeLetter(kind, facts, t);
    const print = h("button", { type: "button", class: "btn primary", text: t("letters.print") });
    print.addEventListener("click", () => window.print());
    body.append(
      h(
        "article",
        { class: "paper letter", "aria-labelledby": "letter-h" },
        h("p", { text: facts.today }),
        h("p", { class: "address", text: letter.to }),
        h("p", null, h("strong", { text: letter.about }), ...(kind === "correction" ? [] : [h("br", null), t("letter.case", { case: facts.caseRef })])),
        ...letter.body.map((text) => h("p", { text })),
        letter.items.length > 0 ? h("ul", null, ...letter.items.map((text) => h("li", { text }))) : null,
        ...letter.after.map((text) => h("p", { text })),
        h("p", { class: "sign-line", text: t("letter.sign") }),
        h("p", { text: facts.name }),
      ),
      h("div", { class: "actions no-print" }, print),
    );
  }

  // -------------------------------------------------------------------------------------------- data

  function renderHistory() {
    const list = [...(vault().get("history") ?? [])].reverse();
    const host = clear($("history"));
    if (list.length === 0) {
      host.append(h("p", { class: "quiet", text: t("history.empty") }));
      return;
    }
    const when = new Intl.DateTimeFormat(locale(), { dateStyle: "medium", timeStyle: "short" });
    host.append(h("ol", { class: "history" }, ...list.map((e) => h("li", null, h("span", { text: S.i18n.has(`history.${e.kind}`) ? t(`history.${e.kind}`, { org: String(e.org ?? "") }) : "" }), " ", h("time", { class: "quiet", datetime: e.at, text: when.format(new Date(e.at)) })))));
  }

  async function saveBackup() {
    const input = $("backup-pass");
    const msg = $("backup-msg");
    if (input.value.length < MIN_PASSPHRASE) {
      input.setAttribute("aria-invalid", "true");
      ctx.showMsg(msg, t("backup.err.short"));
      input.focus();
      return;
    }
    input.removeAttribute("aria-invalid");
    await log("backup");
    saveFile("hours-wallet-backup.json", "application/json", await makeBackup(vault().exportAll(), input.value));
    input.value = "";
    ctx.showMsg(msg, t("backup.saved"), true);
    renderHistory();
  }

  async function openFile() {
    const file = $("restore-file").files?.[0];
    const msg = $("restore-msg");
    if (file === undefined) {
      ctx.showMsg(msg, t("restore.err.file"));
      return;
    }
    const opened = await openBackup(await file.text(), $("restore-pass").value);
    if (!opened.ok) {
      ctx.showMsg(msg, t(`restore.err.${opened.reason}`));
      return;
    }
    msg.hidden = true;
    const { record } = opened;
    const host = clear($("restore-confirm"));
    const yes = h("button", { type: "button", class: "btn danger", id: "restore-yes", text: t("restore.yes") });
    const no = h("button", { type: "button", class: "btn", text: t("restore.no") });
    const title = h("p", { tabindex: "-1", text: t("restore.confirm", { statements: record.statements?.length ?? 0, shifts: record.diary?.length ?? 0 }) });
    no.addEventListener("click", () => {
      clear(host);
      $("restore-file").focus();
    });
    yes.addEventListener("click", () =>
      ctx.once("restore", async () => {
        await vault().replaceAll(record);
        await S.wallet.syncFromVault();
        $("restore-form").reset();
        clear(host);
        S.i18n.setLang(vault().get("lang") ?? S.i18n.lang);
        await log("restore");
        $("legal-name").value = vault().get("legal_name") ?? "";
        ctx.ui.langChanged = true;
        ctx.ui.applyStatic();
        await ctx.refresh(true);
        ctx.showMsg(msg, t("restore.done"), true);
      }, msg),
    );
    host.append(h("div", { class: "consent", role: "group" }, title, h("div", { class: "actions" }, yes, no)));
    focusTo(title);
  }

  // -------------------------------------------------------------------------------------------- all

  return {
    log,
    render() {
      for (const el of document.querySelectorAll(".needs-notice")) {
        /** @type {HTMLElement} */ (el).hidden = notice() !== null;
      }
      for (const el of document.querySelectorAll(".with-notice")) {
        /** @type {HTMLElement} */ (el).hidden = notice() === null;
      }
      renderToday();
      renderStatement();
      renderDiary();
      renderCheck();
      renderReport();
      renderLetters();
      renderHistory();
    },
    enter({ view, id }) {
      if (view === "statement") {
        statementId = id;
        renderStatement();
      } else if (view === "letter") {
        letterKind = id;
        renderLetters();
      }
    },
    wire() {
      $("diary-form").addEventListener("submit", (/** @type {Event} */ event) => {
        event.preventDefault();
        ctx.once("diary", async () => {
          const msg = $("diary-msg");
          const wrong = await addShift({ day: $("d-day").value, network: $("d-place").value, start: $("d-start").value, end: $("d-end").value });
          if (wrong !== null) {
            ctx.showMsg(msg, t(`diary.err.${wrong}`));
            $({ place: "d-place", day: "d-day", future: "d-day", overlap: "d-start", time: "d-start", order: "d-end", full: "d-day" }[wrong] ?? "d-day").focus();
            return;
          }
          msg.hidden = true;
          ctx.render();
          ctx.announce(t("diary.saved"));
        }, $("diary-msg"));
      });
      $("diary-sample").addEventListener("click", () =>
        ctx.once("diary", async () => {
          for (const [network, days, start, end] of DEMO.shifts) {
            for (const day of days) {
              await addShift({ day: `${month()}-${day}`, network, start, end });
            }
          }
          ctx.render();
          focusTo($("compare-h"));
        }, $("diary-msg")),
      );
      $("sent-form").addEventListener("submit", (/** @type {Event} */ event) => {
        event.preventDefault();
        ctx.once("sent", async () => {
          const on = $("sent-on").value;
          if (!/^\d{4}-\d{2}-\d{2}$/.test(on) || on > today()) {
            ctx.showMsg($("sent-msg"), t("sent.err.on"));
            $("sent-on").focus();
            return;
          }
          $("sent-msg").hidden = true;
          await vault().set("sent", { how: $("sent-how").value, on, reference: $("sent-ref").value.trim().slice(0, 60) });
          await log("sent");
          ui.editingSent = false;
          ctx.render();
          focusTo($("sent-h"));
        }, $("sent-msg"));
      });
      $("backup-form").addEventListener("submit", (/** @type {Event} */ event) => {
        event.preventDefault();
        ctx.once("backup", saveBackup, $("backup-msg"));
      });
      $("restore-form").addEventListener("submit", (/** @type {Event} */ event) => {
        event.preventDefault();
        ctx.once("restore", openFile, $("restore-msg"));
      });
    },
  };
}
