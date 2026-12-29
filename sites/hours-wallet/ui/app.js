// The page. It calls the wallet's methods (the same ones the assistant's site actions call), draws the
// answers and moves focus. It decides nothing: every number, check and verdict comes from wallet.js.
// All text goes in with textContent (see ui/dom.js); the page never builds markup from text.

import { getSession } from "../session.js";
import { clear, focusTo, h } from "./dom.js";
import { createPages, saveFile } from "./pages.js";
import { go, here, showView } from "./router.js";
import { seal } from "../design/seal.js";
import { drawSheet, FILLS } from "./sheet.js";
import { qrSvg } from "./qr.js";
import { DEMO, FORM_TAGS } from "./model.js";
import { clearRuntimeKeys } from "./forget.js";
import { consentFacts } from "../consent.js";
import { waitWords } from "../i18n.js";
import { askReadiness, questionEngine } from "../pantry-check.js";
import { netlog } from "../netlog.js";

/** @type {import("../session.js").Session} */
let S;
/** @type {{ [k: string]: any }} */
const ui = { results: [], evaluation: null, form: null, working: false, seq: 0, receiptError: "", ready: new Map() };
/** @type {ReturnType<typeof createPages>} */
let pages;

/** Where the member's deletion left a note for the reloaded page. */
const DELETED_FLAG = "hw-deleted";

/**
 * Tell the public pages which language to use. They do not open the wallet's own store.
 *
 * @param {string} lang - "en" or "es".
 */
function rememberLang(lang) {
  try {
    localStorage.setItem("hours-wallet-lang", lang);
  } catch {
    // Storage is blocked: the public pages use the browser's language.
  }
}

/** Handlers that are running, by name: a second click on the same button while one runs does nothing. */
const running = new Set();

/** @param {string} id @returns {any} The element with that id (the page's own markup always has it). */
const $ = (id) => document.getElementById(id);

/** @param {string} key @param {Record<string, string | number>} [p] @returns {string} A string in the current language. */
const t = (key, p) => S.i18n.t(key, p);

/** The kinds of activity the rules count, which have a name in each language. */
const ACTIVITIES = new Set(["work", "community service", "work program", "education half time"]);

/** @param {string} activity - A statement's activity. @returns {string} Its name in the current language, or as it was signed. */
const activityText = (activity) => (ACTIVITIES.has(activity) ? t(`activity.${activity.replaceAll(" ", "_")}`) : activity);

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

/**
 * @param {{ start: string, end: string }} period - The first and last day a statement covers.
 * @returns {string} The dates in words, such as "October 1 to 31, 2026". Dates that cannot be read are shown as they came.
 */
function spanText({ start, end }) {
  const [a, b] = [new Date(`${start}T00:00:00Z`), new Date(`${end}T00:00:00Z`)];
  if (Number.isNaN(a.getTime()) || Number.isNaN(b.getTime()) || b < a) {
    return `${start}, ${end}`;
  }
  return new Intl.DateTimeFormat(S.i18n.lang === "es" ? "es-US" : "en-US", { dateStyle: "long", timeZone: "UTC" }).formatRange(a, b).replace(/\s*[\u2013\u2014]\s*/, S.i18n.lang === "es" ? " al " : " to ");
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
  for (const el of document.querySelectorAll("[data-i18n-label]")) {
    el.setAttribute("aria-label", t(el.getAttribute("data-i18n-label") ?? ""));
  }
  document.title = t("page.title");
  for (const btn of document.querySelectorAll(".lang-btn")) {
    btn.setAttribute("aria-pressed", String(btn.getAttribute("data-lang") === S.i18n.lang));
  }
  labelAssistant();
}

/**
 * Put the member's language on the assistant's own controls. The runtime builds them in English and rewrites some while
 * it answers, so this runs again when they change; it writes only what differs, so it cannot set itself off.
 */
