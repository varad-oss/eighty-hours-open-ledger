// The page. It calls the wallet's methods (the same ones the assistant's site actions call), draws the
// answers and moves focus. It decides nothing: every number, check and verdict comes from wallet.js.
// All text goes in with textContent (see ui/dom.js); the page never builds markup from text.

import { getSession } from "../session.js";
import { clear, focusTo, h } from "./dom.js";
import { drawArcs, ARC_CLASSES } from "./ring.js";
import { qrSvg } from "./qr.js";
import { DEMO, FORM_TAGS, STEP_COUNT } from "./model.js";
import { clearRuntimeKeys } from "./forget.js";
import { consentFacts } from "../consent.js";
import { waitWords } from "../i18n.js";
import { askReadiness, questionEngine } from "../pantry-check.js";
import { netlog } from "../netlog.js";

/** @type {import("../session.js").Session} */
let S;
/** @type {{ [k: string]: any }} */
const ui = { results: [], evaluation: null, form: null, working: false, seq: 0, receiptError: "", ready: new Map() };

/** Where the member's deletion left a note for the reloaded page. */
const DELETED_FLAG = "hw-deleted";

/** Handlers that are running, by name: a second click on the same button while one runs does nothing. */
const running = new Set();

/** @param {string} id @returns {any} The element with that id (the page's own markup always has it). */
const $ = (id) => document.getElementById(id);

/** @param {string} key @param {Record<string, string | number>} [p] @returns {string} A string in the current language. */
const t = (key, p) => S.i18n.t(key, p);

/**
 * @param {string} iso - A YYYY-MM-DD date.
 * @param {"month" | "day"} kind - Month and year, or the full date.
 * @returns {string} The date in the current language (UTC, so the day never shifts).
 */
function fmtDate(iso, kind) {
  const d = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(d.getTime())) {
    return iso;
  }
  const opts = kind === "month" ? { month: "long", year: "numeric" } : { month: "long", day: "numeric", year: "numeric" };
  return new Intl.DateTimeFormat(S.i18n.lang === "es" ? "es-US" : "en-US", { ...opts, timeZone: "UTC" }).format(d);
}

/** @returns {string} The month the notice names, or "". */
const monthText = () => {
  const n = S.wallet.noticeSummary();
  return n ? fmtDate(n.period.start, "month") : "";
};

/**
 * Say something to screen readers, politely, in the page's live region.
 *
 * @param {string} text - The sentence.
 */
function announce(text) {
  const live = $("live");
  live.textContent = "";
  // A change of text is what a screen reader hears, so clear first and set on the next turn.
  setTimeout(() => {
    live.textContent = text;
  }, 50);
}

/**
 * Run a button's handler once at a time. A second click while it runs is ignored (so one request is sent), and a failure
 * (a save that did not work, a vault that was closed) is said in words, never silently.
 *
 * @param {string} name - The handler's name.
 * @param {() => Promise<void>} work - What to do.
 * @param {HTMLElement | null} [where] - A message element for a failure.
 * @returns {Promise<void>}
 */
async function once(name, work, where = null) {
  if (running.has(name)) {
    return;
  }
  running.add(name);
  try {
    await work();
    // Tell the member's other tabs of this site, so they do not keep (or overwrite with) an old picture.
    S.channel?.postMessage({ type: "changed" });
  } catch (error) {
    console.error("Hours Wallet: an action failed", error);
    setBusy(false);
    if (where !== null) {
      showMsg(where, t("error.save"));
    }
    announce(t("error.save"));
  } finally {
    running.delete(name);
  }
}

// ------------------------------------------------------------------------------------------ static text

/** Put the current language's words on every element that asks for them. */
function applyStatic() {
  document.documentElement.lang = S.i18n.lang;
  for (const el of document.querySelectorAll("[data-i18n]")) {
    el.textContent = t(el.getAttribute("data-i18n") ?? "");
  }
  for (const el of document.querySelectorAll("[data-i18n-placeholder]")) {
    el.setAttribute("placeholder", t(el.getAttribute("data-i18n-placeholder") ?? ""));
  }
  document.title = t("page.title");
  for (const btn of document.querySelectorAll(".lang-btn")) {
    btn.setAttribute("aria-pressed", String(btn.getAttribute("data-lang") === S.i18n.lang));
  }
}

// ------------------------------------------------------------------------------------------ consent card

/**
 * Show a card that says exactly what is sent where, and wait for the member's answer. Nothing is sent before Send.
 *
 * @param {HTMLElement} host - Where to put the card.
 * @param {{ to: string, sends: string, never: string }} what - The destination and the two lists.
 * @param {"state" | "exemption" | "issuer" | "receipt"} kind - Which request, for the proof page's list.
 * @returns {Promise<boolean>} True when the member pressed Send.
 */
function askConsent(host, what, kind) {
  return new Promise((resolve) => {
    const record = netlog().ask({ kind, who: "page", to: what.to });
    const titleId = `consent-title-${Math.random().toString(36).slice(2, 8)}`;
    const done = (/** @type {boolean} */ yes) => {
      record(yes ? "yes" : "no");
      clear(host);
      resolve(yes);
    };
    const title = h("h3", { id: titleId, tabindex: "-1", text: t("consent.title") });
    const send = h("button", { type: "button", class: "btn primary", text: t("consent.send") });
    const cancel = h("button", { type: "button", class: "btn", text: t("consent.cancel") });
    send.addEventListener("click", () => done(true));
    cancel.addEventListener("click", () => done(false));
    const card = h(
      "div",
      { class: "consent", role: "group", "aria-labelledby": titleId },
      title,
      h("dl", null, h("dt", { text: t("consent.to") }), h("dd", { text: what.to }), h("dt", { text: t("consent.sends") }), h("dd", { text: what.sends }), h("dt", { text: t("consent.never") }), h("dd", { text: what.never })),
      h("div", { class: "actions" }, send, cancel),
    );
    card.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        done(false);
      }
    });
    clear(host).append(card);
    focusTo(title);
  });
}

