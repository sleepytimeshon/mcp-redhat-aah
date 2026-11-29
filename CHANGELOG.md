# Changelog

All notable changes to this project are documented in this file. The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [2.1.0] - 2026-11-29

### Changed
- `getCollectionDocs` and `getContentDoc` accept `section` in any case, for example `Modules` or `Parameters` as the headings print them.

## [2.0.0] - 2026-11-29

### Changed
- Breaking: the Automation Hub offline token is read from `CONSOLE_TOKEN` instead of `AAH_TOKEN`. Rename the variable in your shell profile or MCP client configuration; `AAH_TOKEN` is no longer read.

## [1.0.0] - 2026-11-28

### Added
- `searchCollections` tool: search collections by keywords, namespace, name, tags, deprecation, and signing across Red Hat Certified (`published`), Ansible validated (`validated`), and community Galaxy (`galaxy`) content.
- `getCollection` tool: a collection version's metadata, dependencies, links, content counts, and recent versions.
- `getCollectionDocs` tool: a collection's documentation index (README and documentation files with heading outlines, then Modules, Plugins, Inventory, Role, Playbooks, Doc_fragments, and Module_utils).
- `getDocumentationFile` tool: the README or a documentation file as Markdown, whole or one section by heading.
- `getContentDoc` tool: a module's or plugin's full documentation (synopsis, requirements, parameters with suboptions, attributes, notes, see also, examples, return values), one section, or one option by dotted path; a role's argument spec from the collection artifact, or its defaults when it has none, and its README.
- When the hub has no generated documentation for a plugin, `getContentDoc` reads it from the plugin's source in the collection artifact and merges in the collection's own doc fragments.
- Collection web page URLs from galaxy.ansible.com and console.redhat.com are accepted in place of collection, source, and version.
- `AAH_TOKEN` authentication (an Automation Hub offline token) for the console.redhat.com sources; Galaxy needs no token.

[Unreleased]: https://github.com/sleepytimeshon/mcp-redhat-aah/compare/v2.1.0...HEAD
[2.1.0]: https://www.npmjs.com/package/mcp-redhat-aah/v/2.1.0
[2.0.0]: https://www.npmjs.com/package/mcp-redhat-aah/v/2.0.0
[1.0.0]: https://www.npmjs.com/package/mcp-redhat-aah/v/1.0.0
