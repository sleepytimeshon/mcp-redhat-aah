// Automation Hub and Galaxy collection lookups: search, collection and version metadata, the
// docs blob (rendered README, documentation files, and every module's, plugin's, and role's
// documentation), and the parsing of web UI URLs into lookups.

import { apiRequest, createCache, getSource, hasToken, SOURCES } from "./lib.js";

const CACHE_TTL_MS = 10 * 60 * 1000;
// Docs blobs run to several MB for large collections; keep only a few
const blobCache = createCache(10, CACHE_TTL_MS);
const versionCache = createCache(20, CACHE_TTL_MS);
const collectionCache = createCache(50, CACHE_TTL_MS);

export function clearHubCache() {
  blobCache.clear();
  versionCache.clear();
  collectionCache.clear();
}

const NAME_RE = /^[a-z0-9_]+$/i;
const VERSION_RE = /^[0-9A-Za-z.+-]+$/;

export function defaultSearchSources() {
  return hasToken() ? ["published", "validated"] : ["galaxy"];
}

export function defaultSource() {
  return hasToken() ? "published" : "galaxy";
}

// Split "namespace.name" (or "namespace.name.item") into its parts
export function splitFqcn(value) {
  const parts = String(value || "").trim().split(".");
  if (parts.length < 2 || !parts.every((p) => NAME_RE.test(p))) {
    throw new Error(`'${value}' is not a collection name; expected namespace.name, for example community.crypto`);
  }
  return { namespace: parts[0], name: parts[1], item: parts.length > 2 ? parts.slice(2).join(".") : undefined };
}

function checkVersion(version) {
  if (version !== undefined && !VERSION_RE.test(version)) throw new Error(`'${version}' is not a collection version`);
}

const indexPath = (source, ns, name) => `v3/plugin/ansible/content/${source.repo}/collections/index/${ns}/${name}/`;

export function uiUrl(sourceName, namespace, name, suffix = "") {
  return `${getSource(sourceName).uiBase}${namespace}/${name}/${suffix}`;
}

function notFound(err, what, sourceName) {
  if (err?.status === 404) {
    const others = Object.keys(SOURCES).filter((s) => s !== sourceName).join(" or ");
    return new Error(`${what} was not found in source '${sourceName}' (${getSource(sourceName).label}). Try searchCollections, or source ${others}.`);
  }
  return err;
}

// --- Search ---

// Search collection versions. sources: array of source names; console sources are searched in
// one request (repository_name is repeatable), galaxy in another.
export async function searchCollections({ sources, keywords, namespace, name, tags, deprecated, signed, highestOnly = true, maxResults = 20, page = 0 }) {
  const groups = new Map();
  for (const s of sources) {
    const source = getSource(s);
    const key = source.origin;
    if (!groups.has(key)) groups.set(key, { source, repos: [] });
    groups.get(key).repos.push(source.repo);
  }
  const results = [];
  for (const { source, repos } of groups.values()) {
    const query = {
      keywords,
      namespace,
      name,
      tags: tags?.length ? tags.join(",") : undefined,
      repository_name: repos,
      is_highest: highestOnly ? "true" : undefined,
      is_deprecated: deprecated === undefined ? undefined : String(deprecated),
      is_signed: signed === undefined ? undefined : String(signed),
      order_by: keywords ? undefined : "name",
      limit: maxResults,
      offset: page * maxResults,
    };
    const data = await apiRequest(source, "v3/plugin/ansible/search/collection-versions/", { query });
    const host = source.origin;
    results.push({
      host,
      count: data?.meta?.count ?? 0,
      items: (data?.data || []).map((d) => ({
        source: sourceNameFor(host, d.repository?.name),
        repository: d.repository?.name,
        namespace: d.collection_version?.namespace,
        name: d.collection_version?.name,
        version: d.collection_version?.version,
        description: d.collection_version?.description,
        tags: (d.collection_version?.tags || []).map((t) => (typeof t === "string" ? t : t?.name)).filter(Boolean),
        requiresAnsible: d.collection_version?.requires_ansible,
        isHighest: d.is_highest,
        isDeprecated: d.is_deprecated,
        isSigned: d.is_signed,
      })),
    });
  }
  return results;
}

function sourceNameFor(origin, repo) {
  const hit = Object.entries(SOURCES).find(([, s]) => s.origin === origin && s.repo === repo);
  return hit ? hit[0] : repo;
}

// --- Collections and versions ---

export async function getCollectionIndex(sourceName, namespace, name) {
  const source = getSource(sourceName);
  return collectionCache.get(`${sourceName}|${namespace}.${name}`, async () => {
    try {
      return await apiRequest(source, indexPath(source, namespace, name));
    } catch (err) {
      throw notFound(err, `Collection ${namespace}.${name}`, sourceName);
    }
  });
}

