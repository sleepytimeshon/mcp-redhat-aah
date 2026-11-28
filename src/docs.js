// The tools' work: look up collections and render their metadata, documentation index,
// documentation files, and module, plugin, and role documentation as Markdown.

import { convertHtml } from "./html.js";
import {
  getCollectionIndex,
  getDocsBlob,
  getVersionDetail,
  listVersions,
  resolveVersion,
  searchCollections,
  uiUrl,
} from "./hub.js";
import { getSource } from "./lib.js";
import { describe, extractSection, formatPluginDoc, formatRoleSpecs, outline } from "./render.js";
import { docFromArtifact, pluginDocPaths } from "./sourcedoc.js";
import { getArtifact, getRoleSpecs, rolesWithSpecFiles } from "./tarball.js";

// --- Content sections, as the web UI groups them ---

export const SECTIONS = ["documentation", "modules", "plugins", "inventory", "role", "playbooks", "doc_fragments", "module_utils"];
const SECTION_TITLES = {
  documentation: "Documentation",
  modules: "Modules",
  plugins: "Plugins",
  inventory: "Inventory",
  role: "Role",
  playbooks: "Playbooks",
  doc_fragments: "Doc_fragments",
  module_utils: "Module_utils",
};
const SECTION_OF_TYPE = { module: "modules", role: "role", inventory: "inventory", playbook: "playbooks", doc_fragments: "doc_fragments", module_utils: "module_utils" };

export function sectionOf(contentType) {
  return SECTION_OF_TYPE[contentType] || "plugins";
}

// Accept plural and UI forms of a content type ("modules", "roles", "inventory")
export function normalizeContentType(type) {
  if (!type) return undefined;
  const t = String(type).trim().toLowerCase().replace(/[-\s]/g, "_");
  const aliases = { modules: "module", roles: "role", playbooks: "playbook", plugins: undefined, plugin: undefined, filters: "filter", lookups: "lookup", tests: "test", callbacks: "callback", connections: "connection", event_source: "eda/plugins/event_source", event_filter: "eda/plugins/event_filter" };
  return t in aliases ? aliases[t] : t;
}

const fqcnOf = (t) => `${t.namespace}.${t.name}`;
const shortDescription = (item) => describe(item?.doc_strings?.doc?.short_description) || "";

function htmlMarkdown(html, base) {
  return convertHtml(html || "", { base }).markdown;
}

// --- searchCollections ---

export async function formatSearch(params) {
  const groups = await searchCollections(params);
  const out = [];
  const filters = [
    params.keywords && `keywords "${params.keywords}"`,
    params.namespace && `namespace ${params.namespace}`,
    params.name && `name ${params.name}`,
    params.tags?.length && `tags ${params.tags.join(", ")}`,
  ].filter(Boolean).join(", ");
  out.push(`Searched ${params.sources.join(", ")}${filters ? ` for ${filters}` : ""}${params.highestOnly ? " (highest version of each collection)" : " (all versions)"}.`);
  let any = false;
  for (const g of groups) {
    const shownFrom = params.page * params.maxResults;
    out.push(`## ${g.host.replace("https://", "")}: ${g.count} match${g.count === 1 ? "" : "es"}${g.items.length ? `, showing ${shownFrom + 1}-${shownFrom + g.items.length}` : ""}`);
    for (const r of g.items) {
      any = true;
      const flags = [r.isDeprecated && "DEPRECATED", r.isSigned && "signed", r.requiresAnsible && `requires ansible ${r.requiresAnsible}`].filter(Boolean);
      const desc = r.description ? (r.description.length > 300 ? `${r.description.slice(0, 297)}...` : r.description) : "";
      const lines = [`- **${r.namespace}.${r.name}** ${r.version} [source: ${r.source}]${flags.length ? ` (${flags.join(", ")})` : ""}`];
      if (desc) lines.push(`  ${desc.replace(/\s+/g, " ")}`);
      if (r.tags.length) lines.push(`  Tags: ${r.tags.join(", ")}`);
      out.push(lines.join("\n"));
    }
    if (shownFrom + g.items.length < g.count) out.push(`More results: call again with page=${params.page + 1}.`);
  }
  if (any) out.push("Read one with getCollection (metadata) or getCollectionDocs (its documentation index), passing collection=namespace.name and the result's source.");
  else out.push("No collections matched. Try fewer or different keywords, another source, or highestOnly=false.");
  return out.join("\n\n");
}

