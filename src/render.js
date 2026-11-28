// Render collection documentation as Markdown for a language model: module and plugin
// documentation (ansible-doc output stored in the docs blob), role argument specs and defaults,
// and section selection within Markdown documents.

import { stringify as stringifyYaml } from "yaml";

// --- Ansible documentation markup ---

// Convert Ansible's semantic markup (I(), B(), C(), M(), O(), V(), RV(), E(), P(), L(), U(), R())
// to Markdown
export function ansibleMarkup(text) {
  if (typeof text !== "string") return text === undefined || text === null ? "" : String(text);
  const ref = (value) => {
    // O(fqcn#type:option) and RV(fqcn#type:value) name an option of another plugin
    const m = value.match(/^([\w.]+)#(\w+):(.+)$/);
    return m ? `\`${m[3]}\` (of ${m[2]} \`${m[1]}\`)` : `\`${value}\``;
  };
  return text
    .replace(/\bHORIZONTALLINE\b/g, "\n---\n")
    .replace(/\bL\(([^(),]+),\s*([^()\s]+)\)/g, "[$1]($2)")
    .replace(/\bR\(([^(),]+),\s*([^()\s]+)\)/g, "$1")
    .replace(/\bU\(([^()\s]+)\)/g, "$1")
    .replace(/\bI\(([^()]*)\)/g, "*$1*")
    .replace(/\bB\(([^()]*)\)/g, "**$1**")
    .replace(/\b(?:C|V|E)\(([^()]*)\)/g, "`$1`")
    .replace(/\bM\(([^()]*)\)/g, "`$1`")
    .replace(/\bP\(([\w.]+)#(\w+)\)/g, "$2 `$1`")
    .replace(/\b(?:O|RV)\(([^()]*)\)/g, (_, v) => ref(v));
}

// A description is a string or a list of paragraphs
export function describe(value) {
  if (Array.isArray(value)) return value.map((p) => ansibleMarkup(typeof p === "string" ? p : JSON.stringify(p)).trim()).filter(Boolean).join("\n\n");
  return ansibleMarkup(value).trim();
}

export function formatValue(value) {
  if (value === "") return '`""`';
  if (typeof value === "string") return value.includes("`") ? `\`\` ${value} \`\`` : `\`${value}\``;
  const json = JSON.stringify(value);
  return json === undefined ? "" : `\`${json}\``;
}

const indent = (text, pad) => text.split("\n").map((l) => (l ? pad + l : l)).join("\n");
const list = (value) => (Array.isArray(value) ? value : value === undefined || value === null || value === "" ? [] : [value]);

// Options and return values come as a list of { name, ... } (galaxy-importer's form) or as a
// mapping of name to spec (ansible-doc and argument_specs.yml form)
export function normalizeSpecs(specs) {
  if (Array.isArray(specs)) return specs.filter((s) => s && typeof s === "object");
  if (specs && typeof specs === "object") return Object.entries(specs).map(([name, spec]) => ({ name, ...(spec && typeof spec === "object" ? spec : {}) }));
  return [];
}

function typeText(spec) {
  const type = spec.type || "str";
  return type === "list" && spec.elements ? `list of ${spec.elements}` : type;
}

function choicesText(choices) {
  if (Array.isArray(choices)) return choices.map(formatValue).join(", ");
  if (choices && typeof choices === "object") return Object.keys(choices).map(formatValue).join(", ");
  return "";
}

function choiceDescriptions(choices) {
  if (!choices || Array.isArray(choices) || typeof choices !== "object") return "";
  return Object.entries(choices).map(([k, v]) => `- ${formatValue(k)}: ${describe(v)}`).join("\n");
}

function addedText(spec) {
  if (!spec.version_added) return "";
  const where = spec.version_added_collection && spec.version_added_collection !== "ansible.builtin" ? `${spec.version_added_collection} ` : "";
  return `Added in ${where}${spec.version_added}.`;
}

// --- Options ---

function renderOption(spec, depth) {
  const facts = [`\`${typeText(spec)}\``];
  if (spec.required) facts.push("**required**");
  const details = [];
  if (spec.default !== undefined && spec.default !== null) details.push(`Default: ${formatValue(spec.default)}.`);
  if (spec.choices) details.push(`Choices: ${choicesText(spec.choices)}.`);
  if (spec.aliases?.length) details.push(`Aliases: ${spec.aliases.map((a) => `\`${a}\``).join(", ")}.`);
  if (spec.no_log) details.push("Not logged (no_log).");
  const added = addedText(spec);
  if (added) details.push(added);
  if (spec.deprecated) details.push(`**Deprecated:** ${describe(spec.deprecated.why || spec.deprecated)}`);
  const env = list(spec.env).map((e) => `env \`${e.name}\``);
  const ini = list(spec.ini).map((i) => `ini \`[${i.section}] ${i.key}\``);
  const vars = list(spec.vars).map((v) => `var \`${v.name}\``);
  const keyword = list(spec.keyword).map((k) => `keyword \`${k.name}\``);
  const cli = list(spec.cli).map((c) => `cli \`--${c.option || c.name}\``);
  const settings = [...env, ...ini, ...vars, ...keyword, ...cli];
  if (settings.length) details.push(`Set by: ${settings.join(", ")}.`);

  let out = `- **${spec.name}** (${facts.join(", ")})`;
  const body = [describe(spec.description), details.join(" "), choiceDescriptions(spec.choices)].filter(Boolean).join("\n\n");
  if (body) out += `\n${indent(body, "  ")}`;
  const children = normalizeSpecs(spec.suboptions || spec.options);
  if (children.length) out += `\n${indent(renderOptions(children, depth + 1), "  ")}`;
  return out;
}

export function renderOptions(specs, depth = 0) {
  return normalizeSpecs(specs)
    .sort((a, b) => String(a.name).localeCompare(String(b.name)))
    .map((s) => renderOption(s, depth))
    .join("\n");
}

// Find one option by dotted path through suboptions (or return values through contains),
// matching names and aliases. Returns { spec, path } or null.
export function findSpec(specs, path, childKey = "suboptions") {
  const parts = String(path).split(".").filter(Boolean);
  let current = normalizeSpecs(specs);
  let found = null;
  const names = [];
  for (const part of parts) {
    found = current.find((s) => s.name === part) || current.find((s) => (s.aliases || []).includes(part));
    if (!found) return null;
    names.push(found.name);
    current = normalizeSpecs(found[childKey] || (childKey === "suboptions" ? found.options : undefined));
  }
  return found ? { spec: found, path: names.join(".") } : null;
}

export function specNames(specs, childKey = "suboptions", prefix = "") {
  const out = [];
  for (const s of normalizeSpecs(specs)) {
    const name = prefix ? `${prefix}.${s.name}` : s.name;
    out.push(name);
    out.push(...specNames(s[childKey] || (childKey === "suboptions" ? s.options : undefined), childKey, name));
  }
  return out;
}

// --- Return values ---

function renderReturnValue(spec, depth) {
  const facts = [`\`${typeText(spec)}\``];
  if (spec.returned) facts.push(`returned: ${describe(spec.returned)}`);
  const details = [];
  const added = addedText(spec);
  if (added) details.push(added);
  if (spec.sample !== undefined) {
    const sample = typeof spec.sample === "string" ? spec.sample : JSON.stringify(spec.sample, null, 2);
    details.push(sample.includes("\n") || sample.length > 80 ? `Sample:\n\`\`\`\n${sample.slice(0, 2000)}\n\`\`\`` : `Sample: ${formatValue(spec.sample)}`);
  }
  let out = `- **${spec.name}** (${facts.join(", ")})`;
  const body = [describe(spec.description), ...details].filter(Boolean).join("\n\n");
  if (body) out += `\n${indent(body, "  ")}`;
  const children = normalizeSpecs(spec.contains);
  if (children.length) out += `\n${indent(renderReturnValues(children, depth + 1), "  ")}`;
  return out;
}

export function renderReturnValues(specs, depth = 0) {
  return normalizeSpecs(specs)
    .sort((a, b) => String(a.name).localeCompare(String(b.name)))
    .map((s) => renderReturnValue(s, depth))
    .join("\n");
}

// --- Attributes, see also, requirements ---

function renderAttributes(attributes) {
  if (!attributes || typeof attributes !== "object") return "";
  return Object.entries(attributes).map(([name, a]) => {
    const head = `- **${name}**: support ${formatValue(a?.support ?? "unknown")}${a?.platforms ? `, platforms ${formatValue(a.platforms)}` : ""}`;
    const body = [describe(a?.description), describe(a?.details)].filter(Boolean).join("\n\n");
    return body ? `${head}\n${indent(body, "  ")}` : head;
  }).join("\n");
}

function renderSeeAlso(seealso) {
  return list(seealso).map((s) => {
    const desc = describe(s.description);
    let head;
    if (s.module) head = `module \`${s.module}\``;
    else if (s.plugin) head = `${s.plugin_type || "plugin"} \`${s.plugin}\``;
    else if (s.ref) head = describe(s.name || s.ref);
    else if (s.link) head = `[${describe(s.name || s.link)}](${s.link})`;
    else head = describe(s.name);
    return `- ${head}${desc ? `: ${desc}` : ""}`;
  }).join("\n");
}

const bullets = (items) => list(items).map((i) => `- ${describe(i)}`).join("\n");

// --- Modules and plugins ---

export const CONTENT_SECTIONS = ["all", "synopsis", "parameters", "attributes", "notes", "seealso", "examples", "return", "readme"];

// Render one module's or plugin's doc_strings ({ doc, examples, return, metadata })
export function formatPluginDoc(item, { fqcn, section = "all", option, uiLink } = {}) {
  const ds = item.doc_strings || {};
  const doc = ds.doc || {};
  const out = [];
  const want = (s) => section === "all" || section === s;

  if (option) {
    const inReturn = section === "return";
    const specs = inReturn ? ds.return : doc.options;
    const hit = findSpec(specs, option, inReturn ? "contains" : "suboptions");
    if (!hit) {
      const names = specNames(specs, inReturn ? "contains" : "suboptions");
      throw new Error(`${fqcn} has no ${inReturn ? "return value" : "option"} '${option}'. Available: ${names.join(", ") || "none"}`);
    }
    out.push(`## ${inReturn ? "Return value" : "Option"} ${hit.path}`);
    out.push(inReturn ? renderReturnValues([hit.spec]) : renderOptions([hit.spec]));
    return out.join("\n\n");
  }

  if (want("synopsis")) {
    out.push(`${item.content_type} \`${fqcn}\`${doc.short_description ? `: ${describe(doc.short_description)}` : ""}`);
    const meta = [];
    if (doc.version_added) meta.push(addedText(doc));
    if (uiLink) meta.push(`Source page: ${uiLink}`);
    if (meta.length) out.push(meta.join("\n"));
    if (doc.deprecated) {
      const d = doc.deprecated;
      out.push(`> **Deprecated:** ${describe(d.why)}${d.alternative ? ` Alternative: ${describe(d.alternative)}.` : ""}${d.removed_in || d.removed_at_date ? ` Removal: ${d.removed_in || d.removed_at_date}.` : ""}`);
    }
    if (doc.description) out.push(`## Synopsis\n\n${describe(doc.description)}`);
    if (doc.requirements) out.push(`## Requirements\n\n${bullets(doc.requirements)}`);
  }
  if (want("parameters")) {
    const opts = normalizeSpecs(doc.options);
    if (opts.length) out.push(`## Parameters\n\n${renderOptions(opts)}`);
    else if (section === "parameters") out.push("## Parameters\n\nNone.");
  }
  if (want("attributes") && doc.attributes) out.push(`## Attributes\n\n${renderAttributes(doc.attributes)}`);
  if (want("notes") && doc.notes) out.push(`## Notes\n\n${bullets(doc.notes)}`);
  if (want("seealso") && doc.seealso) out.push(`## See Also\n\n${renderSeeAlso(doc.seealso)}`);
  if (want("examples") && ds.examples) {
    const ex = String(ds.examples).replace(/^\s*\n|\s+$/g, "");
    out.push(`## Examples\n\n\`\`\`yaml\n${ex}\n\`\`\``);
  }
  if (want("return")) {
    const rv = normalizeSpecs(ds.return);
    if (rv.length) out.push(`## Return Values\n\n${renderReturnValues(rv)}`);
    else if (section === "return") out.push("## Return Values\n\nNone documented.");
  }
  if (want("synopsis") && doc.author) out.push(`## Authors\n\n${bullets(doc.author)}`);
  if (out.length === 0) out.push(`The documentation of \`${fqcn}\` has no ${section} section.`);
  return out.join("\n\n");
}

// --- Roles ---

// Render a role's argument spec (entry points with options), falling back to its defaults
export function formatRoleSpecs(role, spec, { section = "all", option, entryPoint } = {}) {
  const out = [];
  const entries = spec?.argumentSpecs && typeof spec.argumentSpecs === "object" ? spec.argumentSpecs : null;
  if (entries) {
    const names = Object.keys(entries);
    const selected = entryPoint ? names.filter((n) => n === entryPoint) : names;
    if (entryPoint && selected.length === 0) throw new Error(`Role ${role} has no entry point '${entryPoint}'. Entry points: ${names.join(", ")}`);
    if (option) {
      for (const n of [...selected].sort((a, b) => (a === "main" ? -1 : b === "main" ? 1 : 0))) {
        const hit = findSpec(entries[n]?.options, option);
        if (hit) return `## Option ${hit.path} (entry point ${n})\n\n${renderOptions([hit.spec])}`;
      }
      const all = selected.flatMap((n) => specNames(entries[n]?.options));
      throw new Error(`Role ${role} has no option '${option}'. Available: ${[...new Set(all)].join(", ") || "none"}`);
    }
    out.push(`## Role Variables (argument spec, from ${spec.argumentSpecsFile})`);
    for (const n of selected) {
      const e = entries[n] || {};
      const parts = [`### Entry point \`${n}\`${e.short_description ? `: ${describe(e.short_description)}` : ""}`];
      if (e.description) parts.push(describe(e.description));
      if (e.author) parts.push(`Authors: ${list(e.author).map(describe).join(", ")}`);
      const opts = normalizeSpecs(e.options);
      parts.push(opts.length ? renderOptions(opts) : "No options.");
      out.push(parts.join("\n\n"));
    }
  } else if (spec?.defaults) {
    if (option) {
      if (!(option in spec.defaults)) throw new Error(`Role ${role} has no default variable '${option}'. Defaults: ${Object.keys(spec.defaults).join(", ")}`);
      return `## Default ${option}\n\n\`\`\`yaml\n${stringifyYaml({ [option]: spec.defaults[option] }).trimEnd()}\n\`\`\``;
    }
    out.push(`## Role Variables (undocumented defaults, no argument spec; from ${spec.defaultsFile})\n\nThis role has no meta/argument_specs.yml, so these are only the variables it sets defaults for; read the README for their meaning and any required variables without defaults.`);
    out.push(formatDefaults(spec.defaults));
  } else if (option) {
    throw new Error(`Role ${role} has no argument spec or defaults to look up '${option}' in; read its README (section readme)`);
  }
  if (spec?.errors?.length) out.push(`Could not parse: ${spec.errors.join("; ")}`);
  return out.join("\n\n");
}

const MAX_DEFAULT_CHARS = 1500;

export function formatDefaults(defaults) {
  return Object.entries(defaults).map(([name, value]) => {
    let text = stringifyYaml({ [name]: value }).trimEnd();
    if (text.length > MAX_DEFAULT_CHARS) text = `${text.slice(0, MAX_DEFAULT_CHARS)}\n# ... (value truncated; use option="${name}" for all of it)`;
    return `\`\`\`yaml\n${text}\n\`\`\``;
  }).join("\n");
}

// --- Markdown sections ---

// Headings of a Markdown document, skipping fenced code: [{ level, text, line }]
export function headings(markdown) {
  const out = [];
  let fence = null;
  markdown.split("\n").forEach((line, i) => {
    const f = line.match(/^(```|~~~)/);
    if (f) {
      if (!fence) fence = f[1];
      else if (line.startsWith(fence)) fence = null;
      return;
    }
    if (fence) return;
    const m = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (m) out.push({ level: m[1].length, text: m[2], line: i });
  });
  return out;
}

const plain = (s) => String(s).replace(/\]\([^)]*\)/g, "]").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function outline(markdown, maxLevel = 3) {
  const hs = headings(markdown);
  if (hs.length === 0) return "";
  const min = Math.min(...hs.map((h) => h.level));
  return hs.filter((h) => h.level - min < maxLevel)
    .map((h) => `${"  ".repeat(h.level - min)}- ${h.text}`).join("\n");
}

// The part of a Markdown document under one heading, up to the next heading of the same or a
// higher level. Matches the heading text exactly first, then by prefix, ignoring case and
// formatting. Returns null when no heading matches.
export function extractSection(markdown, heading) {
  const hs = headings(markdown);
  const want = plain(heading);
  const hit = hs.find((h) => plain(h.text) === want) || hs.find((h) => plain(h.text).startsWith(want)) || hs.find((h) => plain(h.text).includes(want));
  if (!hit) return null;
  const lines = markdown.split("\n");
  const next = hs.find((h) => h.line > hit.line && h.level <= hit.level);
  return lines.slice(hit.line, next ? next.line : lines.length).join("\n").trim();
}
