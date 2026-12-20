# secret-agent-browser-mcps

`secret-agent-browser-mcps` installs, configures and removes stable shim entries for Codex,
Antigravity and OpenCode. Its published version is declared in `package.json` and printed by
`sabm --version`. It has its own version line and its own dependency tree; the root
`package.json` (the upstream bridge) is untouched, and no `workspaces` field is added. Claude Code
remains print-only (D0): all plugin settings stay under `/plugin` and nothing under `~/.claude` is
read or written by this CLI.

Both `secret-agent-browser-mcps` and `sabm` run the same entry file. From a checkout:

```sh
npm --prefix installer run build
node installer/src/cli.mjs install codex --json
node installer/src/cli.mjs configure codex --set headless=true --level harness --json
node installer/src/cli.mjs doctor --static --json
node installer/src/cli.mjs list --json
node installer/src/cli.mjs doctor codex --start --json
node installer/src/cli.mjs            # interactive menu on a terminal
```

## Phase 1 surface

| Command | Writes | Notes |
|---|---|---|
| `install|add <harness>` | engine tree, shim, `current.json`, `manifest.json`, one broker document and the harness entry | `--dry-run` writes nothing; Claude Code prints `claude plugin` commands; `--engine <id>` is persisted as `STEALTH_ENGINE` in the entry env |
| `uninstall|remove <harness>` | removes only our entry span | `--force` removes only CLI-owned entries, `manifest.json` and tracked engine trees; never user config text |
| `update [harness]` | new `engine/<version>/`, one `current.json` rename | harness configs never change; `--keep 2` prunes old generations only |
| `configure <harness>` | one broker document per command | `--set key=value`, `--unset key`, `--level global|harness|entry|project`, `--show`, `--values-stdin`, `--print-env` |
| `enable|disable <harness>` | our entry span only | Codex `enabled = false`; Antigravity/OpenCode `"disabled": true` |
| `list` | none | reports install state, engine verification and document states |
| `doctor` | none | `--static` default; `--start` performs an MCP handshake with no browser; `--era <era>` picks the handshake era for `--start`; `--name <entry>` overrides the manifest-resolved entry |
| `tui` | same as the action chosen | interactive full-screen menu; a bare `sabm` opens it on a terminal |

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

Installing a newer CLI does not change the engine selected by an existing shim. Installer 1.1.4
bundles runtime 2.29.0. Use `sabm update --check --data-root <entry-data-root>` to compare the
selected runtime with the bundle before updating. Update the same data root, then reconnect the
harness. All shim entries on that root read the same `current.json` on startup, regardless of
harness. Check other roots separately. `update` does not rewrite harness configuration or profiles;
it can prune old engine generations, so retain any versions still needed for rollback or open sessions.

Claude Code’s native plugin uses its own marketplace update path. An entry that points directly to
a versioned broker file also does not follow the shim pointer. Do not copy a dedicated single-engine
plugin over a shared universal installer bundle to align versions.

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
`settings`. One command edits exactly one document atomically. Only the 17 document-settable keys
(including `browser_engine` since 2.28.0) and single-line string values are allowed; session-only
keys and `settings_level` are refused.

`precedence.settings`, `precedenceNote`, `documents` and `settingsLevel` are emitted only for a gated
read and copied verbatim from the byte-identical vendored `settings-precedence.mjs`. Broker `level`
and `source` stay in their own vocabulary (`env|session|harness|global|default` and
`env|setting|document|default`); CLI scope winners are reported separately as `cliLogicalWinner`.
All 17 document-settable keys always carry `skipped`, including `[]`; credentials are exactly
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

| Harness | User config | Project config | Format | Entry key |
|---|---|---|---|---|
| Claude Code | `claude plugin` owns it | plugin-owned | none | printed commands only |
| Codex | `~/.codex/config.toml` (`CODEX_HOME` overrides) | `<project>/.codex/config.toml` | TOML | `mcp_servers.<name>` |
| Antigravity | `~/.gemini/config/mcp_config.json` | `<workspace>/.agents/mcp_config.json` | JSON | `mcpServers.<name>` |
| OpenCode | `~/.config/opencode/opencode.jsonc` (`XDG_CONFIG_HOME` overrides) | `<project>/opencode.json(c)` | JSONC | `mcp.servers.<name>` |

OpenClaw and Hermes stay visible in `list` but have no writer in Phase 1. OpenCode global writes on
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

| Field | Value |
|---|---|
| Organisation or user | `FiredMosquito831` |
| Repository | `secret-agent-browser-mcps` |
| Workflow filename | `npm-release.yml` |
| Environment | leave EMPTY |

If the dashboard shows Allowed actions, enable `npm publish`; newer trusted-publisher configurations
default to staging only. The workflow pins npm 11.19.0, publishes with `--access public --provenance`,
and verifies the version afterwards with `npm view`. A refused trusted publish prints the setup reminder and leaves the GitHub
release green; check the workflow log and the registry, not just the badge. Re-run a tag with:

```sh
gh workflow run npm-release.yml --repo FiredMosquito831/secret-agent-browser-mcps -f tag=sabm-v1.1.3
```