// --- getCollection ---

export async function formatCollection(target) {
  const { source, namespace, name } = target;
  const index = await getCollectionIndex(source, namespace, name);
  const version = await resolveVersion(source, namespace, name, target.version);
  const [detail, versions] = await Promise.all([
    getVersionDetail(source, namespace, name, version),
    listVersions(source, namespace, name, 10),
  ]);
  const md = detail.metadata || {};
  const out = [];
  out.push(`Collection \`${namespace}.${name}\` version ${version} from ${getSource(source).label} (source: ${source})`);
  const facts = [
    index.deprecated && "**Deprecated.**",
    `Highest version: ${index.highest_version?.version ?? "unknown"}`,
    detail.requires_ansible && `Requires ansible-core ${detail.requires_ansible}`,
    md.license?.length && `License: ${md.license.join(", ")}`,
    md.license_file && `License file: ${md.license_file}`,
    md.authors?.length && `Authors: ${md.authors.join(", ")}`,
    md.tags?.length && `Tags: ${md.tags.join(", ")}`,
    detail.signatures?.length ? `Signed (${detail.signatures.length} signature${detail.signatures.length === 1 ? "" : "s"})` : null,
    index.download_count !== undefined && `Downloads: ${index.download_count}`,
    detail.created_at && `Published: ${detail.created_at.slice(0, 10)}`,
    `Page: ${uiUrl(source, namespace, name, `?version=${version}`)}`,
  ].filter(Boolean);
  out.push(facts.map((f) => `- ${f}`).join("\n"));
  if (md.description) out.push(`## Description\n\n${md.description}`);
  const links = [["Documentation", md.documentation], ["Homepage", md.homepage], ["Repository", md.repository], ["Issues", md.issues]]
    .filter(([, u]) => u).map(([k, u]) => `- ${k}: ${u}`);
  if (links.length) out.push(`## Links\n\n${links.join("\n")}`);
  const deps = Object.entries(md.dependencies || {});
  out.push(`## Dependencies\n\n${deps.length ? deps.map(([d, r]) => `- ${d} ${r}`).join("\n") : "None."}`);
  const counts = {};
  for (const c of md.contents || []) counts[c.content_type] = (counts[c.content_type] || 0) + 1;
  const countText = Object.entries(counts).sort().map(([t, n]) => `${t}: ${n}`).join(", ");
  if (countText) out.push(`## Contents\n\n${countText}`);
  if (versions.versions.length) {
    const rows = versions.versions.map((v) => `- ${v.version}${v.created_at ? ` (${v.created_at.slice(0, 10)})` : ""}${v.requires_ansible ? `, requires ansible-core ${v.requires_ansible}` : ""}`);
    out.push(`## Versions (${versions.count} total; the ${versions.versions.length} most recently published)\n\n${rows.join("\n")}`);
  }
  out.push(`Next: getCollectionDocs collection=${namespace}.${name} source=${source} lists the README, documentation files, modules, plugins, and roles.`);
  return out.join("\n\n");
}

// --- getCollectionDocs ---

const MAX_OUTLINED_FILES = 15;

