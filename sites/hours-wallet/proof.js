// The proof page: draws what this tab really did (netlog.js), what the wallet's published configuration allows
// (proof-data.js) and runs the error drills (drills.js). Every piece of text goes in as text, never as markup.
import { netlog } from "./netlog.js";
import { buildConfig } from "./config.js";
import { DRILLS, runDrill } from "./drills.js";
import { I18n, loadDictionaries } from "./i18n.js";
import { echoAddress, ISSUE_FIELDS, organisationRequests, originSummary, readEcho, routeInfo, slyFacts } from "./proof-data.js";
import { chatSlyData } from "./sly.js";
import { getSelectedByokProfile, loadTabByokSetup } from "./runtime/byok.js";
import { clear, h } from "./ui/dom.js";
import { IndexedDbBackend, MemoryBackend, Vault, VAULT_FIELDS } from "./vault.js";

const log = netlog();
// Requests made by this page are marked as its own, so they are not mistaken for the wallet's.
log.by = "proof";

const state = {
  /** @type {any} */
  manifest: null,
  /** @type {any} */
  network: null,
  /** @type {any} */
  config: null,
  /** @type {Map<string, any>} Drill name to what is showing for it. */
  drills: new Map(),
  /** @type {Map<number, any>} Log entry id to what its organization echoed. */
  echoes: new Map(),
  busy: false,
};

/** @type {I18n} */
let i18n;
/** @type {Vault} */
let vault;

const t = (/** @type {string} */ key, /** @type {Record<string, unknown>} */ values) => i18n.t(key, values);
const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
const body = (/** @type {string} */ id) => /** @type {HTMLElement} */ (clear($(id).querySelector("[data-body]")));
const hostOf = (/** @type {string} */ origin) => new URL(origin).host;
const time = (/** @type {number} */ at) => new Intl.DateTimeFormat(i18n.lang === "es" ? "es-US" : "en-US", { hour: "numeric", minute: "2-digit", second: "2-digit" }).format(new Date(at));
const code = (/** @type {string} */ text) => h("code", { text });
const facts = (/** @type {Array<[string, Node | string, string?]>} */ rows, cls = "facts") => h("dl", { class: cls }, ...rows.flatMap(([term, value, valueClass]) => [h("dt", { text: term }), h("dd", { class: valueClass }, value)]));
const announce = (/** @type {string} */ text) => {
  $("live").textContent = text;
};

// ------------------------------------------------------------------------------------------ where the chat goes

function drawRouter() {
  const into = body("proof-router");
  const route = routeInfo(state.manifest, loadTabByokSetup(getSelectedByokProfile()));
  if (route.error) {
    into.append(h("p", { class: "msg", text: t("proof.router.error") }));
    return;
  }
  into.append(
    facts([
      [t("proof.router.host"), code(route.host)],
      [t("proof.router.route"), t(route.free ? "proof.router.free" : "proof.router.own")],
      [t("proof.router.key"), t(route.keySet ? "proof.router.keyset" : "proof.router.nokey")],
    ]),
    route.placeholder ? h("p", { class: "msg", text: t("proof.router.placeholder") }) : null,
    h("p", { class: "quiet", text: t("proof.router.note") }),
  );
}

// ------------------------------------------------------------------------------------------ requests

/** @param {Record<string, any>} e - A logged entry. @returns {boolean} True for a request that only asked for a file: no data, no header of its own, no key. */
const onlyFetched = (e) => e.type === "request" && e.method === "GET" && e.fields.length === 0 && e.headers.length === 0 && !e.auth;

