# secret-agent-browser-mcps

Install and manage browser MCP entries using `sabm` (also available as `secret-agent-browser-mcps`). The CLI version, bundled runtime version, and runtime selected by an existing entry are three different things.

## Choose a client

| Client              | What the installer can do                                                                                                                                                   |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Antigravity         | Write, configure, diagnose and remove managed user or project entries. This is Antigravity, not a Gemini CLI integration.                                                   |
| Codex               | Write, configure, diagnose and remove managed user or project entries.                                                                                                      |
| OpenCode            | Manage entries on supported non-Windows platforms. Windows config writes are currently refused.                                                                             |
| Claude Code         | Print commands only. Use the [native marketplace](https://github.com/FiredMosquito831/secret-agent-browser-mcps#claude-code) and `/plugin` to configure the native plugins. |
| OpenClaw and Hermes | Visible in discovery; no installer config writer.                                                                                                                           |

## Get the installer

**Prerequisite:** Node.js 22.13 or newer with npm on `PATH`. Use any one of these paths.

### npm global install

```sh
npm install -g secret-agent-browser-mcps@latest
sabm --version
sabm tui
```

### npx, no global install

Use `--package` so npm runs the short `sabm` binary from the right package. Put npx flags before `sabm`; put installer flags after it.

```sh
npx --yes --package=secret-agent-browser-mcps@latest sabm --version
npx --yes --package=secret-agent-browser-mcps@latest sabm tui
npx --yes --package=secret-agent-browser-mcps@latest sabm list --json
```

`npx` can use its package cache. A real `sabm install` still writes an entry and a runtime; the entry starts the local shim, not npx on every launch.

### From the repository

Run these from a writable checkout. `npm ci` installs only the installer's locked dependencies here. For repeatable use, check out the release or commit you want **before** building.

```sh
git clone https://github.com/FiredMosquito831/secret-agent-browser-mcps.git
cd secret-agent-browser-mcps
npm --prefix installer ci
npm --prefix installer run build
npm --prefix installer run check
node installer/src/cli.mjs --version
node installer/src/cli.mjs tui
```

### Windows Command Prompt and PowerShell

The commands above use no shell-specific continuations. Quote any path with spaces. If PowerShell blocks the `.ps1` command shim, use its `.cmd` equivalent without changing your execution policy:

```bat
npm.cmd install -g secret-agent-browser-mcps@latest
sabm.cmd --version
sabm.cmd tui
npx.cmd --yes --package=secret-agent-browser-mcps@latest sabm list --json
```

## Install and verify an entry

**Interactive:** run `sabm tui`, pick the harness and entry scope, and use **Change engine…** to select the engine for the install plan. Review **Install: dry run (plan only)** before **Install**. Use **Doctor: static checks** to inspect the result. Use the direct commands with `--data-root` for an existing custom root, or set `STEALTH_DATA_DIR` in the terminal before launching the menu. The menu does not infer a root from the entry’s configuration.

**Direct commands:** example for a _new_ user-scope Antigravity entry. For Codex, substitute `codex` for `antigravity`. With npx or a checkout, replace `sabm` with the corresponding invocation above.

```sh
sabm install antigravity --engine camoufox --name camoufox --scope user --dry-run --json
sabm install antigravity --engine camoufox --name camoufox --scope user
sabm configure antigravity --show --level entry --entry camoufox
sabm doctor antigravity --static --name camoufox
sabm doctor antigravity --start --era 2026 --name camoufox
```

For the Codex handshake, omit `--era 2026`. Reconnect the harness after installation. Doctor checks the entry and optionally the MCP handshake; it does not prove that the browser opens or that a profile or the Camoufox overlay is active. Verify those in the client via `browser_engine_status`, `browser_capabilities` and `browser_profiles`, then a normal browser action on a profile intended for that client.

A same-named external entry is refused, not overwritten. Use a distinct test entry name or inspect and migrate the old entry explicitly. `update` rather than `install` is the route for an existing shim entry whose engine version is stale.

## Command reference

| Command                                  | What it does                                                                                                                                 |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `install <harness>` (`add`)              | Create a managed entry and stage the runtime and shim. `--dry-run` previews without writing.                                                 |
| `uninstall <harness>` (`remove`)         | Remove the managed entry and leave profile data in place. `--force` can also remove tracked runtime files.                                   |
| `update [harness]`                       | Stage the bundled runtime at the selected data root. Does not rewrite harness configs or profiles.                                           |
| `configure <harness>`                    | Show effective settings or set/unset a value at global, harness, entry, or project level. Use `--show`, `--set key=value`, or `--unset key`. |
| `enable <harness>` / `disable <harness>` | Change the managed entry’s enabled state.                                                                                                    |
| `list`                                   | Inspect paths, entry status, and runtime state.                                                                                              |
| `doctor [harness]`                       | Inspect entries with `--static`, or start an MCP handshake with `--start`.                                                                   |
| `tui`                                    | Open the interactive menu. Bare `sabm` also opens it in a terminal.                                                                          |

Exit codes are `usage` 1, `refused` 2 and `verification_failed` 3. Every non-zero exit prints exactly
one `sabm/1` line with `writes: []`. Success lists real writes as `{path, action, backup}`; no-ops and
`--dry-run` use `writes: []`. Secrets are never echoed.

`doctor --start` speaks the classic `initialize` handshake by default (`--era classic`). Its own
options are `--static`, `--start`, `--browser` (refused), `--timeout <ms>`, `--era <era>` and
`--name <entry>` (shown in `sabm doctor --help`). Without `--name`, doctor checks the entry names
recorded for each harness and scope in `<dataRoot>/manifest.json` (`antigravity:user:camoufox` →
entry `camoufox`); a tree with no manifest record keeps the historical `cloakbrowser` default, and
`doctor --start` handshakes that resolved entry. `--era 2026` is the discover-first probe for the #71
scenario: it sends `server/discover` (with the MCP 2026-07-28 `_meta` version) and waits for the
answer before it sends `initialize`, the order a 2026-era client such as Antigravity uses. The
answer must arrive within `--timeout`: a legacy server answers with a JSON-RPC error (the fixed
broker: `-32602`) and the probe continues with `initialize`, reported as the `start-discover` check;
a server that buffers the probe forever fails the run as `server/discover timed out`. `--era`
without `--start`, or an unknown value, is a usage error. Against a `--from`-installed tree the
`engine-tree` check stays `skip` (there are no `bundle.json` hashes to verify it against) and names
the reason and the installed tree's engine id. Without `--era` the checks and output are unchanged.

## Updating an existing shim entry

Installing a newer CLI does not change the runtime selected by an existing shim. For an entry on
its default root, start with a read-only check:

```sh
npm install -g secret-agent-browser-mcps@latest
sabm update --check --json
```

Compare `current.pluginVersion` (selected) and `available.pluginVersion` (bundled). Continue only
if the bundle is newer; if the versions already match, there is nothing to apply. Installer 1.1.4
bundles runtime 2.29.0. Close clients using this root before applying so pruning cannot remove
an engine generation they still need. Choose a retention count that covers the versions you want
for rollback (`--keep 10` is an example, not a requirement).

```sh
sabm update --keep 10
sabm update --check --json
```

For a custom root, pass `--data-root` to **each** check and update. Use the `STEALTH_DATA_DIR`
configured for the entry, not the profile directory. For example, in **Windows CMD**:

```bat
set "SABM_ROOT=C:\path\to\runtime-data"
sabm.cmd update --check --json --data-root "%SABM_ROOT%"
```

After reviewing the versions and closing the clients using that root:

```bat
sabm.cmd update --data-root "%SABM_ROOT%" --keep 10
sabm.cmd update --check --json --data-root "%SABM_ROOT%"
```

In **PowerShell**, define the path with `$sabmRoot = 'C:\path\to\runtime-data'` and replace
`"%SABM_ROOT%"` with `"$sabmRoot"` in those commands. Without a global install, substitute
`npx --yes --package=secret-agent-browser-mcps@latest sabm` for `sabm`.

All shim entries on the same root read the same `current.json` on startup. Reconnect them to load
the updated runtime; a running broker is not hot-swapped. `update` does not rewrite harness
configuration or profiles. Different roots must be updated separately. Entries that start a
versioned broker file directly do not follow the shim and must be migrated explicitly.

Claude Code native plugins use their own marketplace update path. To enable its native automatic
updates, open `/plugin` → **Marketplaces**, select `cloakbrowser-mcp`, and turn on auto-update.
Reload the plugins or start a new session to use the refreshed version. Do not copy a dedicated
single-engine plugin over a shared universal installer bundle to align versions.

## Automatic runtime updates

Installer 1.2.0 adds bounded, opt-out automatic runtime updates to the shim. On every fresh shim
connection, before the broker is selected, the shim asks the npm registry for the latest stable
release of `secret-agent-browser-mcps`. It makes that request at most once every 24 hours per data
root (the result and timestamp are stored in `<data-root>/update-check.json`) and uses one
cross-process lock (`<data-root>/update.lock`) so concurrent shim starts never race. A running
broker is never hot-swapped: the shim switches `<data-root>/current.json` with one atomic rename,
so the current connection and every later connection on that root use the new runtime, while
brokers already running keep the generation they started with. All entries on the same shim data
root (Antigravity, Codex after its shim migration, and OpenCode on supported platforms) follow the
same selection; roots are independent.

When a newer stable release exists, the shim downloads its published tarball and, before extracting
anything, verifies the registry's `dist.integrity` (sha512). It extracts only regular files under
`package/` (absolute paths, `..`, links and symlinks are rejected), checks `package/name@version`,
verifies every engine file against `dist/bundle.json`'s sha256 and that the bundled runtime is
newer than or equal to the selected one (an older runtime is never installed; a newer package at
the same runtime is a shim/tooling release and refreshes `bin/` and `current.json`'s `cliVersion`),
stages `engine/<version>/`, the shim files and `vendor/` under the data root, and records the
previous pointer under `<data-root>/backups/`. It never runs npm or any
lifecycle script and never modifies harness configuration, settings documents, profiles or Claude
Code plugin data. Any failure, offline state, timeout or invalid payload leaves `current.json`
unchanged and the known-good runtime starts; engine generations are retained (the automatic path
does not prune them), and `sabm update` refuses to replace a newer selected runtime with the CLI's
older bundled one (an explicit `--from <tree>` remains a deliberate rollback).

The registry request is bounded to 2.5 seconds and the tarball download (only when an update
exists) is bounded to 10 seconds. Diagnostics are one concise stderr line per update event or
failure. Disable automatic updates with `STEALTH_AUTO_UPDATE=0` (`false`, `off` and `no` also
disable); unset or any other value keeps them enabled. `STEALTH_AUTO_UPDATE_REGISTRY` overrides the
registry base URL (http or https, no credentials; default `https://registry.npmjs.org`) and exists
for mirrors and tests.

Exceptions: Claude Code's native plugin uses its marketplace auto-update above; an entry that pins a
versioned broker file directly (such as the current direct-cache Codex entry) does not follow the
shim and must be migrated explicitly. Roots materialised by installer 1.1.4 or earlier carry the old
shim and do not auto-update until one `sabm update` (or install) from installer 1.2.0 replaces the
shim files; that update also applies when the runtime version is unchanged and only the recorded
installer cliVersion is older. After that single update, auto-update maintains the root.
`sabm list --json` reports the policy and last check state under `autoUpdate`.

## Interactive menu (`sabm`, `sabm tui`)

A bare `sabm` with no arguments opens a full-screen menu when stdin and stdout are a terminal; the
same menu is reachable as `sabm tui`. Without a TTY nothing is drawn: a bare `sabm` prints the help
and exits 0, and `sabm tui` also explains on stderr that it needs a terminal and prints the help.
Zero dependencies: the keyboard is read in raw mode through Node's `readline` keypress decoder and
the screen is drawn with ANSI escapes (alternate screen `ESC[?1049h`, reverse-video cursor row,
`ESC[2J ESC[H` frames); on exit the alternate screen is left and raw mode is restored. Direct
commands are untouched.

Screens:

1. **Harness picker** — Claude Code (plugin-managed, print-only commands), Codex, Antigravity,
   OpenCode, OpenClaw, Hermes.
2. **Entry picker** — the entries recorded for that harness in `manifest.json` (scope · name), one
   "new user/project entry" row with the default name `cloakbrowser`, and a "custom name…" row that
   opens a one-line text input.
3. **Actions** — Install (dry run), Install, Change engine…, Uninstall, Enable, Disable, Configure
   settings…, Doctor: static checks, Doctor: start handshake (no browser), List, Update engine, Back
   to entries, Back to harnesses.
4. **Engine picker** — `cloak`, `playwright`, `camoufox`, `camoufox-native`, `kameleo`.
5. **Configure settings** — `configure --show`'s settings list with the effective value and source
   (the layered document/env winner replaces the plugin default when the precedence report is
   present). Row 0 cycles the write level (`global → harness → entry → project`); Enter on a setting
   offers "Set value…" (text input), "Unset at this level" and "Back".
6. **Result panel** — every action calls the existing command builder in `src/commands.mjs`
   (`installResult`, `uninstallResult`, `enableResult`, `disableResult`, `configureResult`,
   `doctorResult`, `listResult`, `updateResult`) with the same options the CLI would build, and
   shows the returned `sabm/1` envelope (or the failure envelope when it throws) as pretty-printed
   JSON in a scrollable panel.

Keys: ↑/↓ move or scroll, PgUp/PgDn page the result panel, Enter select, Backspace edits text in an
input, Enter confirms an input, Esc or `q` backs out one screen (on the harness picker it quits),
Ctrl+C quits at any time. The module is split into a pure reducer (`reduce(state, key)`), a pure
line renderer (`renderLines(state, {rows, cols})`) and a driver (`createDriver`) whose command
invoker, manifest loader and terminal writer are injected, so the state machine, the rendering
(into a fake terminal buffer) and the actions (against fake and real command builders) are tested
headlessly in `test/tui.test.mjs`.

## Broker-owned settings

Only two documents exist: `<dataRoot>/settings.json` (global) and
`<dataRoot>/settings.d/<harness>.json` (harness). `--level global` writes the global document's
`settings` object; all other levels write the harness document. Entry and project values are additive
top-level scopes (`scopes.entries.<entry>` / `scopes.projects.<abs path>`); the broker reads only
`settings`. One command edits exactly one document atomically. Only the 29 document-settable keys
(including `browser_engine` since 2.28.0 and 12 promoted parity keys since 2.31.0) and single-line
string values are allowed; session-only, credential and security-widening path keys plus
`settings_level` are refused.

`precedence.settings`, `precedenceNote`, `documents` and `settingsLevel` are emitted only for a gated
read and copied verbatim from the byte-identical vendored `settings-precedence.mjs`. Broker `level`
and `source` stay in their own vocabulary (`env|session|harness|global|default` and
`env|setting|document|default`); CLI scope winners are reported separately as `cliLogicalWinner`.
All 29 document-settable keys always carry `skipped`, including `[]`; credentials are exactly
`{level, configured, source}`.

Each managed entry carries `STEALTH_DATA_DIR=<dataRoot>`, `STEALTH_HARNESS=<harness>` and
`STEALTH_ENGINE=<engine>` (the `--engine` choice, or `--config browser_engine=…`, or the engine a
`--from` tree pins) in its env. `CLAUDE_PLUGIN_DATA` is never written. `--engine`,
`--config browser_engine=…` and a `--from` tree that pins another engine must agree; a disagreement
is refused (`refused`, kind `engine-mismatch`) naming both values, before any write. Precedence:
the **managed entry env is the host environment and outranks settings documents** — a document (or
entry/project scope) `browser_engine` value applies only when the entry env names no engine (an
entry from an older installer, or a hand-written one); to change the engine of an installed entry,
run `install <harness> --engine <id>` again, which rewrites the entry. `configure <harness> --show`
and `--print-env` preview the installed entry's env, so they report the effective engine (its
source is `entry environment (STEALTH_ENGINE)`) and the layered precedence (`level: session`,
`source: setting`) instead of the plugin default. The shim reads `current.json` on every start,
applies the document ladder plus entry/project scopes, resolves settings through the vendored
module, composes the child environment from the bundled `.mcp.json` map and spawns the bundled
broker.

## Source-preserving writers

TOML, strict JSON and JSONC writers splice only their own span into the original text, re-parse the
whole file, copy the previous bytes to `<dataRoot>/backups/<name>.sabm-backup-<stamp>` (last 3 kept),
then `fsync` a temp file and `rename` once. Comments, key order, indentation and EOL outside our span
survive; `add` → `remove` restores the original bytes exactly. Ownership is decided only by the shim
path in `command`/`args`. Unparseable files, foreign same-named entries, read-only files, directories,
inline/dotted TOML collisions, duplicate keys and Windows OpenCode paths are refused before any write.

## Paths and formats

| Harness     | User config                                                       | Project config                        | Format | Entry key             |
| ----------- | ----------------------------------------------------------------- | ------------------------------------- | ------ | --------------------- |
| Claude Code | `claude plugin` owns it                                           | plugin-owned                          | none   | printed commands only |
| Codex       | `~/.codex/config.toml` (`CODEX_HOME` overrides)                   | `<project>/.codex/config.toml`        | TOML   | `mcp_servers.<name>`  |
| Antigravity | `~/.gemini/config/mcp_config.json`                                | `<workspace>/.agents/mcp_config.json` | JSON   | `mcpServers.<name>`   |
| OpenCode    | `~/.config/opencode/opencode.jsonc` (`XDG_CONFIG_HOME` overrides) | `<project>/opencode.json(c)`          | JSONC  | `mcp.servers.<name>`  |

OpenClaw and Hermes stay visible in `list` but have no automated config writer yet. OpenCode global writes on
Windows are refused until an upstream path is verified. `--data-root` beats every environment value.

## Distribution

`dist/` contains the deterministic engine bundle, `bundle.json` with SHA-256 hashes, the stable shim
and the byte-identical vendored resolver. It is built before packaging and shipped in `files`; there
is no `postinstall`. CI packs the tarball and installs it into a scratch prefix.

## npm publishing

`.github/workflows/npm-release.yml` publishes this package to npm with npm trusted publishing (OIDC),
so no npm token is stored in the repository. It runs when a GitHub release is published, when a push
to `main` changes `installer/package.json` (or any other file under `installer/`), and on manual
dispatch with an optional tag. A `sabm-vX.Y.Z` tag must match `installer/package.json`; a normal
`vX.Y.Z` plugin release publishes the installer version in that same commit. An already published
version is skipped, and commits that do not change the installer version are skipped.

One-time npm setup, on the package's **Settings → Trusted Publisher → GitHub Actions** page:

| Field                | Value                       |
| -------------------- | --------------------------- |
| Organisation or user | `FiredMosquito831`          |
| Repository           | `secret-agent-browser-mcps` |
| Workflow filename    | `npm-release.yml`           |
| Environment          | leave EMPTY                 |

If the dashboard shows Allowed actions, enable `npm publish`; newer trusted-publisher configurations
default to staging only. The workflow pins npm 11.19.0, publishes with `--access public --provenance`,
and verifies the version afterwards with `npm view`. A refused trusted publish prints the setup reminder and leaves the GitHub
release green; check the workflow log and the registry, not just the badge. Re-run a tag with:

```sh
gh workflow run npm-release.yml --repo FiredMosquito831/secret-agent-browser-mcps -f tag=sabm-v1.1.3
```