export async function formatDocsIndex(target, { section } = {}) {
  const { source, namespace, name } = target;
  const version = await resolveVersion(source, namespace, name, target.version);
  const blob = await getDocsBlob(source, namespace, name, version);
  const base = uiUrl(source, namespace, name);
  const out = [`Documentation of \`${namespace}.${name}\` ${version} (source: ${source}). Page: ${uiUrl(source, namespace, name, `docs/?version=${version}`)}`];

  const show = (s) => !section || section === s;
  if (show("documentation")) {
    const docs = [];
    if (blob.collection_readme?.html) {
      const readme = htmlMarkdown(blob.collection_readme.html, base);
      const o = outline(readme, 3);
      docs.push(`- **${blob.collection_readme.name || "README.md"}** (the collection README)${o ? `\n${o.split("\n").map((l) => `    ${l}`).join("\n")}` : ""}`);
    }
    const files = blob.documentation_files;
    files.forEach((f) => {
      let line = `- **${f.name}**`;
      if (files.length <= MAX_OUTLINED_FILES) {
        const o = outline(htmlMarkdown(f.html, base), 2);
        if (o) line += `\n${o.split("\n").map((l) => `    ${l}`).join("\n")}`;
      }
      docs.push(line);
    });
    out.push(`## Documentation\n\n${docs.length ? docs.join("\n") : "No README or documentation files."}\n\nRead one with getDocumentationFile (file=<name>, optionally section=<heading>).`);
  }

  const grouped = {};
  for (const item of blob.contents) {
    const s = sectionOf(item.content_type);
    (grouped[s] ??= []).push(item);
  }
  const metaDescriptions = new Map();
  if (blob.contents.some((c) => !shortDescription(c))) {
    // Roles and undocumented plugins have no doc_strings; the version metadata has a description
    try {
      const detail = await getVersionDetail(source, namespace, name, version);
      for (const c of detail.metadata?.contents || []) if (c.description) metaDescriptions.set(`${c.content_type}|${c.name}`, c.description);
    } catch {
      // descriptions are optional
    }
  }
  for (const s of SECTIONS.slice(1)) {
    if (!show(s)) continue;
    const items = grouped[s] || [];
    if (!items.length) {
      if (section) out.push(`## ${SECTION_TITLES[s]}\n\nNone in this collection.`);
      continue;
    }
    items.sort((a, b) => a.content_type.localeCompare(b.content_type) || a.content_name.localeCompare(b.content_name));
    const lines = items.map((i) => {
      const d = shortDescription(i) || metaDescriptions.get(`${i.content_type}|${i.content_name}`) || "";
      const type = s === "plugins" ? ` (${i.content_type})` : "";
      return `- \`${i.content_name}\`${type}${d ? `: ${d.replace(/\s+/g, " ")}` : ""}`;
    });
    out.push(`## ${SECTION_TITLES[s]} (${items.length})\n\n${lines.join("\n")}`);
  }
  out.push("Read one with getContentDoc (contentType, contentName); FQCN content names such as namespace.name.item also work.");
  return out.join("\n\n");
}

// --- getDocumentationFile ---

const bare = (n) => String(n).toLowerCase().replace(/\.(md|rst|txt|html?)$/, "");

export async function formatDocumentationFile(target, { section } = {}) {
  const { source, namespace, name } = target;
  const version = await resolveVersion(source, namespace, name, target.version);
  const blob = await getDocsBlob(source, namespace, name, version);
  const files = [
    ...(blob.collection_readme?.html ? [{ ...blob.collection_readme, name: blob.collection_readme.name || "README.md", readme: true }] : []),
    ...blob.documentation_files,
  ];
  const wanted = target.file;
  const file = !wanted
    ? files.find((f) => f.readme)
    : files.find((f) => f.name === wanted) || files.find((f) => bare(f.name) === bare(wanted)) || files.find((f) => bare(f.name).endsWith(`/${bare(wanted)}`));
  if (!file) {
    throw new Error(`${namespace}.${name} ${version} has no documentation file '${wanted ?? "README"}'. Files: ${files.map((f) => f.name).join(", ") || "none"}`);
  }
  const markdown = htmlMarkdown(file.html, uiUrl(source, namespace, name));
  const head = `${file.name} of \`${namespace}.${name}\` ${version} (source: ${source})`;
  if (!section) return `${head}\n\n${markdown}`;
  const part = extractSection(markdown, section);
  if (!part) {
    const o = outline(markdown, 6);
    throw new Error(`${file.name} has no section '${section}'. Headings:\n${o || "(none)"}`);
  }
  return `${head}, section "${section}"\n\n${part}`;
}

