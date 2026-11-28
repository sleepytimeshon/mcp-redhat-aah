// Read role variable specs from a collection tarball. The docs blob documents a collection's
// roles by README only; the role's argument spec (meta/argument_specs.yml, or an
// argument_specs key in meta/main.yml) and its defaults (defaults/main.yml) ship only in the
// collection artifact, so this downloads it once per collection version and keeps those files.

import { gunzipSync } from "node:zlib";
import { parse as parseYaml } from "yaml";
import { createCache, fetchWithTimeout, getAccessToken } from "./lib.js";

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;
const DOWNLOAD_TIMEOUT_MS = 120000;
export const MAX_ARTIFACT_BYTES = 100 * 1024 * 1024;
const MAX_UNPACKED_BYTES = 512 * 1024 * 1024;

// Compressed artifacts (a few MB each) and the role specs read from them
const artifactCache = createCache(3, 30 * 60 * 1000);
const roleCache = createCache(10, 30 * 60 * 1000);

export function clearTarballCache() {
  artifactCache.clear();
  roleCache.clear();
}

// The role files this reads: roles/<role>/meta/argument_specs.yml, meta/main.yml, defaults/main.yml
const ROLE_FILE = /^roles\/([^/]+)\/(meta\/argument_specs|meta\/main|defaults\/main)\.ya?ml$/;

export function isRoleFile(path) {
  return ROLE_FILE.test(path);
}

// Which roles a version's file manifest says have an argument spec or defaults
export function rolesWithSpecFiles(files) {
  const roles = new Set();
  for (const f of files || []) {
    const m = String(f?.name || "").match(ROLE_FILE);
    if (m && m[2] !== "meta/main") roles.add(m[1]);
  }
  return roles;
}

const field = (buf, start, length) => {
  const raw = buf.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? raw.length : end).toString("utf8");
};

function parsePax(data) {
  const out = {};
  let i = 0;
  while (i < data.length) {
    const space = data.indexOf(0x20, i);
    if (space === -1) break;
    const len = Number.parseInt(data.subarray(i, space).toString("utf8"), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const record = data.subarray(space + 1, i + len - 1).toString("utf8");
    const eq = record.indexOf("=");
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    i += len;
  }
  return out;
}

// Walk an uncompressed tar archive (ustar, with GNU long names and pax headers) and return the
// regular files whose normalized path passes keep(path), as { path: Buffer }.
export function readTar(buf, keep) {
  const files = {};
  let offset = 0;
  let longName = null;
  let paxPath = null;
  while (offset + 512 <= buf.length) {
    const header = buf.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const size = Number.parseInt(field(header, 124, 12).trim() || "0", 8);
    if (!Number.isFinite(size) || size < 0) throw new Error("Corrupt tar header in collection artifact");
    const type = String.fromCharCode(header[156] || 0x30);
    const dataStart = offset + 512;
    const data = buf.subarray(dataStart, dataStart + size);
    offset = dataStart + Math.ceil(size / 512) * 512;

    if (type === "L") {
      longName = field(data, 0, data.length);
      continue;
    }
    if (type === "x") {
      paxPath = parsePax(data).path ?? null;
      continue;
    }
    if (type === "g") continue;

    let path = paxPath ?? longName;
    if (!path) {
      const prefix = field(header, 345, 155);
      const name = field(header, 0, 100);
      path = prefix ? `${prefix}/${name}` : name;
    }
    longName = null;
    paxPath = null;
    path = path.replace(/^(\.\/)+/, "");
    if ((type === "0" || type === "\0") && keep(path)) files[path] = Buffer.from(data);
  }
  return files;
}

// Download an artifact. Redirects are followed manually so the access token goes only to the
// API host (console.redhat.com), never to the storage host an artifact redirects to.
export async function downloadArtifact(downloadUrl, { auth, origin, expectedSize } = {}) {
  if (expectedSize && expectedSize > MAX_ARTIFACT_BYTES) {
    throw new Error(`Collection artifact is ${Math.round(expectedSize / 1048576)} MB, over the ${MAX_ARTIFACT_BYTES / 1048576} MB limit for reading role specs`);
  }
  let url = new URL(downloadUrl);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const headers = { "User-Agent": "mcp-redhat-aah" };
    if (auth && origin && url.origin === origin) headers.Authorization = `Bearer ${await getAccessToken()}`;
    const res = await fetchWithTimeout(url.href, { headers, redirect: "manual" }, DOWNLOAD_TIMEOUT_MS);
    if (REDIRECTS.has(res.status)) {
      const location = res.headers.get("location");
      if (!location) throw new Error(`Artifact download redirect from ${url.host} has no Location`);
      url = new URL(location, url);
      if (url.protocol !== "https:") throw new Error(`Refusing non-HTTPS artifact redirect to ${url.host}`);
      continue;
    }
    if (!res.ok) throw new Error(`Artifact download from ${url.host} failed (${res.status})`);
    const length = Number(res.headers.get("content-length"));
    if (length > MAX_ARTIFACT_BYTES) throw new Error(`Collection artifact is over the ${MAX_ARTIFACT_BYTES / 1048576} MB limit for reading role specs`);
    const body = Buffer.from(await res.arrayBuffer());
    if (body.length > MAX_ARTIFACT_BYTES) throw new Error(`Collection artifact is over the ${MAX_ARTIFACT_BYTES / 1048576} MB limit for reading role specs`);
    return body;
  }
  throw new Error(`Artifact download exceeded ${MAX_REDIRECTS} redirects`);
}