/** @param {string} origin An origin. @returns {string} Its host, for a card. */
const hostOf = (origin) => origin.replace(/^https?:\/\//, "");

// ------------------------------------------------------------------------------------------ rendering

/** Work out which steps are done and which is current. */
function progress() {
  const notice = S.wallet.noticeSummary();
  const consents = S.wallet.vault.get("consents") ?? {};
  const statements = S.wallet.statements();
  const anyCounted = ui.results.some((/** @type {any} */ r) => r.counted);
  // The requirement is met by hours or by an exemption: only then is step 4 done. A refused statement, or 52 of 80 hours, leaves it open.
  const met = ui.evaluation?.ok === true && (ui.evaluation.evaluation.met === true || ui.evaluation.evaluation.exemption.applies === true);
  const done = [notice !== null, S.wallet.stateRecords() !== null || consents.state_skipped === true, typeof consents.exemption === "string", met, ui.form !== null];
  const visible = [true, done[0], done[0] && done[1], done[0] && done[1] && done[2], done[0] && done[1] && done[2] && (anyCounted || met)];
  // A step is current when it is the first one not done among the visible ones.
  let current = visible.findIndex((v, i) => v && !done[i]);
  if (current === -1) {
    current = STEP_COUNT - 1;
  }
  return { done, visible, current };
}

/** Redraw everything that depends on the wallet's state. */
function render() {
  const p = progress();
  const stepIds = ["step-notice", "step-state", "step-exemption", "step-gap", "step-form"];
  stepIds.forEach((id, i) => {
    const el = $(id);
    el.hidden = !p.visible[i];
    el.classList.toggle("is-done", p.done[i]);
    el.classList.toggle("is-current", i === p.current);
  });
  document.querySelectorAll(".progress .seg").forEach((seg, i) => {
    seg.classList.toggle("on", p.done[i] || i === p.current);
    seg.classList.toggle("now", i === p.current);
  });
  const names = ["steps.notice", "steps.state", "steps.exemption", "steps.gap", "steps.form"];
  $("progress-text").textContent = `${p.current + 1} / ${STEP_COUNT}: ${t(names[p.current])}`;
  renderRules();
  renderNotice();
  renderState();
  renderExemption();
  renderGap();
  renderHero();
  renderForm();
  renderReceipt();
  const banner = $("storage-banner");
  banner.hidden = S.wallet.vault.persistent;
  banner.textContent = S.wallet.vault.persistent ? "" : t("storage.memory");
}

/** The hero: title, ring and status. */
function renderHero() {
  const n = S.wallet.noticeSummary();
  const ev = ui.evaluation;
  const required = S.wallet.rulesStatus().requirement ?? 80;
  const counted = ui.results.filter((/** @type {any} */ r) => r.counted && r.kind === "hours");
  const hours = counted.reduce((sum, r) => sum + r.hours, 0);
  const exempt = ev?.ok === true && ev.evaluation.exemption.applies;
  const met = ev?.ok === true && ev.evaluation.met;
  let title = t("hero.title.start");
  let status = t("hero.status.start");
  if (n !== null) {
    title = t("hero.title.notice", { month: monthText() });
    status = t("hero.status.hours", { hours, required, short: Math.max(required - hours, 0) });
    if (exempt) {
      title = t("hero.title.exempt", { month: monthText() });
      status = t("hero.status.exempt");
    } else if (met) {
      title = t("hero.title.met", { month: monthText() });
      status = t("hero.status.met", { hours, required });
    }
  }
  $("hero-title").textContent = title;
  $("hero-lead").hidden = n !== null;
  $("hero-status").textContent = status;
  $("ring-num").textContent = String(hours);
  $("ring-unit").textContent = t("ring.unit", { required });
  $("ring-label").textContent = t("ring.label", { hours, required });
  $("ring").classList.toggle("is-met", met || exempt);
  drawArcs($("ring-arcs"), counted, required);
  const legend = clear($("ring-legend"));
  if (counted.length === 0) {
    legend.append(h("li", { class: "quiet", text: t("ring.legend.none") }));
  }
  counted.forEach((r, i) => {
    legend.append(h("li", null, h("span", { class: `swatch ${ARC_CLASSES[i % ARC_CLASSES.length]}`, "aria-hidden": "true" }), t("ring.legend.item", { name: r.name ?? r.host, hours: r.hours })));
  });
}

/** @type {((answer: "yes") => void) | null} Records the answer to the changed-rules question, once it is shown. */
let rulesAsked = null;

/** The rules banner: changed rules need the member's yes. */
function renderRules() {
  const status = S.wallet.rulesStatus();
  const banner = clear($("rules-banner"));
  banner.hidden = !(status.loaded && status.changed);
  if (status.loaded && status.changed) {
    const accept = h("button", { type: "button", class: "btn primary", text: t("rules.changed.accept") });
    rulesAsked ??= netlog().ask({ kind: "rules", who: "page" });
    accept.addEventListener("click", async () => {
      rulesAsked?.("yes");
      rulesAsked = null;
      await S.wallet.acceptRules();
      await refresh(true);
    });
    banner.append(h("div", { class: "alert", role: "alert" }, h("h2", { text: t("rules.changed.title") }), h("p", { text: t("rules.changed.body") }), accept));
  }
  const line = $("rules-line");
  if (status.loaded) {
    line.textContent = `${t("rules.title")}: ${t("rules.line", { name: status.name ?? "", version: status.version ?? "", hash: (status.hash ?? "").slice(0, 12) })}${status.firstLoad ? ` ${t("rules.pinned")}` : ""}`;
  } else {
    line.textContent = S.wallet.noticeSummary() ? t("rules.unavailable") : "";
  }
}

/** Step 1's result. */
function renderNotice() {
  const n = S.wallet.noticeSummary();
  const facts = $("notice-facts");
  facts.hidden = n === null;
  clear(facts);
  $("notice-form").hidden = n !== null && ui.editingNotice !== true;
  if (n === null) {
    return;
  }
  const required = S.wallet.rulesStatus().requirement ?? 80;
  const change = h("button", { type: "button", class: "btn", id: "notice-change", text: t("notice.change") });
  change.addEventListener("click", () => {
    ui.editingNotice = true;
    render();
    focusTo($("notice-text"));
  });
  facts.append(
    h(
      "dl",
      { class: "facts" },
      h("dt", { text: t("notice.facts.program") }),
      h("dd", { text: t(`program.${n.program}`) }),
      h("dt", { text: t("notice.facts.month") }),
      h("dd", { text: monthText() }),
      h("dt", { text: t("notice.facts.deadline") }),
      h("dd", { text: fmtDate(n.deadline, "day") }),
      h("dt", { text: t("notice.facts.case") }),
      h("dd", { text: n.case_ref }),
    ),
    ...(S.wallet.isDemoNotice() ? [h("p", { class: "quiet", id: "notice-demo-date", text: t("notice.demo_date") })] : []),
    h("div", { class: "two" }, h("div", null, h("h3", { text: t("notice.asks.title") }), h("p", { text: t("notice.asks.body", { required, month: monthText() }) })), h("div", null, h("h3", { text: t("notice.nothing.title") }), h("p", { text: t("notice.nothing.body", { deadline: fmtDate(n.deadline, "day") }) }))),
    ...(n.program === "snap" ? [h("p", { class: "msg", text: t("notice.snap") })] : []),
    h("div", { class: "actions" }, change),
  );
}

/** Step 2's result. */
function renderState() {
  const rec = S.wallet.stateRecords();
  const consents = S.wallet.vault.get("consents") ?? {};
  const res = clear($("state-result"));
  const asked = rec !== null;
  $("state-actions").hidden = asked || consents.state_skipped === true;
  res.hidden = !asked && consents.state_skipped !== true;
  if (asked) {
    res.append(
      h("h3", { text: t("state.result.title") }),
      h(
        "dl",
        { class: "facts" },
        h("dt", { text: t("state.income") }),
        h("dd", { text: rec.income_monthly === null || rec.income_monthly === 0 ? t("state.income.none") : `$${rec.income_monthly}` }),
        h("dt", { text: t("state.exemption") }),
        h("dd", { text: rec.exemption_on_file === null ? t("state.exemption.none") : categoryName(rec.exemption_on_file) }),
      ),
      h("p", { class: "quiet", text: t("state.simulated") }),
    );
  } else if (consents.state_skipped === true) {
    res.append(h("p", { class: "quiet", text: t("state.skipped") }));
  }
}

/** @param {string} category A category id. @returns {string} Its plain name. */
function categoryName(category) {
  return S.i18n.has(`exemption.cat.${category}`) ? t(`exemption.cat.${category}`) : t("exemption.cat.unknown");
}

/** Step 3. */
function renderExemption() {
  const consents = S.wallet.vault.get("consents") ?? {};
  const clinic = S.wallet.issuers().find((i) => i.kind === "exemption");
  const done = typeof consents.exemption === "string";
  $("exemption-form").hidden = done || clinic === undefined;
  $("ex-ask").textContent = t("exemption.ask", { org: clinic?.name ?? "" });
  const res = clear($("ex-result"));
  res.hidden = !done;
  if (done) {
    const saved = S.wallet.statements().find((s) => s.bundle?.attestation?.kind === "exemption");
    const result = ui.results.find((/** @type {any} */ r) => r.kind === "exemption" && r.counted);
    if (result) {
      res.append(h("p", { class: "ok-line", text: t("exemption.confirmed", { org: result.name ?? result.host, category: categoryName(result.category), until: saved?.bundle?.attestation?.valid_until ?? "" }) }));
    } else if (consents.exemption === "skipped") {
      res.append(h("p", { class: "quiet", text: t("exemption.skipped") }));
    } else {
      res.append(h("p", { text: t("exemption.not_found", { org: clinic?.name ?? "", month: monthText() }) }));
    }
  }
}

/** Step 4: the pantry forms, the need line and the cards. */
function renderGap() {
  const n = S.wallet.noticeSummary();
  const required = S.wallet.rulesStatus().requirement ?? 80;
  const hours = ui.results.filter((/** @type {any} */ r) => r.counted && r.kind === "hours").reduce((sum, r) => sum + r.hours, 0);
  const ev = ui.evaluation;
  let need = t("gap.need", { required, month: monthText(), hours });
  if (ev?.ok === true && ev.evaluation.exemption.applies) {
    need = t("gap.need.exempt", { month: monthText() });
  } else if (ev?.ok === true && ev.evaluation.met) {
    need = t("gap.need.met", { hours, month: monthText() });
  }
  $("gap-need").textContent = n === null ? "" : need;
  buildPantryForms();
  renderCards();
}

/** Make one request form for each organization that gives hours, from Juniper's list. Typed values survive a redraw. */
function buildPantryForms() {
  const host = $("pantries");
  const orgs = S.wallet.issuers().filter((i) => i.kind === "hours");
  const key = `${S.i18n.lang}|${monthText()}|${orgs.map((o) => o.network).join()}`;
  if (host.dataset.key === key) {
    return;
  }
  const typed = Object.fromEntries([...host.querySelectorAll("input")].map((i) => [i.id, i.value]));
  host.dataset.key = key;
  clear(host);
  for (const org of orgs) {
    const idInput = h("input", { id: `id-${org.network}`, type: "text", autocomplete: "off", autocapitalize: "none", spellcheck: "false", maxlength: 64 });
    const codeInput = h("input", { id: `code-${org.network}`, type: "text", inputmode: "numeric", autocomplete: "one-time-code", maxlength: 32 });
    const held = S.typed.get(org.network);
    idInput.value = typed[idInput.id] ?? held?.id ?? "";
    codeInput.value = typed[codeInput.id] ?? held?.code ?? "";
    // What is typed is held in memory (never saved), so the assistant can use it when the member asks it to.
    const remember = () => S.typed.set(org.network, { id: idInput.value.trim(), code: codeInput.value.trim() });
    idInput.addEventListener("input", remember);
    codeInput.addEventListener("input", remember);
    const ask = h("button", { type: "button", class: "btn primary", text: t("gap.ask", { org: org.name }) });
    const ready = h("button", { type: "button", class: "btn", id: `ready-${org.network}`, text: t("gap.ready.ask", { month: monthText() }) });
    ready.addEventListener("click", () => once(`ready-${org.network}`, () => askIfReady(org), $("gap-msg")));
    ask.addEventListener("click", () => once(`ask-${org.network}`, () => askPantry(org, idInput.value.trim(), codeInput.value.trim()), $("gap-msg")));
    host.append(
      h(
        "fieldset",
        { class: "pantry", "data-network": org.network },
        h("legend", { text: org.name }),
        h("div", { class: "pair" }, h("div", { class: "field" }, h("label", { for: idInput.id, text: t("gap.volunteer_id") }), idInput), h("div", { class: "field" }, h("label", { for: codeInput.id, text: t("gap.code") }), codeInput)),
        h("div", { class: "actions" }, ask, ready),
        h("div", { id: `ready-consent-${org.network}` }),
        h("div", { id: `ready-out-${org.network}`, class: "ready" }),
      ),
    );
    renderReady(org);
  }
}

/**
 * What an organization's assistant and its records said about the month, and the trail. The verdict lines come from the
 * records; the assistant's own words are shown apart, as its words.
 *
 * @param {{ network: string, name: string }} org - The organization.
 */
function renderReady(org) {
  const out = $(`ready-out-${org.network}`);
  const got = ui.ready.get(org.network);
  if (!out) {
    return;
  }
  clear(out);
  if (got === undefined || got.month !== noticeMonth()) {
    return;
  }
  const { result, trail } = got;
  const monthOf = (/** @type {string} */ m) => fmtDate(`${m}-01`, "month");
  const base = { org: org.name, month: monthOf(got.month) };
  if (result === null) {
    out.append(h("p", { class: "quiet", text: t("gap.ready.waiting", { org: org.name }) }));
  } else if (result.records !== null) {
    const { posted, next, coordinator } = result.records;
    out.append(h("p", { class: posted ? "ok-line" : "msg", text: t(posted ? "gap.ready.yes" : "gap.ready.no", { ...base, ...coordinator }) }));
    if (next !== null) {
      out.append(h("p", { class: next.posted ? "ok-line" : "msg", text: t(next.posted ? "gap.ready.next.yes" : "gap.ready.next.no", { month: monthOf(next.month), ...coordinator }) }));
    }
    out.append(h("p", { class: "hint", text: t("gap.ready.source") }));
  } else {
    out.append(h("p", { class: "msg", text: t(result.ok ? "gap.ready.unchecked" : "gap.ready.failed", base) }));
  }
  if (result !== null && result.words !== "") {
    out.append(h("div", { class: "said" }, h("p", { class: "hint", text: t("gap.ready.said") }), h("blockquote", { text: result.words })));
  }
  if (trail.length > 0) {
    out.append(
      h("p", { class: "trail-title", text: t("gap.ready.trail") }),
      h(
        "ol",
        { class: "trail" },
        ...trail.map((/** @type {any} */ s) => h("li", null, h("span", { text: t(`gap.ready.step.${s.step}`, { host: s.host ?? "", agent: s.agent ?? "", tool: s.tool ?? "", month: s.month ? monthOf(s.month) : "", calls: s.calls ?? 0 }) }), " ", h("span", { class: "when", text: `${(s.ms / 1000).toFixed(1)} s` }))),
      ),
    );
  }
}

/** @returns {string} The notice's month as YYYY-MM, or "". */
const noticeMonth = () => S.wallet.noticeSummary()?.period.start.slice(0, 7) ?? "";

/**
 * Ask an organization's own published assistant whether the notice's month is ready to be signed.
 *
 * @param {{ origin: string, network: string, name: string }} org - The organization from Juniper's list.
 */
async function askIfReady(org) {
  const month = noticeMonth();
  const yes = await askConsent($(`ready-consent-${org.network}`), consentFacts("readiness", { wallet: S.wallet, i18n: S.i18n, origin: org.origin }), "readiness");
  focusTo($(`ready-${org.network}`));
  if (!yes) {
    announce(t("status.cancelled"));
    return;
  }
  const show = (/** @type {any} */ result, /** @type {any[]} */ trail) => {
    ui.ready.set(org.network, { month, result, trail });
    renderReady(org);
  };
  show(null, []);
  announce(t("gap.ready.waiting", { org: org.name }));
  /** @type {any} */
  let result = { ok: false, records: null, words: "", trail: [] };
  try {
    const engine = await questionEngine(/** @type {any} */ (window).__nsweb?.engine ?? null, new URL("../", import.meta.url).href);
    result = await askReadiness({ engine, org, month, lang: S.i18n.lang, onStep: (trail) => show(null, trail) });
  } catch (error) {
    console.error("Hours Wallet: the question could not be asked", error);
  }
  show(result, result.trail);
  announce($(`ready-out-${org.network}`)?.firstElementChild?.textContent ?? "");
}

/** The statement cards. */
function renderCards() {
  const list = clear($("cards"));
  $("gap-empty").hidden = ui.results.length > 0;
  for (const r of ui.results) {
    list.append(card(r));
  }
}

/** How each row status looks on a card: its class, its mark and the words for the tick and for the list of checks. */
const LOOKS = Object.freeze({
  passed: { class: "ok", mark: "✓", tick: "card.tick.ok", check: "card.check.ok" },
  failed: { class: "bad", mark: "✕", tick: "card.tick.bad", check: "card.check.bad" },
  not_checked: { class: "nochk", mark: "–", tick: "card.tick.not_checked", check: "card.check.not_checked" },
  replaced: { class: "amber", mark: "!", tick: "card.tick.replaced", check: "card.check.replaced" },
  not_run: { class: "nochk", mark: "–", tick: "card.tick.not_run", check: "card.check.not_run" },
});

/**
 * @param {any} r - One verification result.
 * @returns {HTMLElement} Its card.
 */
function card(r) {
  const rows = S.i18n.rows(r);
  const failedRows = rows.filter((row) => row.status === "failed");
  const byId = Object.fromEntries(rows.map((row) => [row.id, row.status]));
  const tick = (/** @type {string} */ key, /** @type {import("../i18n.js").RowStatus | undefined} */ status) => {
    const look = LOOKS[status ?? "not_checked"];
    return h("li", { class: `tick ${look.class}` }, h("span", { class: "tick-mark", "aria-hidden": "true", text: look.mark }), h("span", null, `${t(key)}: `, h("strong", { text: t(look.tick) })));
  };
  const known = r.name !== null;
  const chip = t(`card.${r.state}`);
  const title = known ? r.name : t("card.unknown_org");
  const remove = h("button", { type: "button", class: "btn quiet-btn", "aria-label": `${t("card.remove")}: ${title}`, text: t("card.remove") });
  remove.addEventListener("click", () =>
    once("remove", async () => {
      await S.wallet.removeStatement(r.nonce);
      S.typed.clearAll();
      await refresh(true);
      focusTo($("gap-h"));
    }, $("gap-msg")),
  );
  const why = [];
  // For these three, one plain sentence comes first and says why the hours do not count.
  const lead = r.state === "not_recognized" || r.state === "superseded" || r.state === "held" ? t(`card.why.${r.state}`) : "";
  if (r.state === "not_recognized") {
    why.push(h("li", { text: lead }));
  }
  if (r.state === "failed" || r.state === "unchecked" || r.state === "not_recognized") {
    for (const row of failedRows.filter((x) => x.id !== "subject_binding")) {
      why.push(h("li", null, h("strong", { text: `${row.label}. ` }), row.notes[0] ?? ""));
    }
    if (r.state === "unchecked") {
      why.push(h("li", { text: t("card.why.unchecked") }));
    }
  } else if (r.state === "unmatched") {
    why.push(h("li", { text: t("card.why.unmatched") }));
  } else if (r.state === "wrong_month") {
    why.push(h("li", { text: t("card.why.wrong_month") }));
  }
  const details = h(
    "details",
    { class: "checks" },
    h("summary", { text: t("card.details") }),
    h(
      "ul",
      null,
      ...rows.map((row) => {
        const look = LOOKS[row.status];
        return h(
          "li",
          { class: look.class, "data-check": row.id, "data-status": row.status },
          h("span", { class: "tick-mark", "aria-hidden": "true", text: look.mark }),
          h("span", null, h("strong", { text: row.label }), ` ${t(look.check)}`, ...row.notes.map((note) => h("span", { class: "note", text: note }))),
        );
      }),
    ),
  );
  const amount = r.kind === "exemption" ? t("card.exemption", { category: categoryName(r.category) }) : t("card.hours", { hours: r.hours });
  return h(
    "li",
    { class: `card is-${r.state}`, "data-state": r.state },
    h(
      "div",
      { class: "card-top" },
      h("div", null, h("h4", { text: title }), h("p", { class: "host", text: r.host })),
      h("p", { class: "amount", text: amount }),
    ),
    h("p", { class: `chip ${r.counted ? "ok" : "bad"}` }, h("span", { class: "tick-mark", "aria-hidden": "true", text: r.counted ? "✓" : r.state === "superseded" || r.state === "held" ? "!" : "✕" }), ` ${chip}`),
    ...(lead === "" ? [] : [h("p", { class: "lead-why", text: lead })]),
    h("p", { class: "meta", text: `${t("card.dates", { start: r.period.start, end: r.period.end })}. ${t(`card.source.${r.source}`)}.` }),
    h("ul", { class: "ticks" }, tick("card.tick.origin", known ? "passed" : "failed"), tick("card.tick.signature", byId.signature), tick("card.tick.log", byId.log_inclusion), tick("card.tick.binding", byId.binding)),
    why.length > 1 || (why.length === 1 && r.state !== "not_recognized") ? h("ul", { class: "why" }, ...(r.state === "not_recognized" ? why.slice(1) : why)) : null,
    details,
    h("div", { class: "actions" }, remove),
  );
}

/** Step 5's summary line and, when filled in, the form. */
function renderForm() {
  const ev = ui.evaluation;
  const required = S.wallet.rulesStatus().requirement ?? 80;
  const el = $("form-result");
  if (ev?.ok === true) {
    const hours = ev.evaluation.hours_total;
    el.textContent = ev.evaluation.exemption.applies ? t("form.result.exempt") : ev.evaluation.met ? t("form.result.met", { hours, required }) : t("form.result.short", { hours, required });
  } else {
    el.textContent = ev?.reason === "rules_changed" ? t("rules.changed.body") : ev?.reason === "rules_not_published" ? t("rules.not_published") : t("rules.unavailable");
  }
  $("form-fill").hidden = ui.form !== null;
  $("form-out").hidden = ui.form === null;
}

// ------------------------------------------------------------------------------------------ the form

/**
 * Show the state's filled-in form: its markup is parsed as an inert document, only plain tags are kept, and
 * nodes are copied across. Its own styles are not applied: this page styles it.
 *
 * @param {string} html - The filled form from the wallet.
 * @returns {DocumentFragment} The safe copy.
 */
function paperFrom(html) {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const out = document.createDocumentFragment();
  /** @param {Node} node @returns {Node | null} */
  const copy = (node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      return document.createTextNode(node.textContent ?? "");
    }
    if (!(node instanceof Element)) {
      return null;
    }
    const tag = node.tagName.toLowerCase();
    if (!FORM_TAGS.includes(tag)) {
      return null;
    }
    const el = document.createElement(tag === "h1" ? "h4" : tag);
    if (node.classList.contains("fiction")) {
      el.className = "fiction-note";
    }
    const span = node.getAttribute("colspan");
    if (span !== null && /^[1-9]$/.test(span)) {
      el.setAttribute("colspan", span);
    }
    for (const child of node.childNodes) {
      const c = copy(child);
      if (c) {
        el.append(c);
      }
    }
    return el;
  };
  for (const child of doc.body.childNodes) {
    const c = copy(child);
    if (c) {
      out.append(c);
    }
  }
  return out;
}