// --- getContentDoc ---

// Levenshtein distance, for "did you mean" suggestions
export function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

function findContent(blob, contentType, contentName, fqcn) {
  const type = normalizeContentType(contentType);
  const matches = blob.contents.filter((c) => c.content_name === contentName && (!type || c.content_type === type));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    // A module and its action plugin share a name; the module carries the documentation
    const documented = matches.filter((c) => c.doc_strings?.doc);
    if (documented.length === 1) return documented[0];
    throw new Error(`${fqcn} has several items named '${contentName}': ${matches.map((m) => m.content_type).join(", ")}. Pass contentType.`);
  }
  const lower = contentName.toLowerCase();
  const near = blob.contents.filter((c) => {
    const n = c.content_name.toLowerCase();
    return n.includes(lower) || lower.includes(n) || editDistance(n, lower) <= 2;
  })
    .slice(0, 20).map((c) => `${c.content_type} ${c.content_name}`);
  const sameName = blob.contents.filter((c) => c.content_name === contentName).map((c) => c.content_type);
  const hint = sameName.length ? ` It exists as: ${sameName.join(", ")}.` : near.length ? ` Similar: ${near.join("; ")}.` : " Call getCollectionDocs to list the contents.";
  throw new Error(`${fqcn} has no ${type || "content"} named '${contentName}'.${hint}`);
}

async function loadRoleSpec(target, version, role) {
  const { source, namespace, name } = target;
  const detail = await getVersionDetail(source, namespace, name, version);
  const manifest = detail.files?.files;
  if (Array.isArray(manifest) && !rolesWithSpecFiles(manifest).has(role)) return { spec: null, note: "The collection ships no meta/argument_specs.yml or defaults/main.yml for this role." };
  if (!detail.download_url) return { spec: null, note: "The collection has no download URL, so its role specs cannot be read." };
  const src = getSource(source);
  const roles = await getRoleSpecs(`${source}|${namespace}.${name}|${version}`, detail.download_url, {
    auth: src.auth,
    origin: src.origin,
    expectedSize: detail.artifact?.size,
  });
  const spec = roles[role] || null;
  return { spec, note: spec ? "" : "No argument spec or defaults were found for this role in the collection artifact." };
}

// Types whose documentation never comes from ansible-doc
const UNDOCUMENTED_TYPES = new Set(["module_utils", "doc_fragments", "action", "role", "playbook"]);

// Documentation for a plugin the hub has no doc_strings for, read from its source in the
// collection artifact. Returns null when the artifact has none.
async function loadSourceDoc(target, version, item) {
  const { source, namespace, name } = target;
  const detail = await getVersionDetail(source, namespace, name, version);
  const manifest = detail.files?.files;
  const paths = pluginDocPaths(item.content_type, item.content_name);
  if (Array.isArray(manifest) && !manifest.some((f) => paths.includes(f?.name))) return null;
  if (!detail.download_url) return null;
  const src = getSource(source);
  const artifact = await getArtifact(`${source}|${namespace}.${name}|${version}`, detail.download_url, {
    auth: src.auth,
    origin: src.origin,
    expectedSize: detail.artifact?.size,
  });
  return docFromArtifact(artifact, { namespace, name, contentType: item.content_type, contentName: item.content_name });
}

function roleReadme(blob, item, base) {
  if (item?.readme_html) return htmlMarkdown(item.readme_html, base);
  // Some collections publish role READMEs as documentation files (README_<role>.md)
  const file = blob.documentation_files.find((f) => bare(f.name) === `readme_${item.content_name.toLowerCase()}`);
  return file ? htmlMarkdown(file.html, base) : "";
}

