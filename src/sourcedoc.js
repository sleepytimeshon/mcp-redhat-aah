// Read a plugin's documentation from its source in the collection artifact, for plugins whose
// docs blob entry has no doc_strings (the hub's import could not generate them). Ansible
// plugins document themselves in DOCUMENTATION, EXAMPLES, and RETURN strings in their Python
// file, or in a YAML sidecar file of the same name (common for filter and test plugins).
// Doc fragments from the same collection are merged in; fragments from other collections
// (ansible.builtin and others) are not in the artifact and are only named.

import { parse as parseYaml } from "yaml";
import { extractFiles } from "./tarball.js";

const YAML_OPTIONS = { logLevel: "silent", maxAliasCount: 1000 };

// The string assignments of a Python file: { NAME: text } for NAME = r"""...""" (also indented,
// as in doc fragment classes)
export function pythonDocStrings(source) {
  const out = {};
  const re = /^[ \t]*([A-Z_][A-Z0-9_]*)\s*=\s*[rRuU]{0,2}("""|''')([\s\S]*?)\2/gm;
  let m;
  while ((m = re.exec(source))) {
    if (!(m[1] in out)) out[m[1]] = m[3];
  }
  return out;
}

const parse = (text) => (text ? parseYaml(text, YAML_OPTIONS) : null);

function pluginDir(contentType) {
  return contentType === "module" ? "modules" : contentType;
}

// The artifact paths that may hold one plugin's documentation, preferred first
export function pluginDocPaths(contentType, contentName) {
  const base = `plugins/${pluginDir(contentType)}/${contentName.replace(/\./g, "/")}`;
  return [`${base}.yml`, `${base}.yaml`, `${base}.py`];
}

function mergeFragment(doc, fragment) {
  if (!fragment || typeof fragment !== "object") return;
  if (fragment.options && typeof fragment.options === "object") {
    const own = doc.options && typeof doc.options === "object" && !Array.isArray(doc.options) ? doc.options : {};
    doc.options = { ...fragment.options, ...own };
  }
  for (const key of ["notes", "requirements", "seealso"]) {
    if (fragment[key]) doc[key] = [...[].concat(doc[key] || []), ...[].concat(fragment[key])];
  }
  if (fragment.attributes && typeof fragment.attributes === "object") doc.attributes = { ...fragment.attributes, ...(doc.attributes || {}) };
}

// Build doc_strings for one plugin from an artifact buffer. Returns
// { docStrings, file, unresolvedFragments } or null when the artifact has no documentation for it.
export function docFromArtifact(tarGz, { namespace, name, contentType, contentName }) {
  const candidates = pluginDocPaths(contentType, contentName);
  const files = extractFiles(tarGz, (p) => candidates.includes(p) || /^plugins\/doc_fragments\/[^/]+\.py$/.test(p));
  let doc = null;
  let examples = "";
  let ret = null;
  let file = null;
  for (const path of candidates) {
    const text = files[path];
    if (text === undefined) continue;
    let parts;
    if (path.endsWith(".py")) {
      const s = pythonDocStrings(text);
      parts = { DOCUMENTATION: parse(s.DOCUMENTATION), EXAMPLES: s.EXAMPLES, RETURN: parse(s.RETURN) };
    } else {
      parts = parse(text) || {};
    }
    if (parts.DOCUMENTATION && typeof parts.DOCUMENTATION === "object") {
      doc = parts.DOCUMENTATION;
      examples = typeof parts.EXAMPLES === "string" ? parts.EXAMPLES : parts.EXAMPLES ? JSON.stringify(parts.EXAMPLES, null, 2) : "";
      ret = parts.RETURN && typeof parts.RETURN === "object" ? parts.RETURN : null;
      file = path;
      break;
    }
  }
  if (!doc) return null;

  const unresolved = [];
  const prefix = `${namespace}.${name}.`;
  for (const ref of [].concat(doc.extends_documentation_fragment || [])) {
    const fragmentName = String(ref);
    if (!fragmentName.startsWith(prefix)) {
      unresolved.push(fragmentName);
      continue;
    }
    const [fragment, variant] = fragmentName.slice(prefix.length).split(".");
    const source = files[`plugins/doc_fragments/${fragment}.py`];
    const text = source ? pythonDocStrings(source)[variant ? variant.toUpperCase() : "DOCUMENTATION"] : undefined;
    if (!text) {
      unresolved.push(fragmentName);
      continue;
    }
    try {
      mergeFragment(doc, parse(text));
    } catch {
      unresolved.push(fragmentName);
    }
  }
  return { docStrings: { doc, examples, return: ret }, file, unresolvedFragments: unresolved };
}
