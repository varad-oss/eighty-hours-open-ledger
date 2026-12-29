// Remove the assistant runtime's saved AI-provider setups (keys included) from this browser. The runtime keeps
// them in localStorage, in a cookie and in sessionStorage (runtime/byok.js), and a developer-mode flag.

const LOCAL_KEYS = ["hours-wallet-lang", "nsweb-byok-profiles-v1", "nsweb-dev", "nsweb-openrouter-pending"];
const SESSION_KEYS = ["nsweb-byok-tab-key", "nsweb-byok-key", "nsweb-byok-router", "nsweb-byok-model", "nsweb-openrouter-pending"];
/** Key prefixes the runtime uses for saved links to other networks. */
const PREFIXES = ["nsdeploy-link-v1::"];
const COOKIE = "nsweb_byok_profiles_v1";

/** Remove every saved key and setup. */
export function clearRuntimeKeys() {
  for (const key of LOCAL_KEYS) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Storage may be blocked: nothing to remove.
    }
  }
  for (const key of SESSION_KEYS) {
    try {
      sessionStorage.removeItem(key);
    } catch {
      // Same.
    }
  }
  for (const store of [safe(() => localStorage), safe(() => sessionStorage)]) {
    if (store === null) {
      continue;
    }
    const doomed = [];
    for (let i = 0; i < store.length; i += 1) {
      const key = store.key(i);
      if (key !== null && PREFIXES.some((prefix) => key.startsWith(prefix))) {
        doomed.push(key);
      }
    }
    for (const key of doomed) {
      store.removeItem(key);
    }
  }
  document.cookie = `${COOKIE}=; Path=/; Max-Age=0; SameSite=Lax`;
}

/**
 * @param {() => Storage} get - Reads a storage object (which can throw when storage is blocked).
 * @returns {Storage | null} The storage, or null.
 */
function safe(get) {
  try {
    return get();
  } catch {
    return null;
  }
}
