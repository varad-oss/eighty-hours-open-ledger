// The client key the rate limiter counts under, derived from `CF-Connecting-IP`.
//
// One person can hold a whole IPv6 /64 (billions of addresses), so counting per address would let
// them dodge the limit by rotating addresses. IPv6 clients are therefore keyed on the /64 prefix:
// the first four 16-bit groups, as 16 lowercase hex digits. IPv4 is keyed as the dotted address.
// An IPv4-mapped IPv6 address (`::ffff:1.2.3.4`) is the IPv4 address. Anything unparseable, or a
// missing header, is the one shared key "unknown".

/**
 * @param {string} text - A dotted IPv4 address.
 * @returns {number[] | null} The four octets, or null when it is not a valid IPv4 address.
 */
function parseV4(text) {
  const parts = text.split(".");
  if (parts.length !== 4) {
    return null;
  }
  const octets = [];
  for (const part of parts) {
    if (!/^[0-9]{1,3}$/.test(part) || Number(part) > 255) {
      return null;
    }
    octets.push(Number(part));
  }
  return octets;
}

/**
 * @param {string} text - An IPv6 address (compressed or expanded, optionally with a dotted IPv4 tail or a zone id).
 * @returns {number[] | null} The eight 16-bit groups, or null when it is not a valid IPv6 address.
 */
function parseV6(text) {
  let s = text.split("%")[0];
  if (s.includes(".")) {
    const cut = s.lastIndexOf(":");
    const v4 = parseV4(s.slice(cut + 1));
    if (v4 === null) {
      return null;
    }
    s = `${s.slice(0, cut + 1)}${((v4[0] << 8) | v4[1]).toString(16)}:${((v4[2] << 8) | v4[3]).toString(16)}`;
  }
  const sides = s.split("::");
  if (sides.length > 2) {
    return null;
  }
  const head = sides[0] === "" ? [] : sides[0].split(":");
  /** @type {string[]} */
  let groups;
  if (sides.length === 1) {
    groups = head;
  } else {
    const tail = sides[1] === "" ? [] : sides[1].split(":");
    const missing = 8 - head.length - tail.length;
    if (missing < 1) {
      return null;
    }
    groups = [...head, ...Array.from({ length: missing }, () => "0"), ...tail];
  }
  if (groups.length !== 8 || !groups.every((g) => /^[0-9a-fA-F]{1,4}$/.test(g))) {
    return null;
  }
  return groups.map((g) => parseInt(g, 16));
}

/**
 * @param {string | null | undefined} ip - The `CF-Connecting-IP` value.
 * @returns {string} The rate-limit key: dotted IPv4, 16 hex digits for an IPv6 /64, or "unknown".
 */
export function clientKey(ip) {
  const text = typeof ip === "string" ? ip.trim() : "";
  if (text === "") {
    return "unknown";
  }
  if (!text.includes(":")) {
    const v4 = parseV4(text);
    return v4 === null ? "unknown" : v4.join(".");
  }
  const groups = parseV6(text);
  if (groups === null) {
    return "unknown";
  }
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join(".");
  }
  return groups
    .slice(0, 4)
    .map((g) => g.toString(16).padStart(4, "0"))
    .join("");
}
