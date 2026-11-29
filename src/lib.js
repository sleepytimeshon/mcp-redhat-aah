// HTTP, authentication, and pagination for mcp-redhat-aah. Kept separate from src/index.js, which
// starts the stdio transport, so tests can import it.
//
// Two hosts serve the same galaxy_ng / pulp_ansible API: console.redhat.com (Red Hat Automation
// Hub: Certified content in "published", Ansible validated content in "validated"; needs an
// Automation Hub offline token) and galaxy.ansible.com (community Galaxy; public).

import { z } from "zod";

export const TOKEN_URL = "https://sso.redhat.com/auth/realms/redhat-external/protocol/openid-connect/token";
export const TOKEN_PAGE = "https://console.redhat.com/ansible/automation-hub/token";
const CLIENT_ID = "cloud-services";
const USER_AGENT = "mcp-redhat-aah";

export const FETCH_TIMEOUT_MS = 30000;

// Each source is one repository on one host. apiRoot is the API prefix on that host; uiBase is
// the collection page prefix in the web UI.
export const SOURCES = {
  published: {
    label: "Red Hat Automation Hub (Certified)",
    origin: "https://console.redhat.com",
    apiRoot: "/api/automation-hub/",
    repo: "published",
    auth: true,
    uiBase: "https://console.redhat.com/ansible/automation-hub/repo/published/",
  },
  validated: {
    label: "Red Hat Automation Hub (Validated)",
    origin: "https://console.redhat.com",
    apiRoot: "/api/automation-hub/",
    repo: "validated",
    auth: true,
    uiBase: "https://console.redhat.com/ansible/automation-hub/repo/validated/",
  },
  galaxy: {
    label: "Ansible Galaxy (community)",
    origin: "https://galaxy.ansible.com",
    apiRoot: "/api/",
    repo: "published",
    auth: false,
    uiBase: "https://galaxy.ansible.com/ui/repo/published/",
  },
};
export const SOURCE_NAMES = Object.keys(SOURCES);

// --- HTTP ---

export async function fetchWithTimeout(url, init = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    if (err?.name === "TimeoutError") {
      throw new Error(`Request to ${new URL(url).host} timed out after ${timeoutMs / 1000}s`);
    }
    throw err;
  }
}

// --- Authentication ---

let cachedToken = null;
let tokenExpiry = 0;

// A zod enum that lowercases a string before validating it; the JSON schema still lists the
// lowercase values
export function caseInsensitiveEnum(values) {
  return z.preprocess((value) => (typeof value === "string" ? value.toLowerCase() : value), z.enum(values));
}

export function hasToken() {
  return Boolean(process.env.CONSOLE_TOKEN);
}

export function clearTokenCache() {
  cachedToken = null;
  tokenExpiry = 0;
}

// Exchange the Automation Hub offline token (CONSOLE_TOKEN) for a short-lived access token
export async function getAccessToken() {
  if (cachedToken && Date.now() < tokenExpiry) {
    return cachedToken;
  }

  const offlineToken = process.env.CONSOLE_TOKEN;
  if (!offlineToken) {
    throw new Error(
      `CONSOLE_TOKEN is not set. The Red Hat Automation Hub sources (published, validated) need an Automation Hub offline token from ${TOKEN_PAGE}. The galaxy source (community Galaxy) works without one.`,
    );
  }

  const res = await fetchWithTimeout(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      client_id: CLIENT_ID,
      refresh_token: offlineToken,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(
      `Token exchange failed (${res.status}): ${apiErrorText(text)}. CONSOLE_TOKEN must be an Automation Hub offline token from ${TOKEN_PAGE} (tokens expire after 30 days unused, and loading a new one revokes the old one).`,
    );
  }

  const data = await res.json();
  if (!data.access_token) {
    throw new Error("Token exchange returned no access_token");
  }
  const lifetime = Number.isFinite(data.expires_in) ? data.expires_in : 300;
  cachedToken = data.access_token;
  tokenExpiry = Date.now() + Math.max(lifetime - 60, 0) * 1000;
  return cachedToken;
}

