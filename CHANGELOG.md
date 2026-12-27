# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

> Console (UI) changes are tracked separately in [`client/CHANGELOG.md`](client/CHANGELOG.md).

## [0.5.1] - 2026-12-27

### Fixed
- **A `path` that is a full URL is used as it is.** It was added to the end of `base_url`, so those calls went to a broken address and failed with a 404. This broke 4 of the 6 tools in heku hub's Open-Meteo config.
- **A tool's own `base_url` is no longer dropped** when its config file loads. It must be a full `http(s)` URL.
- A `path` without a leading slash is joined to `base_url` with one.
- Query arguments are added with `&` when the path already has a query string.

### Security
- The config's `auth` is only sent to the host in the connector's `base_url`. A tool on another host is called without credentials.

## [0.5.0] - 2026-12-26

### Breaking
- **`search` returns a different shape** — `{ matches: [{ tool, about, args }], more }` instead of `exact` / `partial` / `description` / `related` buckets of full definitions. Results are ranked and limited (default 5, max 20). An exact tool name returns that one tool in more detail.
- **`list_tools` and `get_tool` return signatures**, not full definitions, and `list_tools` is paged (`offset`, `limit`, `next_offset`). Use `get_config` for a tool's raw definition.
- **Every failure has the same shape** — `{ error, message, retry, next, detail? }`, where `retry` is `fix_args`, `wait`, `check_first` or `no`.
- **Unknown argument names are rejected** instead of silently ignored (`validate_input: false` still opts out).
- **Responses are compact JSON and capped** at 32,000 characters; whole array items are dropped and the total is reported. Set `max_response_chars` on a config to change it, or `0` to turn it off.
- **SQLite needs `better-sqlite3` installed** alongside heku (`npm install better-sqlite3`).

### Fixed
- **Config Write Lock bypass** — nesting `invoke` inside `invoke` got past the lock.
- SQL configs with credentials never connected. Credentials added after startup now work without a restart (SQL and MongoDB).
- Postgres query timeouts were not applied.
- `{{param}}` in HTTP paths was sent literally.
- An empty 201/204 response was reported as an error.
- GraphQL errors alongside `null` data were reported as success.
- Empty lists disappeared from responses, leaving `{}`.
- SQLite could not load its native binding from the published package.

### Changed
- **Startup no longer waits for discovery** — GraphQL, gRPC and MCP configs load in the background. Calling one that is still loading says to retry, and `list_configs` shows configs that failed and why. MCP configs accept `connect_timeout_ms` (default 60s).
- **Much smaller install** — the package has no runtime dependencies to download.
- `search`, `list_tools` and `get_tool` cost a small fraction of the context they did on large schemas.

## [0.4.0] - 2026-07-25

### Added
- **Secrets encrypted at rest** — `mcp.*.env` files now hold AES-256-GCM ciphertext (`enc:v1:...`) instead of plaintext tokens. A per-machine master key is generated the first time you run `heku auth setup` or `heku secrets init`, and lives outside the project tree — the OS keychain when available (macOS Keychain, Windows DPAPI, Linux `secret-tool`), falling back to a `0600` key file or `HEKU_MASTER_KEY`. New `heku secrets` subcommands: `init`, `encrypt`, `rotate`, `status`, `decrypt`. `heku auth status` now shows the active provider.
- **Console: custom LLM provider** — add a custom OpenAI-spec inference endpoint (editable base URL + API token + deployment models) alongside the built-in OpenAI and Together AI providers. Includes **Azure OpenAI** support (auto-detected from `*.openai.azure.com`: deployment-in-path URL, `api-key` header, and `api-version` query param).

### Fixed
- Removed the bridge's auto-start-on-import side effect — importing the server module could previously start an HTTP listener on port 3456 on *any* `heku` invocation, not just `heku start --http`. Local dev (`npm run dev:server`) now runs from a dedicated standalone entrypoint instead.

## [0.3.2] - 2026-06-22

