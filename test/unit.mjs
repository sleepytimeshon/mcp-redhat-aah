#!/usr/bin/env node
// Offline tests of the API client, URL parsing, rendering, tarball reading, and the tool
// formatters, against synthetic fixtures with a stubbed fetch. Needs no network or credentials.

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { z } from "zod";
import {
  editDistance,
  formatCollection,
  formatContentDoc,
  formatDocsIndex,
  formatDocumentationFile,
  formatSearch,
  normalizeContentType,
  SECTIONS,
} from "../src/docs.js";
import { clearHubCache, parseHubUrl, resolveTarget, splitFqcn } from "../src/hub.js";
import { apiErrorText, apiRequest, caseInsensitiveEnum, clearTokenCache, paginate, SOURCES } from "../src/lib.js";
import { ansibleMarkup, CONTENT_SECTIONS, extractSection, findSpec, formatPluginDoc, formatRoleSpecs, outline } from "../src/render.js";
import { clearTarballCache, extractRoleSpecs, readTar, rolesWithSpecFiles } from "../src/tarball.js";

const fixture = async (name) => JSON.parse(await readFile(new URL(`fixtures/${name}`, import.meta.url), "utf8"));
const blob = await fixture("docs-blob.json");
const version = await fixture("version.json");
const collection = await fixture("collection.json");
const versions = await fixture("versions.json");
const search = await fixture("search.json");

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
  } catch (err) {
    console.error(`FAIL ${name}`);
    throw err;
  }
}

// --- A minimal tar writer for synthetic artifacts ---

