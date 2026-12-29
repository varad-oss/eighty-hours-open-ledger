// The sign-in sheet page: reads the box, adds it up (signin-sheet.js) and shows the result. No request, no storage.
import { addUp, toCsv } from "./signin-sheet.js";

const $ = (/** @type {string} */ id) => /** @type {HTMLElement} */ (document.getElementById(id));
const box = /** @type {HTMLTextAreaElement} */ ($("sheet"));
const SAMPLE = `Volunteer, Date, In, Out
Teresa Quill, 2026-10-03, 8:30 am, 12:30 pm
Teresa Quill, 2026-10-10, 8:30 am, 12:30 pm
Teresa Quill, 2026-10-17, 8:30 am, 12:45 pm
Anton Reyes-Bell, 2026-10-01, 1:00 pm, 4:00 pm
Anton Reyes-Bell, 2026-10-08, 1:00 pm, 4:00 pm
Anton Reyes-Bell, 2026-10-15, 1:00 pm,
Imani Foss, 2026-10-06, 9:00 am, 12:00 pm
Imani Foss, 2026-10-13, 9:00 am, 12:00 pm
Imani Foss, 2026-10-13, 11:30 am, 2:00 pm
Walt Dvorak, 2026-10-24, 12:30 pm, 2:30 pm
Walt Dvorak, 2026-10-31, 12:30 pm, 2:30 am`;

/** @param {string} tag @param {string} text @param {string} [name] @returns {HTMLElement} */
function el(tag, text, name) {
  const node = document.createElement(tag);
  node.textContent = text;
  if (name) node.className = name;
  return node;
}
const many = (/** @type {number} */ n, /** @type {string} */ one, /** @type {string} */ more) => `${n} ${n === 1 ? one : more}`;

/** Select a line of the sheet, so it can be corrected at once. @param {number} line */
function goTo(line) {
  const lines = box.value.split("\n");
  const from = lines.slice(0, line - 1).reduce((n, l) => n + l.length + 1, 0);
  box.focus();
  box.setSelectionRange(from, from + lines[line - 1].length);
}

function show() {
  const { rows, problems, counted, cut } = addUp(box.value);
  const empty = rows.length === 0 && problems.length === 0;
  $("result-empty").hidden = !empty;
  $("result").hidden = empty;
  $("copied").textContent = "";
  if (empty) return;
  $("state").textContent = problems.length === 0 ? `${many(counted, "shift adds", "shifts add")} up. Nothing to fix.` : `${many(problems.length, "line", "lines")} to fix`;
  $("fixes").replaceChildren(
    ...problems.map((p) => {
      const go = /** @type {HTMLButtonElement} */ (el("button", `Line ${p.line}${p.who ? `, ${p.who}` : ""}`));
      go.type = "button";
      go.addEventListener("click", () => goTo(p.line));
      const li = document.createElement("li");
      li.append(go, el("span", p.text));
      return li;
    }),
  );
  $("people-rows").replaceChildren(
    ...rows.map((r) => {
      const tr = document.createElement("tr");
      const who = el("th", r.who);
      who.setAttribute("scope", "row");
      const cells = [r.month, String(r.shifts), r.open > 0 ? `${many(r.open, "line", "lines")} to fix first` : many(r.hours, "hour", "hours")].map((t) => el("td", t));
      ["Month", "Shifts", "For the roster"].forEach((h, i) => (cells[i].dataset.head = h));
      cells[2].className = r.open > 0 ? "quiet" : "num";
      tr.append(who, ...cells);
      return tr;
    }),
  );
  const ready = rows.filter((r) => r.open === 0);
  /** @type {HTMLButtonElement} */ ($("copy")).disabled = ready.length === 0;
  $("cut").hidden = !cut;
}

let wait = 0;
box.addEventListener("input", () => {
  clearTimeout(wait);
  wait = setTimeout(show, 250);
});
$("sample").addEventListener("click", () => {
  box.value = SAMPLE;
  show();
});
$("copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(toCsv(addUp(box.value).rows));
    $("copied").textContent = "Copied. Paste it into your roster.";
  } catch {
    $("copied").textContent = "This browser did not allow copying. Select the table and copy it by hand.";
  }
});
show();