/** Fill in the form and show it with its codes. */
async function fillForm() {
  const msg = $("form-msg");
  setBusy(true);
  /** @type {any} */
  let result;
  try {
    const name = $("legal-name").value.trim();
    if (name !== "") {
      await S.wallet.vault.set("legal_name", name);
    }
    await S.wallet.verifyAll();
    result = await S.wallet.renderForm();
  } finally {
    setBusy(false);
  }
  if (!result.ok) {
    showMsg(msg, t(`form.error.${result.reason}`));
    if (result.reason === "needs_name") {
      showName();
    }
    return;
  }
  msg.hidden = true;
  showForm(result);
  announce(t("status.form"));
  focusTo($("paper-h"));
}

/**
 * Draw a form the wallet just made (from the button or from the assistant) and say that it is showing, so it may be sent.
 *
 * @param {any} result - The wallet's `renderForm` result.
 */
function showForm(result) {
  if (!S.wallet.formCurrent()) {
    return;
  }
  ui.form = { html: result.html, links: result.links, total: result.total };
  S.flags.formShownGen = S.wallet.generation();
  clear($("form-paper")).append(paperFrom(/** @type {string} */ (result.html)));
  const list = clear($("qr-list"));
  for (const link of /** @type {any[]} */ (result.links)) {
    const label = t("form.qr.label", { name: link.name });
    list.append(
      h(
        "li",
        null,
        qrSvg(link.url, label),
        h("p", { class: "qr-name", text: t("form.qr.item", { name: link.name, hours: link.hours }) }),
        h("details", { class: "no-print" }, h("summary", { text: t("form.qr.link") }), h("p", { class: "url", text: link.url }), h("a", { href: link.url, rel: "noopener noreferrer", target: "_blank", text: t("form.qr.link") })),
      ),
    );
  }
  ui.receiptError = "";
  render();
}