### Added
- **Response stripping** — every tool response is now structurally trimmed before it reaches the model. Removes base64 blobs, null/empty fields, oversized strings, and long arrays so the model receives a clean, compact payload instead of raw upstream noise. Fully transparent: stripping is idempotent and structure-only — it never decides which field matters.
  - Base64 blobs / `data:` URIs → replaced with `{ _heku: "binary-omitted", bytes }` marker
  - `null` / `undefined` / `[]` / `{}` → dropped silently
  - Strings over 8 000 chars → first 512 chars kept, remainder replaced with `⟦heku: +N chars truncated⟧`
  - Arrays over 100 items → first 100 kept, `{ _heku: "array-truncated", shown, total }` appended

## [0.3.1] - 2026-06-15

### Changed
- Renamed internal tool namespace from `one.*` to `heku.*` everywhere — tool names, descriptions, and search hints now consistently use `heku.search`, `heku.invoke`, etc.
- Console settings panel fixes and polish.
- Dual manifest preview in the console (flat vs. namespaced mode).

## [0.3.0] - 2026-06-11

### Added
- **`heku update`** now updates registry-installed configs to their latest versions (instead of updating the heku binary). Accepts an optional target: `heku update github-http`, `heku update linear:graphql`, or `heku update @ns/linear` (all connector variants). Local credentials (`connector.env`) and overlays are preserved on update.
- **`one.registry_update`** MCP tool — same update logic callable by an LLM agent. Updates one config by `config_id` or all installed configs when no argument is passed.
- **`one.list_configs`** now returns `[{ id, name, description }]` objects instead of a flat array of IDs, so agents can identify the right config without an extra round-trip.

### Changed
- Publish modal always shows the version field. New (unpublished) configs show an empty field with a "not published yet" hint; existing configs are pre-filled with the next patch version and show the current published version as a hint.
- Flat manifest (`search`, `list_configs`, `list_tools`, `invoke`) no longer prefixes tool descriptions with `[one]` — it was noise when only four tools are shown. Namespaced mode is unchanged.
- Discovery tool descriptions updated with explicit workflow steps and call examples for users without custom system prompts.

## [0.2.0] - 2026-06-09

### Changed
- **Renamed** the project from `mcp.one` / `@rapidthoughtlabs/mcpone` to **heku** / `@rapidthoughtlabs/heku`.
- CLI binary is now `heku` (was `mcpone`). All commands follow: `heku start`, `heku install`, etc.
- State directory moved from `~/.mcp-one/` to `~/.heku/` (clean break — re-run `heku login` to restore credentials).
- System config file renamed from `mcp-one.config.json` to `heku.config.json`.
- `MCP_ONE_STATE_DIR` env var renamed to `HEKU_STATE_DIR`.
- `MCP_ONE_TOKEN` env var renamed to `HEKU_TOKEN`.
- MCP config file convention (`mcp.*.json`, `mcp.one.json`), tool namespace (`one.*`), and config directory (`mcp-configs/`) are **unchanged**.

## [0.1.2] - 2026-06-07

### Changed
- Renamed the CLI command from `mcp-one` to `mcpone` so it matches the npm
  package name (`@rapidthoughtlabs/mcpone`) everywhere — binary, help text,
  and all command hints.

### Fixed
- Published build now includes the compiled `dist/`, so `npx @rapidthoughtlabs/mcpone`
  and global installs run the latest binary instead of failing to resolve it.

## [0.1.0] - 2026-06-07

### Added
- Initial public release on npm as `@rapidthoughtlabs/mcpone`.
- Single dynamic MCP server that turns JSON configs into working API tools.

[Unreleased]: https://github.com/RapidThoughtLabs/heku/compare/v0.5.1...HEAD
[0.5.1]: https://github.com/RapidThoughtLabs/heku/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/RapidThoughtLabs/heku/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/RapidThoughtLabs/heku/compare/v0.3.2...v0.4.0
[0.3.2]: https://github.com/RapidThoughtLabs/heku/compare/v0.3.1...v0.3.2
[0.3.1]: https://github.com/RapidThoughtLabs/heku/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/RapidThoughtLabs/heku/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/RapidThoughtLabs/heku/compare/v0.1.2...v0.2.0
[0.1.2]: https://github.com/RapidThoughtLabs/heku/compare/v0.1.0...v0.1.2
[0.1.0]: https://github.com/RapidThoughtLabs/heku/releases/tag/v0.1.0