function tarHeader(name, size, type = "0") {
  const h = Buffer.alloc(512);
  h.write(name.slice(0, 100), 0, "utf8");
  h.write("0000644\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  h.write("00000000000\0", 136);
  h.write("        ", 148);
  h.write(type, 156);
  h.write("ustar\0", 257);
  h.write("00", 263);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148);
  return h;
}
const pad = (buf) => Buffer.concat([buf, Buffer.alloc((512 - (buf.length % 512)) % 512)]);
function tar(entries) {
  const parts = [];
  for (const { name, body, pax } of entries) {
    const data = Buffer.from(body);
    if (pax) {
      const rec = ` path=${name}\n`;
      let len = rec.length + 2;
      len = `${len}${rec}`.length;
      const paxBody = Buffer.from(`${len}${rec}`);
      parts.push(tarHeader("PaxHeader", paxBody.length, "x"), pad(paxBody), tarHeader("truncated-name", data.length), pad(data));
    } else {
      parts.push(tarHeader(name, data.length), pad(data));
    }
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

const ARGUMENT_SPECS = `argument_specs:
  main:
    short_description: Configure the demo server
    description:
      - Installs the server.
    options:
      server_port:
        type: int
        default: 8080
        description: Listening port.
      server_users:
        type: list
        elements: dict
        description: Users to create.
        options:
          name:
            type: str
            required: true
            description: User name.
  upgrade:
    short_description: Upgrade the server
    options:
      server_version:
        type: str
        required: true
        description: Target version.
`;
const NODOC_PY = `from __future__ import annotations

DOCUMENTATION = r"""
name: nodoc
short_description: Inventory without generated docs
description: Reads hosts from a file.
extends_documentation_fragment:
  - example.demo.common_opts
  - example.demo.common_opts.extra
  - ansible.builtin.constructed
options:
  path:
    description: Hosts file.
    type: path
    required: true
  timeout:
    description: Own timeout wins over the fragment.
    type: int
    default: 5
"""

EXAMPLES = r"""
plugin: example.demo.nodoc
path: /etc/hosts.demo
"""
`;
const FRAGMENT_PY = `class ModuleDocFragment:
    DOCUMENTATION = r'''
options:
  timeout:
    description: Fragment timeout.
    type: int
    default: 30
  token:
    description: API token.
    type: str
notes:
  - Fragment note.
'''

    EXTRA = r'''
options:
  verbose:
    description: Extra output.
    type: bool
'''
`;
const artifact = gzipSync(tar([
  { name: "MANIFEST.json", body: "{}" },
  { name: "roles/server/meta/argument_specs.yml", body: ARGUMENT_SPECS },
  { name: "roles/server/defaults/main.yml", body: "server_port: 8080\n" },
  { name: "roles/client/defaults/main.yml", body: "client_enabled: true\nclient_servers:\n  - a.example\n  - b.example\nclient_secret: !unsafe '{{ raw }}'\n" },
  { name: "./roles/client/meta/main.yml", body: "galaxy_info:\n  author: x\n", pax: true },
  { name: "plugins/inventory/nodoc.py", body: NODOC_PY },
  { name: "plugins/doc_fragments/common_opts.py", body: FRAGMENT_PY },
]));

// --- Stubbed network ---

const calls = [];
function stubFetch(routes) {
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    calls.push({ url: u.href, headers: init.headers || {}, method: init.method || "GET" });
    for (const [pattern, handler] of routes) {
      if (pattern.test(u.href)) return handler(u, init);
    }
    return new Response(JSON.stringify({ errors: [{ detail: "Not found." }] }), { status: 404 });
  };
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const tokenRoute = [/sso\.redhat\.com/, () => json({ access_token: "access-1", expires_in: 900 })];
const hubRoutes = [
  tokenRoute,
  [/search\/collection-versions/, () => json(search)],
  [/index\/example\/demo\/versions\/2\.1\.0\/docs-blob\/$/, () => json(blob)],
  [/index\/example\/demo\/versions\/2\.1\.0\/$/, () => json(version)],
  [/index\/example\/demo\/versions\/\?/, () => json(versions)],
  [/index\/example\/demo\/$/, () => json(collection)],
  [/artifacts\/example-demo-2\.1\.0\.tar\.gz$/, () => new Response(null, { status: 302, headers: { location: "https://storage.example.invalid/blob?sig=1" } })],
  [/storage\.example\.invalid/, () => new Response(artifact, { status: 200, headers: { "content-length": String(artifact.length) } })],
];

function reset() {
  calls.length = 0;
  clearHubCache();
  clearTarballCache();
  clearTokenCache();
}

process.env.CONSOLE_TOKEN = "offline-test-token";

// --- URLs and targets ---

await test("parseHubUrl reads Galaxy and console UI URLs", () => {
  assert.deepEqual(parseHubUrl("https://galaxy.ansible.com/ui/repo/published/community/crypto/docs/"), { source: "galaxy", namespace: "community", name: "crypto", version: undefined });
  assert.deepEqual(parseHubUrl("https://galaxy.ansible.com/ui/repo/published/community/crypto/content/module/acme_account/"), { source: "galaxy", namespace: "community", name: "crypto", version: undefined, contentType: "module", contentName: "acme_account" });
  assert.deepEqual(parseHubUrl("https://galaxy.ansible.com/ui/repo/published/community/libvirt/content/inventory/libvirt/?version=2.3.0"), { source: "galaxy", namespace: "community", name: "libvirt", version: "2.3.0", contentType: "inventory", contentName: "libvirt" });
  assert.deepEqual(parseHubUrl("https://console.redhat.com/ansible/automation-hub/repo/validated/infra/ah_configuration/"), { source: "validated", namespace: "infra", name: "ah_configuration", version: undefined });
  assert.throws(() => parseHubUrl("https://example.com/x"), /Unsupported URL host/);
  assert.throws(() => parseHubUrl("https://console.redhat.com/ansible/automation-hub/repo/community/a/b/"), /Unsupported Automation Hub repository/);
});

await test("resolveTarget takes FQCN content names and explicit overrides", () => {
  const t = resolveTarget({ contentName: "community.crypto.acme_account", source: "galaxy" });
  assert.equal(t.namespace, "community");
  assert.equal(t.name, "crypto");
  assert.equal(t.contentName, "acme_account");
  const u = resolveTarget({ url: "https://galaxy.ansible.com/ui/repo/published/community/crypto/docs/", version: "3.0.0" });
  assert.equal(u.source, "galaxy");
  assert.equal(u.version, "3.0.0");
  assert.equal(resolveTarget({ collection: "a.b" }).source, "published");
  assert.throws(() => resolveTarget({}), /Name a collection/);
  assert.throws(() => splitFqcn("crypto"), /not a collection name/);
  assert.throws(() => splitFqcn("a/../b.c"), /not a collection name/);
});

await test("normalizeContentType and editDistance", () => {
  assert.equal(normalizeContentType("Modules"), "module");
  assert.equal(normalizeContentType("roles"), "role");
  assert.equal(normalizeContentType("plugins"), undefined);
  assert.equal(editDistance("acme_acount", "acme_account"), 1);
});

// --- Rendering ---

await test("ansibleMarkup converts semantic markup", () => {
  assert.equal(ansibleMarkup("I(x) B(y) C(z) V(v) M(a.b.c) U(https://u) L(t,https://l)"), "*x* **y** `z` `v` `a.b.c` https://u [t](https://l)");
  assert.equal(ansibleMarkup("O(a.b.c#module:opt) O(state=present) RV(rv)"), "`opt` (of module `a.b.c`) `state=present` `rv`");
});

await test("formatPluginDoc renders options, nested suboptions, choices, return values", () => {
  const item = blob.docs_blob.contents[0];
  const md = formatPluginDoc(item, { fqcn: "example.demo.widget" });
  assert.match(md, /module `example\.demo\.widget`: Manage widgets/);
  assert.match(md, /## Synopsis\n\nCreates and removes \*widgets\* with `widgetctl`\./);
  assert.match(md, /- \*\*name\*\* \(`str`, \*\*required\*\*\)/);
  assert.match(md, /Aliases: `widget_name`/);
  assert.match(md, /Default: `present`\. Choices: `present`, `absent`\./);
  assert.match(md, /Default: `""`/);
  assert.match(md, /  - \*\*host\*\* \(`str`, \*\*required\*\*\)/);
  assert.match(md, /Added in example\.demo 2\.1\.0\./);
  assert.match(md, /- `fast`: Skip validation\./);
  assert.match(md, /## Attributes\n\n- \*\*check_mode\*\*: support `full`/);
  assert.match(md, /## See Also\n\n- module `example\.demo\.gadget`: Manage gadgets\n- \[Upstream\]\(https:\/\/example\.invalid\/up\): Upstream docs/);
  assert.match(md, /```yaml\n- name: Create a widget/);
  assert.match(md, /  - \*\*id\*\* \(`int`, returned: always\)/);
  // Options are sorted by name
  assert.ok(md.indexOf("**label**") < md.indexOf("**name**"));
});

await test("formatPluginDoc selects sections and options", () => {
  const item = blob.docs_blob.contents[0];
  const ex = formatPluginDoc(item, { fqcn: "x", section: "examples" });
  assert.ok(ex.startsWith("## Examples"));
  assert.doesNotMatch(ex, /Parameters/);
  const opt = formatPluginDoc(item, { fqcn: "x", option: "provider.server" });
  assert.match(opt, /## Option provider\.host/);
  assert.doesNotMatch(opt, /\*\*port\*\*/);
  const rv = formatPluginDoc(item, { fqcn: "x", section: "return", option: "widget.id" });
  assert.match(rv, /## Return value widget\.id/);
  assert.throws(() => formatPluginDoc(item, { fqcn: "x", option: "provider.nope" }), /Available: state, name, label, provider, provider\.host, provider\.port, mode/);
  assert.equal(findSpec(item.doc_strings.doc.options, "widget_name").path, "name");
});

await test("outline and extractSection ignore headings inside code", () => {
  const md = "# Title\n\nx\n\n## Install\n\n```\n# not a heading\n```\n\n## Usage\n\nuse\n\n### Advanced\n\ndeep\n\n## License\n\nGPL";
  assert.equal(outline(md), "- Title\n  - Install\n  - Usage\n    - Advanced\n  - License");
  assert.equal(extractSection(md, "usage"), "## Usage\n\nuse\n\n### Advanced\n\ndeep");
  assert.equal(extractSection(md, "adv"), "### Advanced\n\ndeep");
  assert.equal(extractSection(md, "missing"), null);
});

// --- Tarballs ---

await test("readTar reads ustar and pax names; extractRoleSpecs parses role files", () => {
  const files = readTar(tar([{ name: "a/b.txt", body: "hi" }, { name: `${"d/".repeat(60)}long.yml`, body: "x: 1", pax: true }]), () => true);
  assert.equal(files["a/b.txt"].toString(), "hi");
  assert.equal(files[`${"d/".repeat(60)}long.yml`].toString(), "x: 1");
  const roles = extractRoleSpecs(artifact);
  assert.equal(roles.server.argumentSpecsFile, "roles/server/meta/argument_specs.yml");
  assert.equal(roles.server.argumentSpecs.main.options.server_port.default, 8080);
  assert.deepEqual(roles.client.defaults.client_servers, ["a.example", "b.example"]);
  assert.equal(roles.client.argumentSpecs, undefined);
  assert.deepEqual([...rolesWithSpecFiles(version.files.files)].sort(), ["client", "server"]);
});

await test("formatRoleSpecs renders entry points, options, and the defaults fallback", () => {
  const roles = extractRoleSpecs(artifact);
  const md = formatRoleSpecs("example.demo.server", roles.server);
  assert.match(md, /### Entry point `main`: Configure the demo server/);
  assert.match(md, /- \*\*server_users\*\* \(`list of dict`\)/);
  assert.match(md, /  - \*\*name\*\* \(`str`, \*\*required\*\*\)/);
  assert.match(md, /### Entry point `upgrade`/);
  assert.match(formatRoleSpecs("r", roles.server, { option: "server_version" }), /entry point upgrade/);
  assert.doesNotMatch(formatRoleSpecs("r", roles.server, { entryPoint: "main" }), /upgrade/);
  assert.throws(() => formatRoleSpecs("r", roles.server, { entryPoint: "x" }), /Entry points: main, upgrade/);
  const d = formatRoleSpecs("example.demo.client", roles.client);
  assert.match(d, /undocumented defaults, no argument spec/);
  assert.match(d, /client_servers:\n  - a\.example/);
});

// --- API client ---

await test("apiRequest sends the token to console only and retries a 401 once", async () => {
  reset();
  let first = true;
  stubFetch([
    tokenRoute,
    [/console\.redhat\.com/, () => {
      if (first) {
        first = false;
        return json({ errors: [{ detail: "expired" }] }, 401);
      }
      return json({ ok: true });
    }],
    [/galaxy\.ansible\.com/, () => json({ ok: "galaxy" })],
  ]);
  assert.deepEqual(await apiRequest(SOURCES.published, "v3/x/", { query: { repository_name: ["published", "validated"], empty: "" } }), { ok: true });
  const hub = calls.filter((c) => c.url.includes("console"));
  assert.equal(hub.length, 2);
  assert.equal(hub[0].url, "https://console.redhat.com/api/automation-hub/v3/x/?repository_name=published&repository_name=validated");
  assert.equal(hub[1].headers.Authorization, "Bearer access-1");
  assert.equal(calls.filter((c) => c.url.includes("sso")).length, 2);
  await apiRequest(SOURCES.galaxy, "v3/y/");
  const g = calls.find((c) => c.url.includes("galaxy"));
  assert.equal(g.url, "https://galaxy.ansible.com/api/v3/y/");
  assert.equal(g.headers.Authorization, undefined);
});

await test("apiRequest without CONSOLE_TOKEN names the token page", async () => {
  reset();
  const saved = process.env.CONSOLE_TOKEN;
  delete process.env.CONSOLE_TOKEN;
  try {
    await assert.rejects(apiRequest(SOURCES.validated, "v3/"), /console\.redhat\.com\/ansible\/automation-hub\/token/);
  } finally {
    process.env.CONSOLE_TOKEN = saved;
  }
});

await test("apiErrorText reads gateway and DRF errors", () => {
  assert.equal(apiErrorText('{"errors":[{"detail":"Missing Authentication","status":401}]}'), "Missing Authentication");
  assert.equal(apiErrorText('{"detail":"Not found."}'), "Not found.");
  assert.equal(apiErrorText("plain"), "plain");
});

// --- Tool formatters ---

await test("formatSearch searches published and validated in one request", async () => {
  reset();
  stubFetch(hubRoutes);
  const md = await formatSearch({ sources: ["published", "validated"], keywords: "demo", tags: ["a", "b"], highestOnly: true, maxResults: 20, page: 0 });
  const req = calls.find((c) => c.url.includes("search"));
  const q = new URL(req.url).searchParams;
  assert.deepEqual(q.getAll("repository_name"), ["published", "validated"]);
  assert.equal(q.get("tags"), "a,b");
  assert.equal(q.get("is_highest"), "true");
  assert.match(md, /\*\*example\.demo\*\* 2\.1\.0 \[source: published\] \(signed, requires ansible >=2\.16\.0\)/);
  assert.match(md, /\*\*example\.patterns\*\* 1\.0\.0 \[source: validated\] \(DEPRECATED\)/);
});

await test("formatCollection shows metadata, dependencies, contents, versions", async () => {
  reset();
  stubFetch(hubRoutes);
  const md = await formatCollection({ source: "published", namespace: "example", name: "demo" });
  assert.match(md, /Collection `example\.demo` version 2\.1\.0 from Red Hat Automation Hub \(Certified\)/);
  assert.match(md, /- ansible\.utils >=3\.0\.0/);
  assert.match(md, /inventory: 2, module: 1, module_utils: 1, role: 2/);
  assert.match(md, /- 2\.0\.0 \(2026-01-01\), requires ansible-core >=2\.15\.0/);
  assert.match(md, /Signed \(1 signature\)/);
});

await test("formatDocsIndex groups contents like the web UI", async () => {
  reset();
  stubFetch(hubRoutes);
  const md = await formatDocsIndex({ source: "published", namespace: "example", name: "demo" });
  assert.match(md, /## Documentation\n\n- \*\*README\.md\*\* \(the collection README\)\n {4}- Demo Collection\n {6}- Installation/);
  assert.match(md, /- \*\*guide\.md\*\*\n {4}- Guide/);
  assert.match(md, /## Modules \(1\)\n\n- `widget`: Manage widgets/);
  assert.match(md, /## Plugins \(1\)\n\n- `widget` \(action\)/);
  assert.match(md, /## Inventory \(2\)\n\n- `hosts`: Demo inventory source/);
  assert.match(md, /## Role \(2\)\n\n- `client`: Configure the demo client\n- `server`: Configure the demo server/);
  assert.match(md, /## Module_utils \(1\)/);
  const roles = await formatDocsIndex({ source: "published", namespace: "example", name: "demo" }, { section: "playbooks" });
  assert.match(roles, /## Playbooks\n\nNone in this collection\./);
});

await test("formatDocumentationFile returns files and sections", async () => {
  reset();
  stubFetch(hubRoutes);
  const t = { source: "published", namespace: "example", name: "demo" };
  const readme = await formatDocumentationFile(t);
  assert.match(readme, /# Demo Collection/);
  assert.match(readme, /\[the guide\]\(https:\/\/console\.redhat\.com\/ansible\/automation-hub\/repo\/published\/example\/demo\/docs\/guide\.md\)/);
  assert.match(await formatDocumentationFile({ ...t, file: "guide" }), /## Setup/);
  const usage = await formatDocumentationFile(t, { section: "Usage" });
  assert.match(usage, /## Usage[\s\S]*### Advanced usage/);
  assert.doesNotMatch(usage, /License/);
  await assert.rejects(formatDocumentationFile(t, { section: "nope" }), /Headings:\n- Demo Collection/);
  await assert.rejects(formatDocumentationFile({ ...t, file: "missing.md" }), /Files: README\.md, guide\.md/);
});

await test("formatContentDoc documents modules, plugins, and undocumented types", async () => {
  reset();
  stubFetch(hubRoutes);
  const t = { source: "published", namespace: "example", name: "demo" };
  const mod = await formatContentDoc({ ...t, contentName: "widget" });
  assert.match(mod, /module `example\.demo\.widget`/);
  assert.match(mod, /Source page: https:\/\/console\.redhat\.com\/ansible\/automation-hub\/repo\/published\/example\/demo\/content\/module\/widget\/\?version=2\.1\.0/);
  const inv = await formatContentDoc({ ...t, contentName: "hosts", contentType: "inventory" });
  assert.match(inv, /Set by: env `DEMO_PLUGIN`\./);
  const action = await formatContentDoc({ ...t, contentName: "widget", contentType: "action" });
  assert.match(action, /No documentation: Action plugins/);
  await assert.rejects(formatContentDoc({ ...t, contentName: "widgte" }), /Similar: module widget; action widget/);
  await assert.rejects(formatContentDoc({ ...t, contentName: "server", contentType: "module" }), /It exists as: role/);
});

await test("formatContentDoc reads role specs from the artifact without leaking the token", async () => {
  reset();
  stubFetch(hubRoutes);
  const t = { source: "published", namespace: "example", name: "demo" };
  const role = await formatContentDoc({ ...t, contentName: "server", contentType: "role" });
  assert.match(role, /## Role Variables \(argument spec, from roles\/server\/meta\/argument_specs\.yml\)/);
  assert.match(role, /- \*\*server_port\*\* \(`int`\)/);
  assert.match(role, /## README\n\n# server role/);
  const download = calls.find((c) => c.url.includes("artifacts"));
  const storage = calls.find((c) => c.url.includes("storage.example.invalid"));
  assert.equal(download.headers.Authorization, "Bearer access-1");
  assert.equal(storage.headers.Authorization, undefined);
  // The artifact is read once per collection version
  await formatContentDoc({ ...t, contentName: "client" });
  assert.equal(calls.filter((c) => c.url.includes("storage.example.invalid")).length, 1);
  const client = await formatContentDoc({ ...t, contentName: "client" }, { section: "parameters" });
  assert.match(client, /undocumented defaults/);
  assert.doesNotMatch(client, /## README/);
  const readmeOnly = await formatContentDoc({ ...t, contentName: "client" }, { section: "readme" });
  assert.match(readmeOnly, /# client role/);
  assert.match(await formatContentDoc({ ...t, contentName: "server" }, { option: "server_users.name" }), /## Option server_users\.name \(entry point main\)/);
});

await test("formatContentDoc reads undocumented plugins from source, merging fragments", async () => {
  reset();
  stubFetch(hubRoutes);
  const md = await formatContentDoc({ source: "published", namespace: "example", name: "demo", contentName: "nodoc" });
  assert.match(md, /read from `plugins\/inventory\/nodoc\.py`/);
  assert.match(md, /not shown: `ansible\.builtin\.constructed`/);
  assert.match(md, /- \*\*path\*\* \(`path`, \*\*required\*\*\)/);
  assert.match(md, /- \*\*token\*\* \(`str`\)/);
  assert.match(md, /- \*\*verbose\*\* \(`bool`\)/);
  assert.match(md, /Own timeout wins over the fragment\.\n\n  Default: `5`/);
  assert.match(md, /- Fragment note\./);
  assert.match(md, /```yaml\nplugin: example\.demo\.nodoc/);
});

await test("paginate marks truncation", () => {
  assert.match(paginate("abcdef", 0, 4, "t"), /\[truncated: showing chars 0-4 of 6\. Call again with offset=4/);
});

await test("caseInsensitiveEnum accepts any case and keeps the enum in the schema", () => {
  const section = caseInsensitiveEnum(SECTIONS).optional();
  assert.equal(section.parse("Modules"), "modules");
  assert.equal(section.parse("DOC_FRAGMENTS"), "doc_fragments");
  assert.equal(section.parse(undefined), undefined);
  assert.equal(section.safeParse("nope").success, false);
  assert.deepEqual(z.toJSONSchema(caseInsensitiveEnum(SECTIONS), { io: "input" }).enum, SECTIONS);
  const contentSection = caseInsensitiveEnum(CONTENT_SECTIONS).optional().default("all");
  assert.equal(contentSection.parse("Parameters"), "parameters");
  assert.equal(contentSection.parse(undefined), "all");
});

console.log(`ok: ${passed} unit tests passed`);