/** Make a name field visible again when the form needs it. */
function showName() {
  $("notice-form").hidden = false;
  focusTo($("legal-name"));
}

/** Download the filled form and the codes' links as one file. */
function downloadForm() {
  if (ui.form === null) {
    return;
  }
  const doc = new DOMParser().parseFromString(ui.form.html, "text/html");
  const list = doc.createElement("ul");
  for (const link of ui.form.links) {
    const li = doc.createElement("li");
    li.textContent = `${t("form.qr.item", { name: link.name, hours: link.hours })}: ${link.url}`;
    list.append(li);
  }
  const heading = doc.createElement("h2");
  heading.textContent = t("form.qr.title");
  doc.body.append(heading, list);
  const text = `<!DOCTYPE html>\n${new XMLSerializer().serializeToString(doc.documentElement)}`;
  const url = URL.createObjectURL(new Blob([text], { type: "text/html" }));
  const a = h("a", { href: url, download: "community-engagement-report.html" });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ------------------------------------------------------------------------------------------ actions

/**
 * @param {HTMLElement} el - A message element.
 * @param {string} text - The message.
 */
function showMsg(el, text) {
  el.textContent = text;
  el.hidden = false;
}

/** @param {boolean} on Mark the page busy while a request runs. */
function setBusy(on) {
  ui.working = on;
  document.body.toggleAttribute("aria-busy", on);
  document.body.classList.toggle("is-busy", on);
  // Really off: a disabled button cannot be pressed or activated from the keyboard, so nothing is sent twice.
  for (const button of document.querySelectorAll("main button, .lang-btn")) {
    // The chat keeps its own buttons: switching one off would drop focus, and a waiting consent card must be answerable.
    if (button.closest("#agent-app")) {
      continue;
    }
    if (on) {
      if (!button.disabled) {
        button.disabled = true;
        button.setAttribute("data-busy-off", "");
      }
    } else if (button.hasAttribute("data-busy-off")) {
      button.disabled = false;
      button.removeAttribute("data-busy-off");
    }
  }
}

/**
 * Check every statement again and redraw. With `force` false, the check runs only when the statements changed.
 *
 * @param {boolean} force - Check again now.
 */
async function refresh(force = false, depth = 0) {
  const seq = (ui.seq += 1);
  if (force || !S.flags.verified) {
    setBusy(true);
    try {
      const results = await S.wallet.verifyAll();
      if (seq !== ui.seq) {
        // A newer refresh started while this one waited: it will draw.
        return;
      }
      ui.results = results;
      S.flags.verified = true;
    } finally {
      setBusy(false);
    }
  }
  ui.evaluation = S.wallet.evaluateRules();
  if (ui.evaluation.reason === "needs_check" && depth < 3) {
    // Something changed between the check and now: check again for what the wallet holds now.
    return refresh(true, depth + 1);
  }
  if (ui.form !== null && !S.wallet.formCurrent()) {
    // The form was made for something that has since changed: it is no longer shown, and cannot be sent.
    ui.form = null;
    S.flags.formShownGen = -1;
  }
  render();
}

/** Read the notice in the box. */
async function readNotice() {
  const msg = $("notice-msg");
  const text = $("notice-text").value;
  const name = $("legal-name").value.trim();
  if (text.trim() === "" && ui.editingNotice === true && S.wallet.noticeSummary() !== null) {
    // Only the name changed.
    if (name !== "") {
      await S.wallet.vault.set("legal_name", name);
    }
    ui.editingNotice = false;
    msg.hidden = true;
    render();
    return;
  }
  const result = await S.wallet.readNotice(text);
  if (!result.ok) {
    const items = result.missing.map((m) => t(`notice.missing.${m}`)).join("; ");
    showMsg(msg, `${t("notice.missing.intro")} ${items}.`);
    return;
  }
  msg.hidden = true;
  ui.editingNotice = false;
  if (name !== "") {
    await S.wallet.vault.set("legal_name", name);
  }
  await refresh(true);
  announce(t("status.notice_read"));
  focusTo($("state-h"));
}

/** Use the sample notice. */
async function useSample() {
  const res = await fetch(new URL("../examples/sample-notice.txt", import.meta.url));
  $("notice-text").value = await res.text();
  if ($("legal-name").value.trim() === "") {
    $("legal-name").value = DEMO.name;
  }
  await readNotice();
}

/** Ask the state what it knows. */
async function askState() {
  const n = S.wallet.noticeSummary();
  if (n === null) {
    return;
  }
  const yes = await askConsent($("state-consent"), consentFacts("state", { wallet: S.wallet, i18n: S.i18n }), "state");
  if (!yes) {
    announce(t("status.cancelled"));
    focusTo($("state-ask"));
    return;
  }
  setBusy(true);
  const r = await S.wallet.fetchStateRecords();
  setBusy(false);
  if (!r.ok) {
    showMsg($("state-msg"), t(`state.error.${r.reason}`));
    return;
  }
  $("state-msg").hidden = true;
  await refresh();
  announce(t("status.state_done"));
  focusTo($("exemption-h"));
}

/** Skip step 2. */
async function skipState() {
  await S.wallet.vault.transaction((d) => {
    d.consents = { ...(d.consents ?? {}), state_skipped: true };
  });
  render();
  focusTo($("exemption-h"));
}

/**
 * @param {{ reason?: string, retryAfter?: number }} r - A refused request.
 * @param {string} org - The organization asked.
 * @returns {string} What happened, and for a wait how long.
 */
function refusalWords(r, org) {
  return t(`gap.error.${r.reason}`, { org, month: monthText(), wait: waitWords(S.i18n, r.retryAfter) });
}

/** Ask the clinic for an exemption statement. */
async function askClinic() {
  const clinic = S.wallet.issuers().find((i) => i.kind === "exemption");
  const id = $("ex-id").value.trim();
  const code = $("ex-code").value.trim();
  const msg = $("ex-msg");
  if (clinic === undefined) {
    return;
  }
  if (id === "" || code === "") {
    showMsg(msg, t("gap.error.needs_code"));
    return;
  }
  const yes = await askConsent($("ex-consent"), consentFacts("clinic", { wallet: S.wallet, i18n: S.i18n, origin: clinic.origin }), "exemption");
  if (!yes) {
    announce(t("status.cancelled"));
    focusTo($("ex-ask"));
    return;
  }
  setBusy(true);
  const r = await S.wallet.requestAttestation({ origin: clinic.origin, network: clinic.network, rosterId: id, code });
  setBusy(false);
  if (!r.ok && r.reason !== "no_record") {
    showMsg(msg, refusalWords(r, clinic.name));
    return;
  }
  msg.hidden = true;
  await S.wallet.vault.transaction((d) => {
    d.consents = { ...(d.consents ?? {}), exemption: "asked" };
  });
  $("ex-code").value = "";
  S.typed.clear(clinic.network);
  await refresh(true);
  announce(t("status.exemption_done"));
  focusTo($("gap-h"));
}

/** Skip step 3. */
async function skipExemption() {
  await S.wallet.vault.transaction((d) => {
    d.consents = { ...(d.consents ?? {}), exemption: "skipped" };
  });
  render();
  focusTo($("gap-h"));
}

/**
 * Ask a place where the member volunteers.
 *
 * @param {{ origin: string, network: string, name: string }} org - The organization from Juniper's list.
 * @param {string} id - The volunteer id typed.
 * @param {string} code - The coordinator's code typed.
 */
async function askPantry(org, id, code) {
  const msg = $("gap-msg");
  if (id === "" || code === "") {
    showMsg(msg, t("gap.error.needs_code"));
    return;
  }
  const yes = await askConsent($("gap-consent"), consentFacts("issuer", { wallet: S.wallet, i18n: S.i18n, origin: org.origin }), "issuer");
  if (!yes) {
    announce(t("status.cancelled"));
    return;
  }
  setBusy(true);
  const r = await S.wallet.requestAttestation({ origin: org.origin, network: org.network, rosterId: id, code });
  setBusy(false);
  if (!r.ok) {
    showMsg(msg, refusalWords(r, org.name));
    return;
  }
  showMsg(msg, r.added ? t("gap.got_it", { org: org.name }) : t("gap.duplicate"));
  S.typed.clear(org.network);
  const codeInput = $(`code-${org.network}`);
  if (codeInput) {
    codeInput.value = "";
  }
  await refresh(true);
  const required = S.wallet.rulesStatus().requirement ?? 80;
  announce(t("status.statement", { hours: ui.evaluation?.evaluation?.hours_total ?? 0, required }));
}

/** Check a pasted statement. @param {string} text What was pasted. */
async function addPasted(text) {
  const msg = $("paste-msg");
  const r = await S.wallet.addPasted(text);
  if (!r.ok) {
    showMsg(msg, t(`gap.paste.error.${r.reason}`));
    return;
  }
  showMsg(msg, r.added ? t("gap.paste.added") : t("gap.paste.duplicate"));
  $("paste-text").value = "";
  await refresh(true);
}

/** Load the counterfeit example into the box and check it. */
async function tryCounterfeit() {
  try {
    const res = await fetch(new URL("../examples/counterfeit-statement.json", import.meta.url));
    const text = await res.text();
    $("paste-text").value = text;
    await addPasted(text);
  } catch {
    showMsg($("paste-msg"), t("gap.paste.error.example"));
  }
}

/** Send the state a receipt request. */
async function sendReceipt() {
  if (ui.form === null || !S.formVisible()) {
    return;
  }
  // The same number the assistant's dialog shows: the fingerprints that will actually be sent.
  const count = S.wallet.receiptCount();
  const yes = await askConsent($("receipt-consent"), consentFacts("receipt", { wallet: S.wallet, i18n: S.i18n, count }), "receipt");
  if (!yes) {
    announce(t("status.cancelled"));
    return;
  }
  setBusy(true);
  /** @type {any} */
  let r;
  try {
    r = await S.wallet.submitVerification();
  } finally {
    setBusy(false);
  }
  ui.receiptError = r.ok ? "" : t(`form.error.${r.reason}`);
  render();
}

/** The receipt: shown only when it is for the form that is showing now. */
function renderReceipt() {
  const area = clear($("receipt"));
  const r = S.wallet.receipt();
  area.hidden = r === null && ui.receiptError === "";
  if (r === null) {
    if (ui.receiptError !== "") {
      area.append(h("p", { class: "msg", role: "alert", text: ui.receiptError }));
    }
    return;
  }
  area.append(
    h("h3", { text: t("form.receipt.title") }),
    h("dl", { class: "facts" }, h("dt", { text: t("form.receipt.id") }), h("dd", { text: r.receipt_id ?? "" }), h("dt", { text: t("form.receipt.at") }), h("dd", { text: r.received_at ?? "" }), h("dt", { text: t("form.receipt.count") }), h("dd", { text: String(r.attestation_count ?? 0) })),
    h("p", { class: r.signature_verified ? "ok-line" : "msg", text: r.signature_verified ? t("form.receipt.verified") : t("form.receipt.unverified") }),
    h("p", { class: "quiet", text: t("form.receipt.note") }),
  );
}

/** Delete everything this wallet keeps, and the runtime's saved keys. */
async function deleteAll() {
  const msg = $("delete-msg");
  setBusy(true);
  try {
    // Stops every request that is waiting, refuses later writes, deletes the database. Throws when it could not.
    await S.wallet.deleteEverything();
    clearRuntimeKeys();
    // The list of requests and answers goes too, and nothing that finishes late is added to it.
    netlog().seal();
    netlog().clear();
    S.typed.clearAll();
    S.channel?.postMessage({ type: "wipe" });
    sessionStorage.setItem(DELETED_FLAG, "1");
    // A reload clears the chat and any key held in memory. The reloaded page says it was deleted.
    location.reload();
  } catch (error) {
    console.error("Hours Wallet: deletion failed", error);
    setBusy(false);
    const why = /blocked/i.test(String(error?.message)) ? t("data.why.blocked") : t("data.why.refused");
    showMsg(msg, t("data.failed", { why }));
    msg.focus?.();
  }
}

/** Show the explanation for a proxy limit error. @param {string} code The proxy's error code. */
function showInference(code) {
  const banner = $("inference-banner");
  $("inference-text").textContent = t(`inference.${code}`);
  banner.hidden = false;
}

// ------------------------------------------------------------------------------------------ boot

/** Wire the page's controls. */
function wire() {
  $("notice-read").addEventListener("click", () => once("notice", readNotice, $("notice-msg")));
  $("notice-sample").addEventListener("click", () => once("notice", useSample, $("notice-msg")));
  $("state-ask").addEventListener("click", () => once("state", askState, $("state-msg")));
  $("state-skip").addEventListener("click", () => once("state-skip", skipState, $("state-msg")));
  const clinicTyped = () => {
    const clinic = S.wallet.issuers().find((i) => i.kind === "exemption");
    if (clinic !== undefined) {
      S.typed.set(clinic.network, { id: $("ex-id").value.trim(), code: $("ex-code").value.trim() });
    }
  };
  $("ex-id").addEventListener("input", clinicTyped);
  $("ex-code").addEventListener("input", clinicTyped);
  $("ex-demo").addEventListener("click", () => {
    $("ex-id").value = DEMO.clinic.id;
    $("ex-code").value = DEMO.clinic.code;
    clinicTyped();
  });
  $("ex-ask").addEventListener("click", () => once("clinic", askClinic, $("ex-msg")));
  $("ex-none").addEventListener("click", () => once("ex-none", skipExemption, $("ex-msg")));
  $("gap-demo").addEventListener("click", () => {
    for (const [network, v] of Object.entries(DEMO.pantries)) {
      const idInput = $(`id-${network}`);
      if (idInput) {
        idInput.value = v.id;
        $(`code-${network}`).value = v.code;
        idInput.dispatchEvent(new Event("input"));
      }
    }
  });
  $("paste-add").addEventListener("click", () => once("paste", () => addPasted($("paste-text").value), $("paste-msg")));
  $("paste-example").addEventListener("click", () => once("paste", tryCounterfeit, $("paste-msg")));
  $("form-fill").addEventListener("click", () => once("form", fillForm, $("form-msg")));
  $("form-print").addEventListener("click", () => window.print());
  $("form-download").addEventListener("click", downloadForm);
  $("form-submit").addEventListener("click", () => once("receipt", sendReceipt, $("form-msg")));
  /** @type {((answer: "no") => void) | null} */
  let deleteAsked = null;
  $("delete-start").addEventListener("click", () => {
    deleteAsked = netlog().ask({ kind: "delete", who: "page" });
    $("delete-confirm").hidden = false;
    $("delete-start").hidden = true;
    focusTo($("delete-confirm-text"));
  });
  $("delete-no").addEventListener("click", () => {
    deleteAsked?.("no");
    $("delete-confirm").hidden = true;
    $("delete-start").hidden = false;
    $("delete-start").focus();
  });
  $("delete-yes").addEventListener("click", () => once("delete", deleteAll, $("delete-msg")));
  $("inference-dismiss").addEventListener("click", () => {
    $("inference-banner").hidden = true;
  });
  $("skip-link").addEventListener("click", (event) => {
    // Move focus without touching the address bar's hash.
    event.preventDefault();
    focusTo($("wallet"));
  });
  for (const btn of document.querySelectorAll(".lang-btn")) {
    btn.addEventListener("click", async () => {
      S.i18n.setLang(btn.getAttribute("data-lang") ?? "en");
      applyStatic();
      await S.wallet.vault.set("lang", S.i18n.lang).catch(() => undefined);
      ui.langChanged = true;
      render();
    });
  }
  S.events.addEventListener("change", () => {
    S.flags.verified = false;
    refresh(true).catch((error) => console.error("Hours Wallet: refresh failed", error));
  });
  S.events.addEventListener("show-form", (event) => {
    // The assistant filled in the form: draw it here, so the member sees what would be sent.
    showForm(/** @type {CustomEvent} */ (event).detail);
    announce(t("status.form"));
  });
  S.events.addEventListener("code-used", (event) => {
    const input = $(`code-${/** @type {CustomEvent} */ (event).detail}`);
    if (input) {
      input.value = "";
    }
  });
  S.events.addEventListener("wiped", () => {
    // Another tab deleted the data. Start over from nothing.
    sessionStorage.setItem(DELETED_FLAG, "1");
    location.reload();
  });
  S.events.addEventListener("inference-error", (event) => showInference(/** @type {CustomEvent} */ (event).detail));
  // The page's first buttons start switched off, so a tap before this point is not lost without a word.
  for (const button of document.querySelectorAll("button[data-starting]")) {
    /** @type {HTMLButtonElement} */ (button).disabled = false;
    button.removeAttribute("data-starting");
  }
}

try {
  S = await getSession();
  applyStatic();
  wire();
  await refresh(true);
  if (sessionStorage.getItem(DELETED_FLAG) === "1") {
    sessionStorage.removeItem(DELETED_FLAG);
    showMsg($("delete-msg"), t("data.deleted"));
  }
  const saved = S.wallet.vault.get("legal_name");
  if (typeof saved === "string") {
    $("legal-name").value = saved;
  }
} catch (error) {
  console.error("Hours Wallet could not start", error);
  const msg = document.getElementById("notice-msg");
  if (msg) {
    msg.textContent = "Hours Wallet could not start. Reload the page. Nothing was changed.";
    msg.hidden = false;
  }
}