// Turn an API error body ({ errors: [{ detail }] }, { detail }, or similar) into one readable line
export function apiErrorText(text) {
  try {
    const j = JSON.parse(text);
    const parts = [];
    if (Array.isArray(j.errors)) {
      for (const e of j.errors) parts.push(e?.detail || e?.title || e?.code);
    }
    parts.push(j.detail, j.message, j.error_description, j.error);
    const clean = parts.filter((x) => typeof x === "string" && x);
    if (clean.length) return [...new Set(clean)].join(": ");
  } catch {
    // not JSON
  }
  return String(text || "").trim().slice(0, 500);
}

export class ApiError extends Error {
  constructor(status, message, host) {
    super(`Automation Hub API error ${status} from ${host}: ${message}`);
    this.status = status;
  }
}

export function getSource(name) {
  const source = SOURCES[name];
  if (!source) throw new Error(`Unknown source '${name}'. Use one of: ${SOURCE_NAMES.join(", ")}`);
  return source;
}

// Resolve a path against a source: "v3/..." is relative to the API root, "/api/..." (the form of
// hrefs and pagination links in responses) is relative to the host.
export function sourceUrl(source, path) {
  return path.startsWith("/") ? new URL(path, source.origin) : new URL(`${source.apiRoot}${path}`, source.origin);
}

// GET JSON from a source. query values may be arrays (repeated parameters). Sends the access
// token to console.redhat.com only, and retries once on a 401 with a fresh one.
export async function apiRequest(source, path, { query, timeoutMs } = {}) {
  const url = sourceUrl(source, path);
  for (const [k, v] of Object.entries(query || {})) {
    for (const item of Array.isArray(v) ? v : [v]) {
      if (item !== undefined && item !== null && item !== "") url.searchParams.append(k, String(item));
    }
  }

  const send = async () => {
    const headers = { Accept: "application/json", "User-Agent": USER_AGENT };
    if (source.auth) headers.Authorization = `Bearer ${await getAccessToken()}`;
    return fetchWithTimeout(url.href, { headers, redirect: "follow" }, timeoutMs);
  };

  let res = await send();
  if (res.status === 401 && source.auth) {
    clearTokenCache();
    res = await send();
  }

  const text = await res.text();
  if (!res.ok) throw new ApiError(res.status, apiErrorText(text) || res.statusText, url.host);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    throw new ApiError(res.status, `expected JSON, got: ${text.slice(0, 200)}`, url.host);
  }
}

// --- Caching ---

// A small time-limited LRU, so paging through one response with `offset` does not refetch it
export function createCache(size, ttlMs) {
  const entries = new Map();
  return {
    async get(key, load) {
      const hit = entries.get(key);
      if (hit && Date.now() - hit.at < ttlMs) {
        entries.delete(key);
        entries.set(key, hit);
        return hit.value;
      }
      const value = await load();
      entries.delete(key);
      entries.set(key, { at: Date.now(), value });
      while (entries.size > size) entries.delete(entries.keys().next().value);
      return value;
    },
    clear() {
      entries.clear();
    },
  };
}

// --- Pagination ---

export const DEFAULT_CHUNK = 30000;

export function paginate(text, offset, limit, label) {
  const total = text.length;
  const start = Math.min(offset, total);
  const end = Math.min(start + limit, total);
  const slice = text.slice(start, end);
  const header = `# ${label}\n# chars ${start}-${end} of ${total}\n\n`;
  let footer = "";
  if (end < total) {
    footer = `\n\n[truncated: showing chars ${start}-${end} of ${total}. Call again with offset=${end} for the next chunk.]`;
  } else if (offset > 0 && offset >= total) {
    footer = `[offset ${offset} is past the end of the ${total}-character response. Call again with a smaller offset.]`;
  }
  return `${header}${slice}${footer}`;
}