function parseRoleYaml(text) {
  try {
    return { value: parseYaml(text, { logLevel: "silent", maxAliasCount: 1000 }) };
  } catch (err) {
    return { error: err.message, raw: text };
  }
}

// Extract every role's spec and defaults from a .tar.gz buffer:
// { <role>: { argumentSpecs, argumentSpecsFile, defaults, defaultsFile, errors[] } }
export function extractRoleSpecs(tarGz) {
  const tar = gunzipSync(tarGz, { maxOutputLength: MAX_UNPACKED_BYTES });
  const files = readTar(tar, isRoleFile);
  const roles = {};
  for (const [path, data] of Object.entries(files)) {
    const [, role, kind] = path.match(ROLE_FILE);
    const entry = (roles[role] ??= { errors: [] });
    const parsed = parseRoleYaml(data.toString("utf8"));
    if (parsed.error) {
      entry.errors.push(`${path}: ${parsed.error}`);
      continue;
    }
    const value = parsed.value;
    if (kind === "meta/argument_specs") {
      if (value?.argument_specs) {
        entry.argumentSpecs = value.argument_specs;
        entry.argumentSpecsFile = path;
      }
    } else if (kind === "meta/main") {
      if (value?.argument_specs && !entry.argumentSpecs) {
        entry.argumentSpecs = value.argument_specs;
        entry.argumentSpecsFile = path;
      }
    } else if (value && typeof value === "object" && !Array.isArray(value)) {
      entry.defaults = value;
      entry.defaultsFile = path;
    }
  }
  return roles;
}

// A collection version's artifact, downloaded on first use
export async function getArtifact(cacheKey, downloadUrl, options) {
  return artifactCache.get(cacheKey, async () => downloadArtifact(downloadUrl, options));
}

// Files from a .tar.gz buffer whose path passes keep(path), as { path: string }
export function extractFiles(tarGz, keep) {
  const files = readTar(gunzipSync(tarGz, { maxOutputLength: MAX_UNPACKED_BYTES }), keep);
  return Object.fromEntries(Object.entries(files).map(([p, b]) => [p, b.toString("utf8")]));
}

// Role specs for one collection version
export async function getRoleSpecs(cacheKey, downloadUrl, options) {
  return roleCache.get(cacheKey, async () => extractRoleSpecs(await getArtifact(cacheKey, downloadUrl, options)));
}