export async function formatContentDoc(target, { section = "all", option, entryPoint } = {}) {
  const { source, namespace, name, contentName } = target;
  if (!contentName) throw new Error("Pass contentName (for example acme_account, or namespace.name.acme_account)");
  const version = await resolveVersion(source, namespace, name, target.version);
  const blob = await getDocsBlob(source, namespace, name, version);
  const fqcn = `${fqcnOf(target)}.${contentName}`;
  const item = findContent(blob, target.contentType, contentName, fqcnOf(target));
  const uiLink = uiUrl(source, namespace, name, `content/${item.content_type}/${item.content_name}/?version=${version}`);
  const base = uiUrl(source, namespace, name);
  const head = `Collection ${fqcnOf(target)} ${version} (source: ${source})`;

  if (item.content_type === "role") {
    const parts = [`${head}\n\nrole \`${fqcn}\`\nSource page: ${uiLink}`];
    const wantSpec = option || ["all", "parameters"].includes(section);
    if (wantSpec) {
      try {
        const { spec, note } = await loadRoleSpec(target, version, item.content_name);
        const rendered = spec ? formatRoleSpecs(fqcn, spec, { section, option, entryPoint }) : "";
        if (option) return `${parts[0]}\n\n${rendered}`;
        if (rendered) parts.push(rendered);
        if (note) parts.push(`## Role Variables\n\n${note}${section === "parameters" ? " Read the README (section readme) for the role's variables." : ""}`);
      } catch (err) {
        if (option || /^Role .* has no /.test(err.message)) throw err;
        parts.push(`## Role Variables\n\nCould not read the role's argument spec: ${err.message}`);
      }
    }
    if (["all", "readme", "synopsis"].includes(section)) {
      const readme = roleReadme(blob, item, base);
      parts.push(readme ? `## README\n\n${readme}` : "## README\n\nThe role has no README.");
    }
    if (parts.length === 1) parts.push(`Roles have no ${section} section; use section all, parameters, or readme.`);
    return parts.join("\n\n");
  }

  if (item.doc_strings?.doc) {
    return `${head}\n\n${formatPluginDoc(item, { fqcn, section, option, uiLink })}`;
  }

  let sourceNote = "";
  if (!UNDOCUMENTED_TYPES.has(item.content_type)) {
    try {
      const found = await loadSourceDoc(target, version, item);
      if (found) {
        const fragments = found.unresolvedFragments.length
          ? ` It also takes the options of these doc fragments from other collections, which are not shown: ${found.unresolvedFragments.map((f) => `\`${f}\``).join(", ")}.`
          : "";
        const note = `> Automation Hub has no generated documentation for this ${item.content_type}; this was read from \`${found.file}\` in the collection artifact, with this collection's doc fragments merged in.${fragments}`;
        return `${head}\n\n${note}\n\n${formatPluginDoc({ ...item, doc_strings: found.docStrings }, { fqcn, section, option, uiLink })}`;
      }
    } catch (err) {
      if (option) throw err;
      sourceNote = ` Reading it from the collection artifact failed: ${err.message}`;
    }
  }

  const why = {
    module_utils: "module_utils are shared Python code imported by modules; they have no user-facing documentation.",
    doc_fragments: "doc_fragments are shared option definitions; their options appear in the documentation of each module or plugin that extends them.",
    action: "Action plugins run on the controller on behalf of the module of the same name; read that module's documentation.",
  }[item.content_type] || "Automation Hub has no generated documentation for it, and the collection artifact has no DOCUMENTATION for it either (a file that defines several filters or tests documents each in its own file; check getCollectionDocs for those names).";
  const parts = [`${head}\n\n${item.content_type} \`${fqcn}\`\nSource page: ${uiLink}`, `No documentation: ${why}${sourceNote}`];
  if (item.readme_html) parts.push(`## README\n\n${htmlMarkdown(item.readme_html, base)}`);
  return parts.join("\n\n");
}
