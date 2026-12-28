// Canonical JSON for signing and hashing: the RFC 8785 (JCS) subset the ledger needs.
//
// Object keys are sorted by UTF-16 code unit order, there is no whitespace, strings and numbers
// are written by JSON.stringify (which matches the ECMAScript number and string rules JCS uses),
// and arrays keep their order. Anything that is not plain JSON data is rejected with a TypeError
// rather than silently dropped, so two parties can never sign different data under one string.

/**
 * Serialize a value to its canonical JSON string.
 *
 * Accepts null, booleans, finite numbers (-0 is written as 0), strings, arrays and plain objects.
 * Throws TypeError for undefined, NaN, Infinity, functions, symbols, bigint, holes in arrays,
 * non-plain objects (Date, Map, class instances) and cyclic structures. A value that appears twice
 * without a cycle (a shared reference) is fine.
 *
 * @param {unknown} value - The value to serialize.
 * @returns {string} The canonical JSON text.
 */
export function canonicalize(value) {
  return write(value, new Set());
}

/**
 * Serialize one value, tracking the objects currently being written to detect cycles.
 *
 * @param {unknown} value - The value to serialize.
 * @param {Set<object>} ancestors - The objects on the path from the root to this value.
 * @returns {string} The canonical JSON text of the value.
 */
function write(value, ancestors) {
  if (value === null) {
    return "null";
  }
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError(`canonicalize: cannot serialize ${value}`);
      }
      return JSON.stringify(value);
    case "object":
      return writeContainer(/** @type {object} */ (value), ancestors);
    default:
      throw new TypeError(`canonicalize: cannot serialize a value of type ${typeof value}`);
  }
}

/**
 * Serialize an array or plain object.
 *
 * @param {object} value - The container to serialize.
 * @param {Set<object>} ancestors - The objects on the path from the root to this value.
 * @returns {string} The canonical JSON text of the container.
 */
function writeContainer(value, ancestors) {
  if (ancestors.has(value)) {
    throw new TypeError("canonicalize: cyclic structure");
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const parts = [];
      for (let i = 0; i < value.length; i++) {
        if (!(i in value)) {
          throw new TypeError(`canonicalize: hole in array at index ${i}`);
        }
        parts.push(write(value[i], ancestors));
      }
      return `[${parts.join(",")}]`;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new TypeError("canonicalize: only plain objects and arrays can be serialized");
    }
    const record = /** @type {Record<string, unknown>} */ (value);
    // Default sort() compares strings by UTF-16 code units, which is the JCS key order.
    const keys = Object.keys(record).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${write(record[key], ancestors)}`).join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}