function labelAssistant() {
  const app = $("agent-app");
  const busy = app.querySelector(".ns-inputbar")?.getAttribute("data-turn-active") === "true";
  const words = /** @type {const} */ ([
    ["#ns-send", busy ? "chat.update" : "chat.send"],
    ["#ns-newchat", "chat.new"],
    [".ns-agents > h3", "chat.agents"],
  ]);
  for (const [selector, key] of words) {
    const el = app.querySelector(selector);
    if (el !== null && el.textContent !== t(key)) {
      el.textContent = t(key);
    }
  }
  // These two hold other words at times (the member's own model, a partner's role), so only the runtime's own are changed.
  for (const [selector, key, english] of /** @type {const} */ ([[".ns-llmbadge", "chat.free", "Free assistant"], [".ns-arole", "chat.role", "your concierge"]])) {
    const el = app.querySelector(selector);
    if (el !== null && (el.textContent === english || el.getAttribute("data-was") === english) && el.textContent !== t(key)) {
      el.setAttribute("data-was", english);
      el.removeAttribute("title");
      el.textContent = t(key);
    }
  }
  app.querySelector(".ns-agents > h3")?.setAttribute("aria-level", "2");
  app.querySelector("#ns-send")?.removeAttribute("title");
  app.querySelector("#ns-newchat")?.removeAttribute("title");
  const input = app.querySelector("#ns-input");
  input?.setAttribute("aria-label", t("chat.input"));
  input?.setAttribute("placeholder", t(busy ? "chat.placeholder.busy" : "chat.placeholder"));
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

/** Redraw everything that depends on the wallet's state. */
function render() {
  renderRules();
  renderNotice();
  renderState();
  renderExemption();
  renderGap();
  renderHero();
  renderTodayCards();
  renderForm();
  renderReceipt();
  pages.render();
  const banner = $("storage-banner");
  banner.hidden = S.wallet.vault.persistent;
  banner.textContent = S.wallet.vault.persistent ? "" : t("storage.memory");
  document.body.setAttribute("data-ready", "");
}

/** Today's heading, its sentence and the 80-box sheet. */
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
  $("hero-status").hidden = n === null;
  $("hero-status").textContent = status;
  $("gap-need").textContent = n === null ? "" : status;
  $("sheet-h").textContent = t("today.sheet", { month: monthText() });
  $("hours-num").textContent = String(hours);
  $("hours-unit").textContent = t("hours.unit", { required });
  const sheet = $("sheet");
  sheet.setAttribute("aria-label", t("hours.label", { hours, required }));
  // The boxes fill once, when the number changes: not on every redraw.
  if (sheet.dataset.key !== `${hours}|${required}|${counted.length}`) {
    sheet.classList.toggle("fills", hours > 0);
    sheet.dataset.key = `${hours}|${required}|${counted.length}`;
    drawSheet(sheet, counted, required);
  }
  const key = clear($("sheet-key"));
  if (counted.length === 0) {
    key.append(h("li", { class: "quiet", text: t("hours.none") }));
  }
  counted.forEach((r, i) => {
    key.append(h("li", null, h("i", { class: FILLS[i % FILLS.length], "aria-hidden": "true" }), t("hours.item", { name: r.name ?? r.host, hours: r.hours })));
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
  clear(facts);
  $("step-notice").hidden = n !== null && ui.editingNotice !== true;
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
h("p", { text: t("notice.asks.body", { required, month: monthText() }) }),
    h("p", { text: t("notice.nothing.body", { deadline: fmtDate(n.deadline, "day") }) }),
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
  $("ready-all").textContent = t("gap.all", { month: monthText() });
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
  const yes = await askConsent($(`ready-consent-${org.network}`), consentFacts("readiness", { wallet: S.wallet, i18n: S.i18n, origin: org.origin }), "readiness");
  focusTo($(`ready-${org.network}`));
  if (!yes) {
    announce(t("status.cancelled"));
    return;
  }
  await runReadiness(org);
}

/** Ask every place on the state's list the same question at once, after one card that names them all. */
async function askAllReady() {
  const orgs = S.wallet.issuers().filter((i) => i.kind === "hours");
  const facts = consentFacts("readiness", { wallet: S.wallet, i18n: S.i18n, origin: orgs[0]?.origin ?? "" });
  const yes = await askConsent($("ready-all-consent"), { ...facts, to: orgs.map((o) => `${o.name} (${hostOf(o.origin)})`).join(", ") }, "readiness");
  focusTo($("ready-all"));
  if (!yes) {
    announce(t("status.cancelled"));
    return;
  }
  await Promise.all(orgs.map(runReadiness));
}

/**
 * Run one organization's assistant and show what it and its records said. The member has already agreed.
 *
 * @param {{ origin: string, network: string, name: string }} org - The organization.
 */
async function runReadiness(org) {
  const month = noticeMonth();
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

/** The statements already shown once: only a new one is stamped. */
const stamped = new Set();

/** The statement cards. */
function renderCards() {
  const list = clear($("cards"));
  $("gap-empty").hidden = ui.results.length > 0;
  for (const r of ui.results) {
    const item = card(r);
    if (r.counted && !stamped.has(r.nonce)) {
      stamped.add(r.nonce);
      item.classList.add("stamped");
    }
    list.append(item);
  }
}

/** How each row status looks on a card: its class, its mark and the words for the tick and for the list of checks. */
const LOOKS = Object.freeze({
  passed: { class: "ok", mark: "✓", tick: "card.tick.ok", check: "card.check.ok" },
  failed: { class: "bad", mark: "✕", tick: "card.tick.bad", check: "card.check.bad" },
  not_checked: { class: "nochk", mark: "-", tick: "card.tick.not_checked", check: "card.check.not_checked" },
  replaced: { class: "amber", mark: "!", tick: "card.tick.replaced", check: "card.check.replaced" },
  not_run: { class: "nochk", mark: "-", tick: "card.tick.not_run", check: "card.check.not_run" },
});

/**
 * One statement, as the member's copy of it.
 *
 * @param {any} r - One verification result.
 * @param {{ full?: boolean }} [options] - `full` for the statement's own page: every check is open and there is no link to it.
 * @returns {HTMLElement} Its slip.
 */
function card(r, { full = false } = {}) {
  const rows = S.i18n.rows(r);
  const failedRows = rows.filter((row) => row.status === "failed");
  const byId = Object.fromEntries(rows.map((row) => [row.id, row.status]));
  const tick = (/** @type {string} */ key, /** @type {import("../i18n.js").RowStatus | undefined} */ status) => {
    const look = LOOKS[status ?? "not_checked"];
    return h("li", { class: `tick ${look.class}` }, h("span", { class: "tick-mark", "aria-hidden": "true", text: look.mark }), h("span", null, `${t(key)}: `, h("strong", { text: t(look.tick) })));
  };
  const known = r.name !== null;
  const title = known ? r.name : t("card.unknown_org");
  const remove = h("button", { type: "button", class: "btn quiet-btn", "aria-label": `${t("card.remove")}: ${title}`, text: t("card.remove") });
  remove.addEventListener("click", () =>
    once("remove", async () => {
      await S.wallet.removeStatement(r.nonce);
      S.typed.clearAll();
      await refresh(true);
      if (full) {
        go("statements");
      } else {
        focusTo($("statements-h"));
      }
    }, $("gap-msg")),
  );
  const why = [];
  // For these three, one plain sentence comes first and says why the hours do not count.
  const lead = r.state === "not_recognized" || r.state === "superseded" || r.state === "held" ? t(`card.why.${r.state}`) : "";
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
  const checks = h(
    "ul",
    { class: "checks-list ticks-in" },
    ...rows.map((row) => {
      const look = LOOKS[row.status];
      return h(
        "li",
        { class: look.class, "data-check": row.id, "data-status": row.status },
        h("span", { class: "tick-mark", "aria-hidden": "true", text: look.mark }),
        h("span", null, h("strong", { text: row.label }), ` ${t(look.check)}`, ...row.notes.map((note) => h("span", { class: "note", text: note }))),
      );
    }),
  );
  const fact = (/** @type {string} */ key, /** @type {string} */ value) => h("div", null, h("dt", { text: t(key) }), h("dd", { text: value === "" ? t("slip.none") : value }));
  const exemption = r.kind === "exemption";
  const tone = r.counted ? "ok" : r.state === "superseded" || r.state === "held" ? "amber" : "bad";
  const mark = { ok: "✓", amber: "!", bad: "✕" }[tone];
  return h(
    full ? "article" : "li",
    { class: `${full ? "cert" : "panel"} card is-${r.state}`, "data-state": r.state },
    h(
      "div",
      { class: "card-top" },
      h(
        "div",
        { class: "card-words" },
        h("p", { class: "cert-by", text: t(known ? "slip.by" : "slip.by.unknown") }),
        h(full ? "p" : "h2", { class: "cert-org", text: title }),
        exemption
          ? h("p", { class: "cert-category", text: categoryName(r.category) })
          : h("p", { class: "cert-hours" }, String(r.hours), h("small", { text: t("slip.unit") })),
      ),
      r.seal === "" ? null : seal(r.seal, { small: !full }),
    ),
    h("dl", { class: "cert-facts" }, fact("slip.month", spanText(r.period)), ...(exemption ? [] : [fact("slip.kind", activityText(r.activity))]), fact("slip.contact", r.contact)),
    h("p", { class: `chip ${tone}` }, h("span", { class: "tick-mark", "aria-hidden": "true", text: mark }), ` ${t(`card.${r.state}`)}`),
    ...(lead === "" ? [] : [h("p", { class: "lead-why", text: lead })]),
    why.length > 0 ? h("ul", { class: "why" }, ...why) : null,
    full && r.counted ? null : h("ul", { class: "ticks" }, tick("card.tick.origin", known ? "passed" : "failed"), tick("card.tick.signature", byId.signature), tick("card.tick.log", byId.log_inclusion), tick("card.tick.binding", byId.binding)),
    full ? h("section", { class: "card-checks" }, h("h2", { text: t("slip.checks") }), checks) : h("details", { class: "checks" }, h("summary", { text: t("card.details") }), checks),
    h("p", { class: "meta", text: `${r.host}. ${t(`card.source.${r.source}`)}.` }),
    h("div", { class: "actions no-print" }, full ? null : h("a", { class: "btn", href: `#/statement/${encodeURIComponent(r.nonce)}`, "aria-label": `${t("slip.open")}: ${title}`, text: t("slip.open") }), remove),
  );
}

/** Today's short cards: one for each statement that counts, each a link to its own page. */
function renderTodayCards() {
  const list = clear($("today-cards"));
  for (const r of ui.results.filter((/** @type {any} */ x) => x.counted)) {
    const big = r.kind === "exemption" ? categoryName(r.category) : String(r.hours);
    list.append(
      h(
        "li",
        null,
        h(
          "a",
          { href: `#/statement/${encodeURIComponent(r.nonce)}` },
          h("span", { class: "mini-words" }, h("strong", { text: r.name ?? r.host }), h("span", { text: spanText(r.period) }), h("span", { class: r.kind === "exemption" ? "mini-category" : "mini-hours", text: big }), r.kind === "exemption" ? null : h("span", { text: t("slip.signed") })),
          r.seal === "" ? null : seal(r.seal, { small: true }),
        ),
      ),
    );
  }
  list.hidden = list.childElementCount === 0;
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
  const none = ui.results.every((/** @type {any} */ x) => !x.counted);
  if (none && ev?.ok === true) {
    el.textContent = t("report.none");
  }
  $("form-fill").hidden = ui.form !== null || none;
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
    const el = document.createElement(tag === "h1" ? "h3" : tag);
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
  // On a phone the table is stacked, so each value carries its column's name.
  for (const table of out.querySelectorAll("table")) {
    const heads = [...table.querySelectorAll("thead th")].map((th) => th.textContent ?? "");
    for (const row of table.querySelectorAll("tbody tr")) {
      [...row.children].forEach((td, i) => td.setAttribute("data-head", heads[i] ?? ""));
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
  await pages.log("form");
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
  // The desk takes every code of a report at once, after the # sign, so nothing is sent.
  const links = /** @type {any[]} */ (result.links);
  $("form-desk").setAttribute("href", links.length === 0 ? "#" : `${new URL(links[0].url).origin}/desk.html#${links.map((l) => new URL(l.url).hash.slice(1)).join(".")}`);
  $("form-desk").hidden = links.length === 0;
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
  ui.editingNotice = true;
  render();
  ui.focusNext = "legal-name";
  go("today");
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
  const own = $("own-statement");
  if (!own.hidden) {
    doc.body.append(...[...own.childNodes].map((node) => doc.importNode(node, true)));
  }
  const heading = doc.createElement("h2");
  heading.textContent = t("form.qr.title");
  doc.body.append(heading, list);
  const text = `<!DOCTYPE html>\n${new XMLSerializer().serializeToString(doc.documentElement)}`;
  saveFile("community-engagement-report.html", "text/html", text);
}

// ------------------------------------------------------------------------------------------ actions

/**
 * @param {HTMLElement} el - A message element.
 * @param {string} text - The message.
 * @param {boolean} [good] - True for good news, which looks calm. Anything else looks like a warning.
 */
function showMsg(el, text, good = false) {
  el.textContent = text;
  el.classList.toggle("is-good", good);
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
  await pages.log("notice");
  await refresh(true);
  announce(t("status.notice_read"));
  focusTo($("hero-title"));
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
  await pages.log("state");
  announce(t("status.state_done"));
  focusTo($("state-h"));
}

/** Skip step 2. */
async function skipState() {
  await S.wallet.vault.transaction((d) => {
    d.consents = { ...(d.consents ?? {}), state_skipped: true };
  });
  render();
  focusTo($("state-h"));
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
  if (r.ok && r.added) {
    await pages.log("statement", clinic.name);
  }
  await refresh(true);
  announce(t("status.exemption_done"));
  focusTo($("exemption-h"));
}

/** Skip step 3. */
async function skipExemption() {
  await S.wallet.vault.transaction((d) => {
    d.consents = { ...(d.consents ?? {}), exemption: "skipped" };
  });
  render();
  focusTo($("exemption-h"));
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
  showMsg(msg, r.added ? t("gap.got_it", { org: org.name }) : t("gap.duplicate"), r.added);
  S.typed.clear(org.network);
  if (r.added) {
    await pages.log("statement", org.name);
  }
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
  showMsg(msg, r.added ? t("gap.paste.added") : t("gap.paste.duplicate"), r.added);
  $("paste-text").value = "";
  await pages.log("pasted");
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
  if (r.ok) {
    await pages.log("receipt");
  }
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

/**
 * Show the destination in the address bar.
 *
 * @param {boolean} moved - True when the member moved here: then its heading (or the part they asked for) gets focus.
 */
function enter(moved) {
  const route = here();
  showView(route);
  pages.enter(route);
  const heading = document.querySelector(`[data-view="${route.view}"] h1`);
  document.title = `${heading?.textContent ?? ""} - ${t("brand")}`;
  if (moved) {
    const target = ui.focusNext === undefined ? null : $(ui.focusNext);
    ui.focusNext = undefined;
    window.scrollTo(0, 0);
    focusTo(target ?? /** @type {HTMLElement} */ (heading));
  }
}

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
  $("ready-all").addEventListener("click", () => once("ready-all", askAllReady, $("gap-msg")));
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
  new MutationObserver(labelAssistant).observe($("agent-app"), { childList: true, subtree: true, attributes: true, attributeFilter: ["data-turn-active"] });
  for (const btn of document.querySelectorAll(".lang-btn")) {
    btn.addEventListener("click", async () => {
      S.i18n.setLang(btn.getAttribute("data-lang") ?? "en");
      rememberLang(S.i18n.lang);
      applyStatic();
      await S.wallet.vault.set("lang", S.i18n.lang).catch(() => undefined);
      ui.langChanged = true;
      render();
      enter(false);
    });
  }
  S.events.addEventListener("change", () => {
    S.flags.verified = false;
    refresh(true).catch((error) => console.error("Hours Wallet: refresh failed", error));
  });
  pages.wire();
  window.addEventListener("hashchange", () => enter(true));
  S.events.addEventListener("show-form", (event) => {
    // The assistant filled in the form: draw it here, so the member sees what would be sent.
    showForm(/** @type {CustomEvent} */ (event).detail);
    go("report");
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
  ui.applyStatic = applyStatic;
  pages = createPages({ S, $, t, fmtDate, monthText, ui, announce, showMsg, once, refresh, render, card });
  applyStatic();
  wire();
  enter(false);
  await refresh(true);
  enter(false);
  if (sessionStorage.getItem(DELETED_FLAG) === "1") {
    sessionStorage.removeItem(DELETED_FLAG);
    go("data");
    showMsg($("delete-msg"), t("data.deleted"), true);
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