/** @param {Record<string, any>} e - A log entry that reached a site. @returns {HTMLElement} One row. */
function requestRow(e) {
  const head = h("p", { class: "entry-head" }, h("span", { class: "when", text: time(e.at) }), " ", h("strong", { text: hostOf(e.origin) }), " ", h("span", { text: t(`proof.why.${e.type === "request" ? e.why : e.type}`) }));
  if (e.type !== "request") {
    return h("li", { class: "entry" }, head, h("p", { class: "quiet" }, code(e.path)));
  }
  const outcome = e.outcome === "answered" ? t("proof.outcome.answered", { status: e.status ?? "" }) : t(`proof.outcome.${e.outcome}`);
  if (onlyFetched(e)) {
    return h("li", { class: "entry" }, head, h("p", { class: "quiet" }, code(`${e.method} ${e.path}`), " ", h("span", { text: outcome })));
  }
  const sends = e.fields.length === 0 ? t("proof.sends.none") : t("proof.sends.fields", { fields: e.fields.join(", ") });
  return h(
    "li",
    { class: "entry" },
    head,
    h("p", { class: "quiet" }, code(`${e.method} ${e.path}`), e.tool ? " " : null, e.tool ? code(e.tool) : null),
    h("p", null, sends),
    e.headers.length === 0 ? null : h("p", { class: "quiet", text: t("proof.headers", { headers: e.headers.join(", ") }) }),
    h("p", { class: "quiet", text: `${e.auth ? t("proof.auth.yes") : t("proof.auth.no")} ${outcome}` }),
  );
}

/**
 * A closed list the member can open, which stays open across redraws.
 *
 * @param {string} id - The element's id.
 * @param {string} summary - Its title.
 * @param {string | null} note - A sentence about every row in it.
 * @param {Array<Record<string, any>>} rows - The entries, oldest first.
 * @returns {HTMLElement} The list.
 */
function folded(id, summary, note, rows) {
  const open = /** @type {HTMLDetailsElement | null} */ (document.getElementById(id))?.open === true;
  return h("details", { id, open }, h("summary", { text: summary }), note === null ? null : h("p", { class: "quiet", text: note }), h("ol", { class: "entries" }, ...rows.toReversed().map(requestRow)));
}

function drawRequests() {
  // Built before the section is emptied, so that an open list can be seen to be open.
  const all = log.entries().filter((e) => e.type !== "ask");
  const mine = all.filter((e) => e.by === "wallet");
  const others = all.filter((e) => e.by !== "wallet");
  const sent = mine.filter((e) => !onlyFetched(e));
  const fetched = mine.filter(onlyFetched);
  const fetchedList = fetched.length === 0 ? null : folded("proof-fetched", t("proof.requests.plain", { count: fetched.length }), t("proof.requests.plain_note"), fetched);
  const ownList = others.length === 0 ? null : folded("proof-own", t("proof.requests.own", { count: others.length }), null, others);
  const into = body("proof-requests");
  if (mine.length === 0) {
    into.append(h("p", { class: "quiet", text: t("proof.requests.none") }));
  } else {
    into.append(
      h("h3", { text: t("proof.requests.origins") }),
      h("ul", { class: "origins" }, ...originSummary(mine).map((row) => h("li", null, h("strong", { text: hostOf(row.origin) }), h("span", { text: ` (${row.count}): ${row.why.map((w) => t(`proof.why.${w}`)).join("; ")}` })))),
      h("h3", { text: t("proof.requests.all") }),
      sent.length === 0 ? h("p", { class: "quiet", text: t("proof.requests.nothing_sent") }) : h("ol", { class: "entries" }, ...sent.toReversed().map(requestRow)),
    );
  }
  const dropped = log.dropped();
  into.append(...[fetchedList, dropped > 0 ? h("p", { class: "msg", text: t("proof.requests.dropped", { count: dropped }) }) : null, ownList].filter((node) => node !== null));
}

// ------------------------------------------------------------------------------------------ what an organization received

