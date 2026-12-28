// Form renderer: fill a fixed HTML template with a person's data, escaping every value.
//
// The template is trusted (the Juniper form shipped with the app) and uses `{{field_name}}`
// placeholders. The data is not trusted: every value is HTML-escaped unless its field is named in
// `rawFields`, which exists for exactly one field, `attestation_rows`, that `renderAttestationRows`
// has already escaped cell by cell. Nothing else in this file ever emits unescaped data.
//
// Browser-safe: plain string work only.

/**
 * @typedef {Record<string, string | number>} FormData
 */

/**
 * One row of the attestation table on the form.
 *
 * @typedef {object} AttestationRow
 * @property {string} organization - Who attested.
 * @property {string} activity - What was done.
 * @property {string} dates - The days covered.
 * @property {string | number} hours - The hours claimed.
 * @property {string} contact - Who to ask.
 */

const PLACEHOLDER = /\{\{([a-z][a-z0-9_]*)\}\}/g;
const ESCAPES = /** @type {Record<string, string>} */ ({
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "`": "&#96;",
});

/**
 * Escape text for HTML element content and quoted attribute values.
 *
 * @param {string} text - The text to escape.
 * @returns {string} The text with & < > " ' and backtick replaced by entities.
 */
function escapeHtml(text) {
  return text.replace(/[&<>"'`]/g, (c) => ESCAPES[c]);
}

/**
 * Check that a value can go in a form: a string or a finite number.
 *
 * @param {unknown} value - The value to check.
 * @returns {value is string | number} True for a string or finite number.
 */
function isFormValue(value) {
  return typeof value === "string" || (typeof value === "number" && Number.isFinite(value));
}

/**
 * Fill a template. Every `{{field_name}}` (lowercase letters, digits and underscores, starting with
 * a letter) is replaced with its escaped value from `data`; text that merely looks like a
 * placeholder but is not one is left alone, and substituted values are never re-scanned. Keys of
 * `data` that the template does not use are ignored.
 *
 * Throws TypeError if any placeholder has no own property in `data` (the message lists all such
 * names), if a used value is not a string or finite number, or if `rawFields` is not an array of
 * strings.
 *
 * @param {string} template - The HTML template.
 * @param {FormData} data - The values by field name.
 * @param {{ rawFields?: string[] }} [options] - `rawFields` names the fields whose values are already
 *   escaped HTML and are inserted as they are. Use it only for `attestation_rows` built by
 *   `renderAttestationRows`; every other field is escaped.
 * @returns {string} The filled HTML.
 */
export function renderForm(template, data, options = {}) {
  if (typeof template !== "string") {
    throw new TypeError("renderForm: template must be a string");
  }
  if (data === null || typeof data !== "object") {
    throw new TypeError("renderForm: data must be an object");
  }
  const rawFields = options?.rawFields ?? [];
  if (!Array.isArray(rawFields) || rawFields.some((f) => typeof f !== "string")) {
    throw new TypeError("renderForm: rawFields must be an array of field names");
  }
  const raw = new Set(rawFields);

  const names = new Set(Array.from(template.matchAll(PLACEHOLDER), (m) => m[1]));
  const missing = [...names].filter((name) => !Object.hasOwn(data, name) || data[name] === undefined);
  if (missing.length > 0) {
    throw new TypeError(`renderForm: missing values for: ${missing.join(", ")}`);
  }
  const bad = [...names].filter((name) => !isFormValue(data[name]));
  if (bad.length > 0) {
    throw new TypeError(`renderForm: values must be strings or finite numbers: ${bad.join(", ")}`);
  }

  return template.replace(PLACEHOLDER, (_, name) => {
    const text = String(data[name]);
    return raw.has(name) ? text : escapeHtml(text);
  });
}

/**
 * Build the table rows for the `attestation_rows` field. Each cell is escaped here, so the result
 * is safe to pass through `renderForm` with `rawFields: ["attestation_rows"]`.
 *
 * Throws TypeError if `rows` is not an array or a cell is not a string or finite number.
 *
 * @param {AttestationRow[]} rows - The rows, one per attestation.
 * @returns {string} One `<tr>` per row, joined by newlines; empty for no rows.
 */
export function renderAttestationRows(rows) {
  if (!Array.isArray(rows)) {
    throw new TypeError("renderAttestationRows: rows must be an array");
  }
  return rows
    .map((row) => {
      const cells = ["organization", "activity", "dates", "hours", "contact"].map((key) => {
        const value = /** @type {Record<string, unknown>} */ (row ?? {})[key];
        if (!isFormValue(value)) {
          throw new TypeError(`renderAttestationRows: ${key} must be a string or finite number`);
        }
        return `<td>${escapeHtml(String(value))}</td>`;
      });
      return `    <tr>${cells.join("")}</tr>`;
    })
    .join("\n");
}