export async function listVersions(sourceName, namespace, name, limit = 10) {
  const source = getSource(sourceName);
  const data = await apiRequest(source, `${indexPath(source, namespace, name)}versions/`, { query: { limit, offset: 0 } });
  return { count: data?.meta?.count ?? 0, versions: data?.data || [] };
}

// The highest version unless one is given
export async function resolveVersion(sourceName, namespace, name, version) {
  checkVersion(version);
  if (version) return version;
  const index = await getCollectionIndex(sourceName, namespace, name);
  const v = index?.highest_version?.version;
  if (!v) throw new Error(`Collection ${namespace}.${name} has no versions in source '${sourceName}'`);
  return v;
}

export async function getVersionDetail(sourceName, namespace, name, version) {
  const source = getSource(sourceName);
  return versionCache.get(`${sourceName}|${namespace}.${name}|${version}`, async () => {
    try {
      return await apiRequest(source, `${indexPath(source, namespace, name)}versions/${version}/`);
    } catch (err) {
      throw notFound(err, `Collection ${namespace}.${name} version ${version}`, sourceName);
    }
  });
}

export async function getDocsBlob(sourceName, namespace, name, version) {
  const source = getSource(sourceName);
  return blobCache.get(`${sourceName}|${namespace}.${name}|${version}`, async () => {
    try {
      const data = await apiRequest(source, `${indexPath(source, namespace, name)}versions/${version}/docs-blob/`, { timeoutMs: 60000 });
      const blob = data?.docs_blob || {};
      return {
        collection_readme: blob.collection_readme || null,
        documentation_files: Array.isArray(blob.documentation_files) ? blob.documentation_files : [],
        contents: Array.isArray(blob.contents) ? blob.contents : [],
      };
    } catch (err) {
      throw notFound(err, `Documentation for ${namespace}.${name} version ${version}`, sourceName);
    }
  });
}

// --- Targets ---

// Parse a web UI URL into a lookup:
//   https://galaxy.ansible.com/ui/repo/published/<ns>/<name>/docs/
//   https://galaxy.ansible.com/ui/repo/published/<ns>/<name>/content/<type>/<item>/
//   https://console.redhat.com/ansible/automation-hub/repo/<repo>/<ns>/<name>/...
// An optional ?version= query selects the version.
export function parseHubUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`'${value}' is not a URL`);
  }
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  let rest;
  let source;
  if (url.hostname === "galaxy.ansible.com") {
    if (parts[0] !== "ui" || parts[1] !== "repo") throw new Error(`Unsupported Galaxy URL '${value}': expected https://galaxy.ansible.com/ui/repo/published/<namespace>/<name>/...`);
    source = "galaxy";
    rest = parts.slice(3);
  } else if (url.hostname === "console.redhat.com") {
    const at = parts.indexOf("automation-hub");
    if (at === -1 || parts[at + 1] !== "repo") throw new Error(`Unsupported console URL '${value}': expected https://console.redhat.com/ansible/automation-hub/repo/<published|validated>/<namespace>/<name>/...`);
    source = parts[at + 2];
    if (!["published", "validated"].includes(source)) throw new Error(`Unsupported Automation Hub repository '${source}' in '${value}': use published or validated`);
    rest = parts.slice(at + 3);
  } else {
    throw new Error(`Unsupported URL host '${url.hostname}': use a galaxy.ansible.com or console.redhat.com collection URL`);
  }
  const [namespace, name, kind, a, b] = rest;
  if (!namespace || !name || !NAME_RE.test(namespace) || !NAME_RE.test(name)) throw new Error(`No collection namespace and name in '${value}'`);
  const target = { source, namespace, name, version: url.searchParams.get("version") || undefined };
  if (kind === "content" && a && b) {
    target.contentType = a;
    target.contentName = b;
  } else if (kind === "docs" && a) {
    target.file = a;
  }
  return target;
}

// Merge the url, collection, and explicit arguments of a tool call into one lookup. Explicit
// arguments win over values parsed from the URL.
export function resolveTarget({ url, collection, source, version, contentType, contentName, file }) {
  const fromUrl = url ? parseHubUrl(url) : {};
  let namespace = fromUrl.namespace;
  let name = fromUrl.name;
  let item = contentName ?? fromUrl.contentName;
  if (collection) ({ namespace, name } = splitFqcn(collection));
  // A fully qualified content name (namespace.name.item) also names the collection
  if (item && item.split(".").length >= 3) {
    const parsed = splitFqcn(item);
    if (!namespace) ({ namespace, name } = parsed);
    item = parsed.item;
  }
  if (!namespace || !name) throw new Error("Name a collection with `collection` (namespace.name), a fully qualified content name, or a collection `url`");
  return {
    source: source ?? fromUrl.source ?? defaultSource(),
    namespace,
    name,
    version: version ?? fromUrl.version,
    contentType: contentType ?? fromUrl.contentType,
    contentName: item,
    file: file ?? fromUrl.file,
  };
}