/** @param {Record<string, any>} e - A logged request for a signed statement. @returns {HTMLElement} Its card. */
function receivedCard(e) {
  const pantry = /^\/(northgate|riverside)\//.test(e.path);
  /** @param {string} field @returns {string} What is shown in place of, or as, a field's value. */
  const value = (field) => {
    if (field === "roster_id") return t(pantry ? "proof.received.pantry_only" : "proof.received.org_only");
    if (field === "code") return t("proof.received.never");
    if (field === "period") return e.shown?.period ?? t("proof.received.unread");
    if (field === "subject_commitment") return e.shown?.commitment ?? t("proof.received.unread");
    return t("proof.received.unread");
  };
  const asExpected = e.fields.length === ISSUE_FIELDS.length && ISSUE_FIELDS.every((f) => e.fields.includes(f));
  const address = echoAddress(e, state.config);
  const echo = state.echoes.get(e.id);
  const button = address === null ? null : h("button", { type: "button", class: "btn", text: t("proof.echo.ask") });
  button?.addEventListener("click", () => askEcho(e, address));
  return h(
    "article",
    { class: "received" },
    h("h3", null, h("span", { text: hostOf(e.origin) }), " ", code(e.path)),
    h("p", { class: "quiet", text: `${time(e.at)} ${e.outcome === "answered" ? t("proof.outcome.answered", { status: e.status ?? "" }) : t(`proof.outcome.${e.outcome}`)}` }),
    facts(e.fields.map((/** @type {string} */ f) => [f, value(f), "value"]), "facts fields"),
    asExpected ? h("p", { class: "ok-line", text: t("proof.received.not_sent") }) : h("p", { class: "msg", text: t("proof.received.unexpected") }),
    h("p", { class: "quiet", text: t("proof.received.always") }),
    button === null ? null : h("div", { class: "actions" }, button),
    echo === undefined ? null : echoBox(e, echo),
  );
}

/** @param {Record<string, any>} e - The logged request. @param {any} echo - What came back. @returns {HTMLElement} The box. */
function echoBox(e, echo) {
  const box = h("div", { class: "echo consent", role: "status" }, h("p", { class: "quiet", text: t("proof.echo.label") }));
  if (echo.state !== "ok") {
    box.append(h("p", { text: t(`proof.echo.${echo.state}`) }));
    return box;
  }
  const same = echo.got.commitment !== null && echo.got.commitment === e.shown?.commitment;
  box.append(
    h("p", { text: t("proof.echo.fields", { fields: echo.got.fields.join(", ") }) }),
    facts([["period", echo.got.period ?? "", "value"], ["subject_commitment", echo.got.commitment ?? "", "value"]], "facts fields"),
    h("p", { class: same ? "ok-line" : "msg", text: t(same ? "proof.echo.matches" : "proof.echo.differs") }),
  );
  return box;
}

/** @param {Record<string, any>} e - The logged request. @param {string} address - Where to ask. */
async function askEcho(e, address) {
  /** @type {{ state: string, got?: ReturnType<typeof readEcho> }} */
  let result;
  try {
    const response = await fetch(address, { credentials: "omit", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", signal: AbortSignal.timeout(8000) });
    const got = response.ok ? readEcho(await response.json()) : null;
    result = got === null ? { state: "absent" } : { state: "ok", got };
  } catch {
    result = { state: "unreachable" };
  }
  state.echoes.set(e.id, result);
  render();
  announce(t("proof.echo.done"));
}

function drawReceived() {
  const into = body("proof-received");
  const asked = organisationRequests(log.entries());
  if (asked.length === 0) {
    into.append(h("p", { class: "quiet", text: t("proof.received.none") }));
    return;
  }
  into.append(...asked.toReversed().map(receivedCard));
}

// ------------------------------------------------------------------------------------------ consents

function drawAsks() {
  const into = body("proof-asks");
  const asks = log.entries().filter((e) => e.type === "ask");
  if (asks.length === 0) {
    into.append(h("p", { class: "quiet", text: t("proof.asks.none") }));
    return;
  }
  into.append(
    h(
      "ol",
      { class: "entries" },
      ...asks.toReversed().map((e) =>
        h(
          "li",
          { class: "entry" },
          h("p", { class: "entry-head" }, h("span", { class: "when", text: time(e.at) }), " ", h("span", { text: t(`proof.who.${e.who}`) }), " ", h("strong", { text: t(`proof.ask.${e.kind}`) })),
          h("p", { class: "quiet" }, h("span", { text: t("proof.asks.to", { to: e.to === "" ? t("proof.asks.device") : e.to }) }), e.tool ? " " : null, e.tool ? code(e.tool) : null),
          h("p", { class: e.answer === "no" ? "answer no" : "answer", text: t(`proof.answer.${e.answer}`) }),
        ),
      ),
    ),
  );
}

// ------------------------------------------------------------------------------------------ sly_data

function drawSly() {
  const into = body("proof-sly");
  const sly = slyFacts(state.network, VAULT_FIELDS);
  const described = (/** @type {string} */ f) => (i18n.has(`proof.field.${f}`) ? t(`proof.field.${f}`) : "");
  // The real values, from the same function the chat uses, filtered by the network's own list.
  const now = Object.entries(chatSlyData(vault.get("case_ref") ? vault.get("notice") : null)).filter(([field]) => sly.allowed.includes(field));
  into.append(
    h("p", null, h("span", { text: `${t("proof.sly.allowed")} ` }), h("strong", { class: "allowed", text: sly.allowed.length === 0 ? t("proof.sly.none") : sly.allowed.join(", ") })),
    h("p", { class: "quiet" }, code("allow.to_downstream.sly_data"), h("span", { text: ` ${t("proof.sly.from")}` })),
    h("h3", { text: t("proof.sly.value") }),
    now.length === 0 ? h("p", { class: "quiet sent-now", text: t("proof.sly.value.none") }) : h("ul", { class: "sent-now" }, ...now.map(([field, value]) => h("li", null, code(`${field} = ${value}`), h("span", { text: ` ${described(field)}` })))),
    h("p", { class: "quiet", text: t("proof.sly.hidden") }),
    h("h3", { text: t("proof.sly.withheld") }),
    h("ul", { class: "withheld" }, ...sly.withheld.map((f) => h("li", null, code(f), h("span", { text: ` ${described(f)}` })))),
    h("p", { text: t("proof.sly.headers") }),
    h("h3", { text: t("proof.sly.partners") }),
    h("ul", { class: "urls" }, ...sly.partners.map((url) => h("li", null, code(url)))),
    h("p", { class: "quiet", text: t("proof.sly.partner_note") }),
    h("p", { class: "quiet", text: sly.mcp.length === 0 ? t("proof.sly.nomcp") : sly.mcp.join(", ") }),
  );
}

// ------------------------------------------------------------------------------------------ drills

/** @param {string} name - A drill. @returns {HTMLElement} Its card. */
function drillCard(name) {
  const now = state.drills.get(name) ?? {};
  const run = h("button", { type: "button", class: "btn primary run", text: t("proof.drill.run"), disabled: state.busy });
  run.addEventListener("click", () => startDrill(name));
  const card = h("article", { class: "drill", id: `drill-${name}`, "aria-labelledby": `drill-${name}-h` }, h("h3", { id: `drill-${name}-h`, text: t(`proof.drill.${name}.title`) }), h("p", { text: t(`proof.drill.${name}.what`) }), h("div", { class: "actions" }, run));
  if (now.card !== undefined) {
    const { info, answer } = now.card;
    const allow = h("button", { type: "button", class: "btn primary allow", text: t("proof.drill.allow") });
    const decline = h("button", { type: "button", class: "btn decline", text: t("proof.drill.decline") });
    allow.addEventListener("click", () => answer("allow"));
    decline.addEventListener("click", () => answer("decline"));
    card.append(
      h("div", { class: "consent", role: "group", "aria-labelledby": `drill-${name}-ask` }, h("h4", { id: `drill-${name}-ask`, tabindex: "-1", text: t("proof.drill.ask", { host: info.peerOrigin }) }), facts([[t("consent.to"), code(info.url ?? info.peerOrigin)]]), h("div", { class: "actions" }, allow, decline)),
    );
  }
  if (now.running === true && now.card === undefined) {
    card.append(h("p", { class: "quiet", role: "status", text: t("proof.drill.running") }));
  }
  if (now.result !== undefined) {
    const { outcome, host, reasons } = now.result;
    card.append(
      h(
        "div",
        { class: "result", "data-outcome": outcome, tabindex: "-1" },
        h("p", { class: outcome === "refused" ? "ok-line" : "msg", text: t(`proof.outcome.drill.${outcome}`, { host }) }),
        reasons.length === 0 ? null : h("p", { class: "quiet", text: t("proof.drill.words") }),
        reasons.length === 0 ? null : h("ul", { class: "words", lang: "en" }, ...reasons.map((/** @type {string} */ r) => h("li", null, code(r)))),
      ),
    );
  }
  return card;
}

function drawDrills() {
  body("proof-drills").append(...DRILLS.map(drillCard));
}

/** @param {string} name - The drill to run. */
async function startDrill(name) {
  if (state.busy) {
    return;
  }
  state.busy = true;
  state.drills.set(name, { running: true });
  log.by = "drill";
  render();
  announce(t("proof.drill.running"));
  try {
    const result = await runDrill(name, {
      originUrl: new URL("./", import.meta.url).href.replace(/\/$/, ""),
      hubOrigin: state.config.drillOrigin,
      consent: (info) =>
        new Promise((resolve) => {
          const record = log.ask({ kind: "partner", who: "drill", to: info.peerOrigin });
          state.drills.set(name, {
            running: true,
            card: {
              info,
              answer: (/** @type {string} */ decision) => {
                record(decision === "allow" ? "yes" : "no");
                state.drills.set(name, { running: true });
                render();
                resolve(decision);
              },
            },
          });
          render();
          /** @type {HTMLElement | null} */ (document.querySelector(`#drill-${name} .consent h4`))?.focus();
        }),
    });
    state.drills.set(name, { result });
    announce(t(`proof.outcome.drill.${result.outcome}`, { host: result.host }));
  } catch (error) {
    console.warn("A drill could not run", error);
    state.drills.set(name, { result: { outcome: "error", host: hostOf(state.config.drillOrigin), reasons: [String(/** @type {any} */ (error)?.message ?? error)] } });
  } finally {
    log.by = "proof";
    state.busy = false;
    render();
    /** @type {HTMLElement | null} */ (document.querySelector(`#drill-${name} .result`))?.focus();
  }
}

// ------------------------------------------------------------------------------------------ page

function applyStatic() {
  document.documentElement.lang = i18n.lang;
  for (const el of document.querySelectorAll("[data-i18n]")) {
    el.textContent = t(el.getAttribute("data-i18n") ?? "");
  }
  document.title = t("proof.page.title");
  for (const btn of document.querySelectorAll(".lang-btn")) {
    btn.setAttribute("aria-pressed", String(btn.getAttribute("data-lang") === i18n.lang));
  }
}

function render() {
  if (state.manifest === null) {
    return;
  }
  for (const draw of [drawRouter, drawRequests, drawReceived, drawAsks, drawSly, drawDrills]) {
    draw();
  }
}

async function start() {
  try {
    vault = new Vault(new IndexedDbBackend());
    await vault.load();
  } catch {
    vault = new Vault(new MemoryBackend(), { persistent: false });
  }
  const dicts = await loadDictionaries();
  const saved = vault.get("lang");
  i18n = new I18n(dicts, typeof saved === "string" ? saved : navigator.language?.toLowerCase().startsWith("es") ? "es" : "en");
  applyStatic();
  for (const btn of document.querySelectorAll(".lang-btn")) {
    btn.addEventListener("click", async () => {
      i18n.setLang(btn.getAttribute("data-lang") ?? "en");
      applyStatic();
      render();
      await vault.set("lang", i18n.lang).catch(() => undefined);
    });
  }
  $("skip-link").addEventListener("click", (event) => {
    event.preventDefault();
    $("proof").focus();
  });
  const read = async (/** @type {string} */ path) => (await fetch(new URL(path, import.meta.url), { cache: "no-store" })).json();
  state.manifest = await read("./agent-manifest.json");
  state.network = await read("./hours_wallet.network.json");
  state.config = buildConfig({ hostname: location.hostname, allowedPeers: state.manifest.allowed_peers });
  render();
  // Data deleted in another tab: this tab's list goes too.
  if (typeof BroadcastChannel === "function") {
    new BroadcastChannel("hours-wallet").onmessage = async (message) => {
      if (message.data?.type === "wipe") {
        log.clear();
        state.echoes.clear();
        await vault.load().catch(() => undefined);
        render();
      } else if (message.data?.type === "changed") {
        await vault.load().catch(() => undefined);
        render();
      }
    };
  }
  // Coming back with the browser's Back button: draw what has happened since.
  window.addEventListener("pageshow", render);
}

start().catch((error) => {
  console.error("The proof page could not start", error);
  $("live").textContent = "The proof page could not start. Reload the page.";
  document.querySelector("#proof-router [data-body]")?.append(h("p", { class: "msg", text: "The proof page could not start. Reload the page." }));
});
