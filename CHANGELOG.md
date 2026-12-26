# Changelog

All notable changes to this project are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Generation-versioned Camoufox overlay directories and held-overlay reuse fallback so `OVERLAY_FORMAT` bumps never collide with live older sessions or fall back to stock Camoufox (plugins **2.31.14**, installer **1.5.15**, `OVERLAY_FORMAT` remains `5`):
  - `shared/core/lib/camoufox-overlay.mjs`: updated `overlayTarget(pluginDataDir, buildDir, format = OVERLAY_FORMAT)` to use `<build>-f<format>` (validating `format` as an integer `>= 1` and verifying `isPathInsideOverlayRoot(root, target)`), keeping new format generations isolated from legacy unversioned `<build>` dirs held by older sessions and from other `-f<N>` generations; forwarded optional `pidAlive`/`processKind` in `pruneOverlays()` into `overlayInUse()`, leaving held or foreign/unmarked directories untouched while allowing unheld older overlays to be pruned once their leases exit.
  - `shared/core/lib/password-manager.mjs`: added `checkReusableHeldOverlay()` belt-and-suspenders fallback when `createOverlay()`/`swapOverlay()` throws `error.code === 'busy'`; if the existing held overlay has our marker, matching `sourceBuild`, `sourceExe`, `sourcePolicySha256`, `managedPolicySha256`, `engine`, `mode`, non-null `verifiedAt`, final `policies.json` hash === `managedPolicyHash`, and an intact on-disk file/junction manifest (with no cached definitive `probe` failure for the key), the session reuses it (`status: 'applied'` with a concise note) instead of falling back to stock Camoufox.

- P2/P3 hardening batch for Camoufox `TargetRegistry.js`, `broker.mjs`, `camoufox-overlay.mjs`, and `camoufox_entry.py` (plugins **2.31.13**, installer **1.5.14**, `OVERLAY_FORMAT = 5`):
  - `shared/core/camoufox_bootstrap.py` & `shared/core/lib/camoufox-overlay.mjs`: replaced `helper.awaitEvent(this, TargetRegistry.Events.TargetCreated)` in the `TargetRegistry.js` patch with an explicit listener (`addEventListener`/`removeEventListener`, `on`/`off`, or `helper.addEventListener`/`helper.removeListeners`) and a 10 s `setTimeout` bound, cleaning up `TargetCreated`, `TabClose`, `unload`, and the timer unconditionally in `finally`; added `win.browsingContext?.usePrivateBrowsing` and `win.gBrowser?.selectedBrowser?.browsingContext?.usePrivateBrowsing` private-window checks; removed orphaned tabs via `existingWindow.gBrowser.removeTab(tab)` when `!tab.linkedBrowser` or when `addTab` fails/times out without a target. Bumped `OVERLAY_FORMAT` from `4` to `5` (triggers one clean overlay rebuild and automatic `startupCache/` purge).
  - `shared/core/broker.mjs`: extracted `stopBackendThenShutdown()` so `beginShutdown()` during `copyInFlight !== null` still stops any running child (`stdin.end()`, grace `killBackendTree()`) before `sweepThenCompleteShutdown()`; stopped `drainCopyWaitQueue()` when `holdResolutionPending` is true (buffering concurrent lines in `deferredStart.lines` without invoking `beginDeferredStartWithoutRoots()`, and resuming `drainCopyWaitQueue()` inside `resolveOutputDir()`'s `resume` callback); drained queued `tools/call` / `tools/list` lines directly on copy failure via `drainCopyWaitQueueAfterFailure()` instead of triggering a retry storm.
  - `shared/core/lib/camoufox-overlay.mjs`: hardened `lockOverlayRoot()` with `rmSync(file, { force: true })` (ignoring `ENOENT` races) and recycled-PID checks reusing `makeProcessKindLookup` (`defaultProcessInfoBatch` + `isNodeProcessName`); rewrote `isPathInsideOverlayRoot()` with `path.relative()` so drive roots (`C:\`) and sibling `..` prefixes work accurately.
  - `shared/core/camoufox_entry.py`: deferred `"applied"`/`"merged"` config log lines via `_LaunchConfigContext.defer_log()` until `flush()` succeeds; unlinked `_create_new_window_sentinel()` temp files in `finally` on error; switched `_NEW_PAGE_LOCKS` to `weakref.WeakKeyDictionary()`; passed `env=source` consistently in `_emit_stealth_hazards_safely()`; routed `browser_tabs(action="list")` on empty/unknown tab lists through `_get_new_page_lock()`.

- Cross-drive Windows `os.path.relpath` crashes and Windows `file://` root URI mangling in `camoufox_entry.py:_patch_wrapper_guards()` with zero overlay rebuild (`OVERLAY_FORMAT` stays `4`; plugins **2.31.12**, installer **1.5.13**):
  - `shared/core/camoufox_entry.py`: guarded `camoufox_playwright_mcp.backend.log_file._relative_path(path, start)` and `Response._compute_relative_to(self, file_name)` idempotently (`_sabm_guarded`). Same-drive paths keep exact upstream output (including `./` prefix); cross-drive `ValueError` falls back to `Path(path).resolve().as_posix()`.
  - `shared/core/camoufox_entry.py`: added `_file_uri_to_windows_path()` using `nturl2path.url2pathname` (preserving UNC `netloc` for non-`localhost` hosts) and guarded `camoufox_playwright_mcp.mcp.server._list_roots(ctx)` idempotently on `win32` so `file:///D:/...` resolves to `D:\...` instead of `D:\D:\...` and `file://server/share/dir` resolves to `\\server\share\dir`. Non-Windows and non-`file://` handling remain identical to upstream.
  - `tests/unit/camoufox-cross-drive.test.ts`: added Python guard regression tests covering same-drive parity, mocked cross-drive `ValueError` fallback (cross-platform CI-safe), simulated `win32` `_list_roots` (drive letters, percent-encoding, `localhost`, UNC, non-`file://`, `None`/error), non-Windows delegation, and idempotent double-patching.

### Changed

- Docs, metadata drift sweep, README formatting fix, and safe dependency overrides (plugins **2.31.11**, installer **1.5.12**):
  - `README.md`, `installer/README.md`, `installer/package.json`, `installer/src/cli.mjs`, `plugins/*/README.md`, `plugins/cloakbrowser/engines/camoufox.json`, `shared/core/lib/settings-precedence.mjs`, `shared/core/lib/ping-timeout.mjs`, `shared/core/broker.mjs`, `shared/core/camoufox_entry.py`, `shared/core/camoufox_bootstrap.py`, `shared/core/lib/password-manager.mjs`, and `shared/core/scripts/profile-copy.mjs`: updated stale `0.1.5` → `0.1.6`, `2.30.0` → `2.31.11` (noting `camoufox==0.5.8`), `68` → `67` canonical Camoufox tools, `17` → `29` document-settable keys, `Phase 1 writers` labels, `ensure-and-path` usage, active overlay note, and `copy_contents` / IndexedDB wording.
  - `plugins/cloakbrowser/.claude-plugin/plugin.json` & `plugins/camoufox/.claude-plugin/plugin.json`: updated `copy_contents` description to reflect kept `storage/default/` IndexedDB, skipped `storage/permanent/`, and excluded Chromium `Service Worker/CacheStorage` & `ScriptCache`; noted `geoip_proxy_match` is ignored on Camoufox.
  - `plugins/cloakbrowser/README.md` & `plugins/camoufox/README.md`: split the single-line `Version and updates` / `Updates and versions` paragraphs into one bullet per release so `tests/unit/plugin-kameleo.test.ts` passes cleanly (no line mixes `kameleo` and Camoufox `isBot: false`).
  - `package.json` & `tools/video/30-second-demo/package.json`: applied safe non-breaking dependency overrides (`vite` `8.3.8`, `dompurify` `3.5.2`, `hono` `4.13.28`, `@hono/node-server` `2.1.13` at root; `cross-spawn` `7.1.2`, `fast-uri` `3.1.9`, `terser` `5.51.4`, `ws` `8.23.4` in video demo).

- Identity copy tuning and honest `geoip_proxy_match` reporting for Cloak launcher diagnostics (plugins **2.31.10**, installer **1.5.11**):
  - `shared/core/lib/profile.mjs`: added `cachestorage` and `scriptcache` to `CACHE_NAMES` so Chromium `Default/Service Worker/CacheStorage` and `Default/Service Worker/ScriptCache` (regenerable caches/bytecode) are excluded from both `identity` and `full` copies while Service Worker `Database` and other identity state stay intact; updated `identityCopy.notes` in `cloak.json` and `playwright.json`.
  - `plugins/cloakbrowser/engines/camoufox.json` (synced to `plugins/camoufox/engines/camoufox.json`): added `extension-settings.json` and `containers.json` to `identityCopy.keep`, and replaced `storage/default/*/.metadata*` with explicit `storage/default/*/.metadata` and `storage/default/*/.metadata-v2` (closing the whole-segment glob gap without changing glob semantics); updated `identityCopy.notes`.
  - `shared/core/lib/launcher-settings.mjs`: added `geoip_proxy_match` (`CLOAK_PLAYWRIGHT_MCP_GEOIP_PROXY_MATCH`) to `LAUNCHER_SETTINGS['launch.mjs']` and `LAUNCHER_SETTING_ENV` (boolean safe branch `false`, optional `unsetNote: null` so default starts stay quiet) so `browser_capabilities.launcherSettings` reports it on Cloak; `geoip_proxy_match` stays in `camoufox.json`'s `ignoredSettings`.

### Added

- Explicit `--prune-previous` (with optional `--keep <N>`) for retained `copy-keep` `.previous-*` profile trees, and harness-neutral `"restart the MCP server"` wording in `shared/core/` (plugins **2.31.9**, installer **1.5.10**):
  - `shared/core/lib/profile.mjs` & `shared/core/scripts/profile-copy.mjs`: added `prunePreviousTrees()` and explicit `--prune-previous [--keep <N>]` CLI mode (never automatic; `--prune` still leaves `.previous-*` trees untouched). Scans `<dataDir>/profiles/<engine>/` for `<name>.previous-<YYYYMMDD-HHMMSS>` (and `-2`, etc.) directories, refuses to delete any tree whose bridge lock blocks start (`live` or `invalid`) or whose engine lock is `live`, retains the `N` newest trees per base profile when `--keep <N>` is given (default `0`), and supports `--dry-run` and `--json`.
  - `shared/core/` & `plugins/cloakbrowser/engines/kameleo.json`: replaced all 26 user-facing hardcoded `"restart Claude Code"` strings in `shared/core/` (plus the synced `requiredEnv[0].reason` in `kameleo.json`) with harness-neutral `"restart the MCP server"` / `"Restart the MCP server"` wording.

### Fixed

- Single-pass `camoufox_entry.py` config merge, `clearOnShutdown_v2.openWindows`, `TargetRegistry.js` window/close guards, and batched overlay lease sweep (plugins **2.31.8**, installer **1.5.9**):
  - `shared/core/camoufox_entry.py`: updated `SESSION_RESTORE_DEFAULT_PREFS` from `privacy.clearOnShutdown.openWindows` to Firefox 128+/156's `privacy.clearOnShutdown_v2.openWindows`, collapsed the 5 startup config read/merge/write steps into a shared in-memory `_LaunchConfigContext` (1 read + 1 atomic write on `main()` startup, while keeping all 5 public helpers backwards-compatible standalone), and added `is_isolated` guards to `apply_session_restore_defaults` and `inspect_profile_stealth_hazards` (matching `_active_profile_dir` no-ops).
  - `shared/core/camoufox_bootstrap.py` & `shared/core/lib/camoufox-overlay.mjs`: updated `TargetRegistry.js` patching to skip private browsing windows (`win.PrivateBrowsingUtils?.isWindowPrivate?.(win)`) and guard the `TargetCreated` wait loop against `TabClose` / window `unload` / closed tabs/windows (falling through to `Services.ww.openWindow` instead of hanging forever); bumped `OVERLAY_FORMAT` from `3` to `4` (existing overlays rebuild cleanly once and `invalidate_stale_startup_cache()` purges stale `startupCache/` on first launch).
  - `shared/core/lib/camoufox-overlay.mjs`: reused `defaultProcessInfoBatch`, `isNodeProcessName`, and `isCamoufoxLauncherCommandLine` from `./reap.mjs` so `pruneStaleLeases` / `countLiveLeases` issue one batched Windows `Win32_Process` query instead of spawning one `powershell.exe` per live lease PID, and classify recycled non-node PIDs with empty `CommandLine` as stale (keeping empty-`CommandLine` `node.exe` and unknown probes fail-closed).

- Overlay `patchOmni` fallback crash, document-settings parity, `tools/list` after close-retire, and `session` identity diagnostics (plugins **2.31.7**, installer **1.5.7**):
  - `shared/core/lib/camoufox-overlay.mjs` & `shared/core/lib/password-manager.mjs`: accept `log = () => {}` (guarded with `typeof log === 'function'`) in `createOverlay()` and forward `log` from `password-manager.mjs` so `patchOmni` returning `false` or throwing logs cleanly and falls back to stock `omni.ja` instead of crashing with `ReferenceError: log is not defined`.
  - `shared/core/broker.mjs`: read `STEALTH_ACCOUNT`, `CLOAK_DISABLED_TOOLS`, `profileArgument.env` (`CAMOUFOX_PROFILE`), `CLOAK_TOOL_GROUP_*` (used in `toolCacheKey` surface hashes), and `runtimeStatusFields` / `runtimeErrorHint` (`KAMELEO_ENDPOINT`) from the document-merged `settingsEnv` instead of raw `process.env`.
  - `shared/core/lib/settings-precedence.mjs`: change `safe` default from `false` to `true` for all 7 `tools_*` group switches in `validatorFor()`, matching every launcher's runtime default (`geoip_proxy_match` remains `safe: false`).
  - `shared/core/broker.mjs`: when `state.backend.retiredForClose` is `true`, answer `tools/list` with the active in-memory tool list (or cached held list via `sendHeldToolList`) instead of falling through to meta-only.
  - `shared/core/broker.mjs`: include `sessionMode` alongside `copyMode` in `identityProfileDirForStart()` and `identityFacts()` so `session` mode inspects the session copy's `.camoufox-identity.json` (and `passwordStoreState()` falls back to `baseDir` before the lazy copy exists).

- Faster `identity` profile copies and disposable `copy` self-deletion on close (plugins **2.31.6**, installer **1.5.6**):
  - `shared/core/lib/profile.mjs`: replaced recursive `matchSegments` hot path inside `compileIdentityPattern` / `identityKeepIndex` with precompiled anchored case-insensitive `RegExp`s (exact same segment semantics: `*` = `[^/]+`, `**` = zero or more segments, literal matching otherwise).
  - `shared/core/lib/profile.mjs`: extended `planCopy(sourceDir, { engineLockFile, identityKeep })` to skip recursing into directories that cannot contain any match (or SQLite `-wal` companion) and skip `statSync` on non-matching files when `identityKeep` is provided; `identityKeep = null` (default, `full`, `copy-keep`) remains byte-identical. Updated `broker.mjs` and `scripts/profile-copy.mjs` to pass `identityKeep` for `identity` copies.
  - `shared/core/lib/profile.mjs`: added `copyFileAsyncWithRetry` and `copyPlanToTargetAsync` (bounded `concurrency = 16`, preserving `destination-exists` refusal, retry codes/backoff, and `cleanupCreated` rollback). Wired `copyPlanToTargetAsync` into `broker.mjs` (live async copy with FIFO `copyWaitQueue` ordering and clean shutdown draining) and `scripts/profile-copy.mjs` CLI (`runProfileCopyAsync`; sync `runProfileCopy` preserved for sync callers/tests).
  - `shared/core/broker.mjs`: extracted shared `willRetireOnClose()` predicate; `noteBrowserClosed()` defers `releaseSessionForClosedBrowser()` until after the retiring launcher exits (cancelling deletion if retirement is aborted or the engine lock returns live) so Windows handles are released before removal retries run; `discardCopySession()` retries `leftover` disposable copies at shutdown while leaving `copy-keep` and `session` untouched.

- Browser auto-closes and recycled-PID `sessionCopies` classification (plugins **2.31.5**, installer **1.5.5**):
  - `ping_timeout_ms` default changed from `99999999` to `0` in both plugin manifests, disabling `camoufox-playwright-mcp`'s `HeartbeatMiddleware` completely by default (positive values remain opt-in). Previously `send_ping()` ran every 3 s and called `_close_dead_session()` on any exception/hiccup even with a high timeout.
  - `BACKEND_IDLE_DEFAULT_MS` changed from `15 * 60 * 1000` (900 000 ms) to `0` in `shared/core/lib/reap.mjs`, disabling the Windows idle reaper by default so open browser windows are never hard-killed via `taskkill /T /F` during manual browsing (`STEALTH_BACKEND_IDLE_MS=<ms>` remains opt-in).
  - `scheduleRetireOnClose` in `shared/core/broker.mjs` re-probes the engine lock inside its `setTimeout` callback right before retiring; if the lock is live again, it re-latches `browser.open = true`, restarts the watcher, logs cancellation, and skips retirement.
  - `listSessionCopies` in `shared/core/lib/profile.mjs` batches Windows `Win32_Process` lookups (reusing `defaultProcessInfoBatch` / `isNodeProcessName` from `lib/reap.mjs`) only for live non-`selfPid` marker/bridge PIDs with no live engine lock, classifying recycled non-node/non-broker PIDs as `leftover` while failing closed (`active`) on unknown probes.
  - `passwordStoreState()` in `shared/core/broker.mjs` inspects `pendingCopy.baseDir` when a lazy copy's `sessionDir` does not exist yet so `browser_engine_status` does not falsely report `missing`.

- Windows Camoufox headed launch hang with session restore / home page (plugins **2.30.0**, installer **1.3.0**): `camoufox_entry.py` now injects `-no-launcher` into `browser.launchOptions.args` on Windows (`apply_windows_no_launcher`), bypassing Firefox's per-path Windows Launcher Process without changing the registry or `browser.startup.page`. Previously, any executable path whose registry key had the Launcher Process enabled (including `camoufox-overlay` and other builds) double-loaded Juggler's `SimpleChannel.js` (`SyntaxError: redeclaration of let SimpleChannel` / `TypeError: this.transport.sendMessage is not a function`), hanging `launch_persistent_context` forever while leaving the window unusable by MCP.
- Camoufox login capture and session copy preservation: added `signon.formlessCapture.enabled: true` to `PASSWORD_PREFS` / `PASSWORD_MANAGER_PREFS` (so multi-step/SPA login forms can be captured when `password_manager` is on), and added `sessionstore.jsonlz4` to `identityCopy.keep` in `engines/camoufox.json`.
- **2.30.1 / 1.3.1** (#90): fast non-deferred `server/discover` reply (`-32602`), batched Windows `sweepStaleRuntimeLeases` CIM query, and combined `ensure-and-path` Camoufox bootstrap command.
- **2.30.2 / 1.3.2** (#91): kept IndexedDB and QuotaManager metadata in `identityCopy` (`storage/*/*/idb/**` + `.metadata*` for Firefox, `Default/IndexedDB/**` for Chromium).
- **2.30.3 / 1.3.3** (#92): fixed `scheduleRetireOnClose` draining-child race, honored `_meta.isClose: true` on `isError` responses, refreshed `engineProfileLock` dynamically, added 5 s TTL cache + read-only `countLiveLeases`, and made `patch-omni` lossless on untouched `omni.ja` entries.
- **2.30.4 / 1.3.4** (#93): bumped `camoufox-playwright-mcp` to `0.1.6`, added lazy session-restore defaults when `browser.startup.page = 3`, and guarded wrapper `TimeoutError`/empty-error/`about:blank` edge cases.
- **Installer 1.4.0** (#94): isolated `sabm` shims from the Claude Code plugin data directory.
- **2.31.0 / 1.5.0** (#95): expanded document-settable parity (`DOCUMENT_SETTINGS_KEYS` 17 → 29 keys) and improved `sabm tui` env-only hints.
- **2.31.1 / 1.5.1** (#96): pinned `camoufox==0.5.8` to prevent `camoucat` `host_rendering` GPU probe hang/slowdown on Windows.
- **2.31.2 / 1.5.2** (#97): opened new Camoufox pages as same-window tabs by default and added `browser_tabs` `target: "tab" | "window"` (`OVERLAY_FORMAT = 3`).
- **2.31.3 / 1.5.3** (#98): added read-only Camoufox `stealthHazards` diagnostics, persisted `verifiedAt`, waited up to 1,500 ms for `parent.lock` release, narrowed Firefox IDB globs to `storage/default/`, wired `humanize` (default `true`), and updated `0.1.5` refs to `0.1.6`.
- **2.31.4 / 1.5.4** (#99): tracked `<profile>/.sabm-omni-cache-stamp` and purged stale `<profile>/startupCache/` once whenever overlay `omni.ja` changes.

### Added

- Per-backend-generation Camoufox overlay diagnostics: `launch-camoufox.mjs` emits one `[camoufox-overlay-result] <json>` stderr line carrying the exact record snapshot this launcher produced, and `broker.mjs` uses it for `passwordManagerFacts()` / `searchEnginesFacts()` instead of relying on the mutable shared `config/camoufox/password-manager.json` file (which remains the pre-spawn / older-launcher fallback).
- Clean browser-close backend retirement for Camoufox: `broker.mjs` retires the launcher/worker 2 s after `noteBrowserClosed` when no tool call is in flight (skipping `session` and `copy-keep`), keeping the MCP broker connected and respawning transparently on the next tool call without counting against dead-backend crash limits. Set `STEALTH_RETIRE_ON_CLOSE=0` (or `false`/`off`/`no`) to disable.
- Disposable-copy notice in `initialize.instructions` when running on an `on_locked=copy` or `session` copy, stating that new logins and cookies made in the session will be discarded on close.

### Fixed

- Camoufox overlay reuse under live session leases (plugins **2.29.1**, installer **1.2.1**): `applyCamoufoxOverlayLocked` now accepts an intact, inspected overlay's own `verifiedAt` marker (matching exact source build, policy hashes, format, files and junctions, with the final policy on disk) when the shared last-start status record is missing or was overwritten with a transient/busy failure by a competing start, instead of demanding a re-probe that a live lease blocks and falling back to stock Camoufox. It also stops rewriting `distribution/policies.json` in the error handler when no probe policy was written (including when the live-lease check throws before probing or when only the probe policy is on disk on a held overlay). Definitive same-key probe failures (`failure: "probe"`), unverified/invalid markers, changed builds/policies and live-lease checks for probing or restoring the final policy all remain fail-closed.

### Added

- Installer 1.2.0 automatic runtime updates for shim entries sharing one data root. On each fresh shim connection the shim checks `secret-agent-browser-mcps/latest` from the npm registry (at most once per 24 h per root, state in `<data-root>/update-check.json`, one `update.lock` cross-process lock), verifies the newer stable tarball against `dist.integrity` (sha512) before extraction, extracts only regular `package/` files (no links, no traversal), verifies every engine file against `dist/bundle.json`'s sha256 and that the bundled runtime is newer than or equal to the selected one (an older runtime is refused; a newer package version at the same runtime is a shim/tooling release and refreshes `bin/`, `vendor/` and `current.json`'s `cliVersion`), stages `engine/<version>/`, `bin/` shim files and `vendor/`, and atomically switches `current.json` (previous pointer backed up under `backups/`). It never runs npm or lifecycle scripts, never modifies harness configs, settings documents, profiles or `~/.claude`, never hot-swaps a running broker, retains every engine generation, and fails open on offline/timeout/invalid payload/error (registry wait 2.5 s, download+verify bound 10 s). Enabled by default; `STEALTH_AUTO_UPDATE=0` (also `false`/`off`/`no`) disables it; `STEALTH_AUTO_UPDATE_REGISTRY` overrides the registry base for mirrors and tests. `sabm list --json` reports the policy and last check state under `autoUpdate`. `sabm update` now refuses to silently replace a newer selected runtime or a newer recorded installer cliVersion at the same runtime with the CLI's older bundled one (an explicit `--from <tree>` remains a deliberate rollback), and both `sabm update` and `sabm install` refresh the shim files and `current.json` cliVersion when only the installer version is older at the same runtime (a 1.1.4 root on 2.29.0 picks up 1.2.0's auto-updating shim). Roots materialised by installer 1.1.4 or earlier need one `sabm update`/`install` from 1.2.0 to gain the updating shim. Documented in `installer/README.md`; Claude Code native plugins and direct-pin entries are documented exceptions.
- CI release parity guard (`.github/workflows/ci.yml` job `release-parity`, `installer/scripts/check-release-parity.mjs`): compares base..HEAD and, when `shared/core/**` or any non-README `plugins/**` runtime file changed or a `plugins/*/.claude-plugin/plugin.json` version moved, requires both plugin versions in lockstep, a strictly bumped `installer/package.json` version, and the built `installer/dist/bundle.json` `pluginVersion`/`cliVersion` to match HEAD. Handles pull requests (`GITHUB_BASE_REF` via merge-base), push events (`GITHUB_BEFORE` or the previous commit), `--base`, `SABM_PARITY_BASE`, and skips gracefully without a base commit.
- Windows process reaping, all six layers (#70). **Job Object (L1):** the broker starts a PowerShell helper (built into Windows, no npm dependency) that puts the broker in a `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` job before any child is spawned, so the launcher, venv shim, Python worker, Playwright driver and browser die even when the broker is `TerminateProcess`ed. **Exit kill (L2):** `process.on('exit')` kills the backend tree synchronously before releasing the copy lock. **Launcher (L3):** the Camoufox launcher relays stdin and the backend's stdout byte-for-byte, ends the worker's stdin on a broker EOF, kills its own tree on exit and replaces `child.kill(signal)` forwarding with `taskkill /T /F` on Windows; POSIX keeps inherited stdio and signal forwarding. **Parent-death watchdog (L4):** `camoufox_entry.py` polls the venv shim and the launcher pid every 0.5 s (SYNCHRONIZE handles) and, when either is gone, asks the wrapper to close its backends, waits 5 s and exits with `os._exit(1)`. **Idle reaper (L5):** a Camoufox launcher exits after 15 minutes without client activity (`STEALTH_BACKEND_IDLE_MS`, default 900000, `0` disables): heartbeat ping answers and client pings are not activity, a tool call in flight suspends the clock, and the broker's existing dead-backend restart respawns the backend on the next call. The overlay session lease is released on that clean exit and re-acquired on the next start. **Orphan sweep (L6):** the launcher stops a verifiably orphaned `launch-camoufox` process of its runtime generation (its creating parent is gone) at start; a live session on any profile and a recycled pid are never touched. New operator constants `STEALTH_BACKEND_IDLE_MS` and `STEALTH_PROCESS_JOB` (default enabled) are documented in both plugin READMEs; no `userConfig` key was added.
- Installer engine persistence and doctor entry resolution (#72). `install --engine <id>` now writes `STEALTH_ENGINE=<id>` into the managed entry env (beside `STEALTH_DATA_DIR` and `STEALTH_HARNESS`) for every harness format; `--engine`, `--config browser_engine=…` and a `--from` tree whose `.mcp.json` pins another engine must agree, and a disagreement is refused before any write (`refused`, kind `engine-mismatch`) naming both values. Without `--engine`, `--config browser_engine=…` or the tree's own pin selects the engine. `browser_engine` is document-capable: it left `EXCLUDED_DOCUMENT_KEYS`, joined the document-settable keys (`STEALTH_ENGINE`) and the entry/project scopes, and the broker resolves the documented settings before selecting its engine; the host environment (including the managed entry env) still outranks documents. `configure --show` and `--print-env` preview the installed entry's env and report the effective engine. `doctor` resolves the entry name per harness and scope from `manifest.json` (`--name` stays an explicit override and is in `doctor --help`); `doctor --static` against a `--from` tree stays `skip` and names the reason and the installed tree's engine id; `doctor --start` handshakes the resolved entry.
- Interactive full-screen menu for the installer CLI: a bare `sabm` opens it on a terminal and `sabm tui` reaches it directly. Zero new dependencies (Node readline keypress decoding in raw mode, ANSI alternate-screen frames). Harness picker → entry picker → actions (install/dry run, change engine, uninstall, enable, disable, configure settings with current values and set/unset, doctor static/start, list, update engine), every action calling the existing command builders and showing the `sabm/1` envelope in a scrollable panel. Without a TTY it refuses and prints the help. Documented in `installer/README.md`.

### Changed

- Installer CLI is now version 1.2.0 (MINOR: automatic runtime updates in the shim and the release parity guard); plugin versions stay 2.29.0 and installer 1.2.0 bundles runtime 2.29.0. This version bump triggers the fork's npm trusted-publishing workflow after merge to `main`.
- Both plugins bump 2.28.0 → 2.29.0 in lockstep (shared core: new `lib/reap.mjs`, the broker's job guard, exit-hook tree kill and kill retry, the Camoufox launcher's stdin/stdout relay and idle reaper, the Python parent-death watchdog and the stale runtime-lease sweep; #70).
- A Camoufox session on Windows now closes its backend after 15 idle minutes (`STEALTH_BACKEND_IDLE_MS`; 0 disables): open tabs and page state do not survive the restart, the persistent profile does.
- Shipped plugin defaults are now the reference configuration (both plugins, 2.28.0): `password_manager` is on by default (the overlay policy, saved-login/autofill prefs and the security note are unchanged; set it to `false` to turn it off), `tool_profile` defaults to `full` (70 tools on the Camoufox plugin, 77 on the cloakbrowser plugin) and the Camoufox `ping_timeout_ms` defaults to 99999999 (a high deadline: the heartbeat stays on and an idle or slow session is never dropped). `profile_isolation` `shared`, `on_locked` `copy` and `copy_contents` `identity` already were the defaults. An invalid, empty or placeholder value still takes the code's safe branch (`ping_timeout_ms` 0, `password_manager` off).
- Both plugins bump 2.27.2 → 2.28.0 in lockstep (shared core: `browser_engine` is document-capable, the broker resolves documents before selecting its engine).
- Installer CLI is now version 1.1.3. This version bump triggers the fork's npm trusted-publishing workflow after merge to `main`.
- Fork-only `npm-release.yml` publishes `secret-agent-browser-mcps` from `installer/` on GitHub releases, installer version bumps, and manual dispatch. It uses npm trusted publishing with provenance, documents the npm dashboard setup including the `npm publish` allowed action, and skips versions already on the registry.
- Camoufox overlay diagnostics are actionable when the overlay is blocked (#76): `browser_capabilities` and `browser_engine_status` add `passwordManagerBlockedSource`, `passwordManagerBlockedFailure`, `passwordManagerBlockingLeases` and `passwordManagerRemediation` — mirrored as `searchEnginesBlockedSource`, `searchEnginesBlockedFailure`, `searchEnginesBlockingLeases` and `searchEnginesRemediation` — **only** on a blocked start, for every blocked source (`blocked-by-overlay`, `blocked-by-existing-overlay`, `blocked-config`, `blocked-by-build-policy`, plus the retained `blocked-by-existing-policy`), each with its own honest remediation sentence. `BlockedFailure` is the record's failure kind (`transient`, `probe`, `create`, `busy`, `foreign`, `platform`, an error code) or the broker's own re-check reason (`overlay-missing`, `policy-missing`, `policy-mismatch`); `BlockingLeases` is the number of live session leases kept in this plugin's overlay after stale ones were pruned. An applied payload is byte-identical to 2.27.0. Both plugin READMEs gain a Troubleshooting section that says plainly that `browser_close` does not restart the launcher, and names the lease files and the record to inspect.
- `doctor --start` gains `--era <era>`: `classic` (the default, unchanged) or `2026`, a discover-first probe (#71) that sends `server/discover` and waits for its answer before it sends `initialize`. A legacy answer (the broker's `-32602`) is reported as the `start-discover` check and the handshake continues with `initialize`; a probe that is never answered fails the run as `server/discover timed out` within `--timeout`. `--era` without `--start`, or an unknown value, is a usage error.

### Changed

- Installer CLI is now version 1.1.1. This version bump triggers the fork's npm trusted-publishing workflow after merge to `main`.
- Installer CLI is now version 1.1.2. This version bump triggers the fork's npm trusted-publishing workflow after merge to `main`.
- Camoufox `password_manager` now delivers the full autofill its title promises: with the setting on, the overlay policy also relaxes `DisableFormHistory` and removes `formautofill@mozilla.org` from the extensions uninstall list, and the merged prefs grow from the three signon prefs to ten — form history, address-bar autofill, address and credit-card autofill, and keeping saved form data across shutdowns (plain-HTTP autofill stays off). The overlay's search restore is widened from five engines to the ten the pinned build's packaged configuration carries — Google (the default), DuckDuckGo, Bing, Wikipedia (en), Perplexity, Yahoo! JAPAN, Ecosia, Qwant, Startpage and 百度 — plus two policy-only additions the build's configuration does not define (Yahoo and Brave); the engine list stays editable, and Mojeek, which neither the build nor Firefox carries, is not seeded. With `password_manager` off the overlay policy keeps the build's form-history lock and formautofill uninstall unchanged.

### Fixed

- Installer 1.1.4 bundles the existing 2.29.0 runtime. Installer 1.1.3 bundled 2.28.0 even after the Claude Code plugins moved to 2.29.0. Updating the CLI alone does not switch an existing shim entry: update the engine at that entry’s data root and reconnect the harness. Entries on the same shim root pick up the same engine on reconnect; Claude Code’s native plugin and direct cache pins are updated separately. No broker, profile, or default-setting changes in this installer release.
- Windows reaping follow-ups (#70): the broker kills the backend tree in `beginShutdown` even when the launcher already exited (its surviving job members are stopped by a parent-id snapshot at a runtime launcher exit and by the whole-job sweep before a shutdown completes); a failed `taskkill` is retried once and then reported honestly as `backendKillFailure` in `browser_engine_status` and `browser_capabilities` (absent on healthy payloads) instead of being logged once and forgotten; a dead-backend restart waits up to 1.5 s for a just-stopped browser's exclusive-open engine lock (`parent.lock`) to clear before it reports the profile as held by another session; the broker waits at most 6 s for the Windows job-guard helper before it starts without the job, and the first-start handshake windows are measured from when the broker starts serving the client, so a slow helper cannot shorten them; the launchers' signal re-raise no longer kills itself into its own listener and never dying (they exit with 128 + signo).
- The `on_locked` default text in both plugin READMEs now matches the code: the default is `copy` (since 2.21.1), not the numbered `fallback` sibling, and under `profile_isolation` copy/copy-keep `fallback` never moves to a numbered sibling (the start is refused loudly).
- The broker no longer deadlocks a 2026-era client that sends `server/discover` and waits for its answer before `initialize` (#71). While the artifact directory is still unresolved and the backend is deferred, the broker answers the probe at once with the legacy JSON-RPC error `-32602` (the answer the pinned engines return for `server/discover`; never `-32022`), so the client falls back to the classic `initialize` handshake and the session starts normally. The probe line is still replayed byte-for-byte to the backend once it starts and its late answer is consumed, so the client receives exactly one answer under that id; the back-to-back discover-then-initialize path is unchanged.
- Camoufox overlay session leases are released when their launcher exits, and stale leases are pruned before the overlay is reported in use. Corrupt, foreign-engine, invalid-pid, dead-pid and recycled-pid leases are removed; a live launcher, an unidentified live pid and the session's own lease are kept and still fail closed, so a dead launcher's reused pid no longer blocks the overlay as `blocked-by-overlay` forever.
- The Camoufox overlay record now keeps the failure kind (for example `busy`, when another start is preparing the overlay) when the setup lock step fails before the overlay is created or verified; that path previously wrote a blocked record without a `failure` field, so the structured diagnostics had nothing to report for it.

## [1.15.1] - 2026-10-18

### Fixed

- Reclaim persistent-profile locks after the recorded owner process has exited,
  while preserving live, unreadable, malformed, or changed locks. Close and clean
  up newly created lock files when writing fails. Profile restarts must remain
  sequential because the final file check and removal are not atomic.

### Changed

- Refresh nine GitHub Actions with full commit SHA pins, align CodeQL steps,
  and use read-only workflow defaults while retaining explicit job permissions.
  The updates include fixes for workflow command injection in Docker metadata
  logs and token-variable logging in Scorecard.
- Clarify profile recovery, Docker scanning stages, and regression coverage in
  documentation and all ten supported translations.

## [1.15.0] - 2026-10-18

### Added

- Optional Allure Report 3 reporting for unit, integration, and distribution E2E
  tests, with local HTML generation and viewing, retry history, and sanitized
  screenshots and diagnostic attachments.
- Combined CI reports and artifacts across the platform matrix, with guarded PR
  report links published to a separate GitHub Pages repository and retained for
  14 days. PR comments group results into Linux, macOS, and Windows tables with
  separate architecture, Node.js, browser, suite, failure-count, and job-link columns.
- Real-browser tests using local pages for navigation, clicks, forms, uploads,
  downloads, persistent cookies and localStorage, session isolation, both humanization
  presets, proxies and GeoIP, extensions, CDP, and process cleanup. Fake upstream
  MCP tests remain separate from Chromium acceptance tests.
- Persistent fingerprint identities for explicitly configured CloakBrowser profiles,
  using the interoperable `.cloakbrowser-seed` file across launches.

### Changed

- Updated CloakBrowser to 0.6.3, including GeoIP locale fallback
  and Seychelles mapping, improved mouse, keyboard, and scroll behavior, the revised
  humanized action engine, isolated-world reads and event dispatch, faster dropdown
  selection, concurrent-download fixes, and Playwright 1.64 action visibility compatibility.
- Updated the upstream Playwright MCP npm dependency to 0.0.83, including the
  optional `browser_find.filename` argument for saving results to a file. Docker
  now uses the matching official MCP 0.0.83 multi-architecture image pinned by digest.
- Moved application tests, dependency audits, signature verification, and package
  installation checks into the required PR pipeline, with parallel native-platform
  and Docker matrices. Release jobs build and publish artifacts without repeating
  those tests; weekly and manual CI runs remain available.
- Centralized the tested Node.js majors, 22, 24, and 26, in the CI workflow for
  reuse by jobs, report aggregation, and documentation. Removed EOL Node.js 25 from
  the test matrix without changing the package's runtime engine range.
- Run Vitest files in separate worker processes, using the runner's available CPU
  parallelism in CI and at most four workers locally. Vitest's `--maxWorkers` option
  overrides the default.
- Parameterized documentation versions and runtime requirements, refreshed the
  English guides and all ten translations, and documented test execution and reports.
- Temporarily skipped three full-locale tests only for keyless Free Chromium on
  macOS because of [CloakBrowser #82](https://github.com/CloakHQ/CloakBrowser/issues/82).
  Other macOS proxy and GeoIP tests remain enabled.

### Removed

- Repository copies of generic specification-interview and task-packet instructions;
  engineering workflows use the globally installed skills.

### Fixed

- Start native date/time entry at the first editor segment with CloakBrowser
  0.6.2/0.6.3, preventing digits from being entered into the year field after the initial click.
- Publish persistent profile seeds exclusively on filesystems without hard-link
  support, including permission, unsupported-operation, and cross-device fallbacks.
- Apply a version- and source-verified compatibility fix for CloakBrowser 0.6.0–0.6.3
  humanize: preserve ancestor iframe visibility and allow detached DOM elements to
  be collected without modifying installed dependency files.
- Resolve Docker humanization against the Playwright core shipped in the pinned
  official MCP image instead of a mismatched npm copy.
- Stop canceled Streamable HTTP initialization before starting the upstream process,
  and release stdio bridge resources when stdin closes.
- Retry temporarily unavailable Chromium discovery endpoints and handle already
  aborted CDP bootstrap challenges without unhandled socket errors.
- Preserve safe native termination codes in CDP startup diagnostics while retaining
  generic HTTP errors and redacting launch arguments, paths, and credentials.
- Aggregate large test matrices and partial CI reruns without discarding producer
  manifests or reusing stale passing evidence. Publish HTML with separate assets
  to avoid GitHub's per-file size limit, and use workflow Node.js defaults when the
  publication environment does not provide an override.
- Separate CDP response-size and timeout tests so a short timeout cannot mask the
  response-size assertion on slower CI runners.

### Security

- Updated the MCP SDK to 1.32.1 and `proxy-addr` to 2.0.8 to address production
  dependency audit findings without weakening the CI gate.
- Validate the discovered proxy exit IP before applying GeoIP or explicit WebRTC
  fingerprint overrides, preventing caller-supplied values from bypassing discovery.
- Escape CDP challenge strings for JavaScript and embedded script contexts, and
  verify certificate trust and TLS peer hostnames in CDP TLS tests.

## [1.14.1] - 2026-09-27

### Fixed

- Fixed Streamable HTTP session termination so accepted `DELETE` requests
  dispose the upstream child process while rejected requests leave the session usable.
- Fixed managed CDP startup to stop when upstream browser tools report errors
  instead of continuing with an invalid browser generation.

## [1.14.0] - 2026-09-24

### Added

- Added managed CDP endpoints with capability-scoped access to individual
  CloakBrowser sessions, including generation recovery after a browser closes.
- Preserved upstream dynamic WebMCP discovery and invocation tools for selected
  CloakBrowser binaries that implement `document.modelContext`, including
  session-scoped `tools/list_changed` notifications and paginated cache
  invalidation.
- The bundled no-key CloakBrowser Chromium 146 does not implement WebMCP.
  A free CloakBrowser key selects the current binary, which supports it with
  one concurrent browser session.
- Added `--binary-path` and validated `CLOAKBROWSER_BINARY_PATH` support for a
  user-selected CloakBrowser executable. The selected path is process-scoped
  for Streamable HTTP sessions.
- Added stdio and Streamable HTTP configuration for official Playwright Extension
  connection mode, persistent-profile locking, and token redaction.

### Changed

- Updated Playwright MCP to 0.0.82, Playwright to
  1.64.0-alpha-1789764292000, and aligned the Docker baseline with its pinned
  multi-architecture image, retaining the existing public CLI, MCP, HTTP,
  Node.js, platform, and transport contracts.
- Updated the default upstream parity surface from 24 to 25 tools with
  `browser_emulate_media`.
- Refreshed supported npm and pinned GitHub Action dependencies.

## [1.13.0] - 2026-09-03

### Changed

- Updated Playwright MCP to 0.0.80 and CloakBrowser to 0.5.10, retaining the
  existing public CLI, MCP, HTTP, Node.js, platform, and transport contracts.
- Documented that Playwright MCP recordings can omit successful input and click
  actions with CloakBrowser's public v146 binary, tracked upstream in
  [CloakBrowser #532](https://github.com/CloakHQ/CloakBrowser/issues/532).
- Aligned the Docker baseline with Playwright MCP 0.0.80 and added
  `fonts-urw-base35` for CloakBrowser's upstream font fallback.
- Refreshed supported npm, documentation, and pinned GitHub Action dependencies.

### Fixed

- Preserved CloakBrowser launch-option errors and temporary runtime cleanup, and
  documented fail-closed GeoIP matching and explicit license failures.
- Extended Playwright MCP parity coverage to compare the `devtools` capability,
  including the recording tool schemas.

## [1.12.0] - 2026-08-18

### Changed

- Updated CloakBrowser to 0.5.7, retaining the bridge's humanized browser and
  persistent-context integrations while inheriting nested-frame humanization
  and caller-specified key-press delay preservation.
- Refreshed supported root and demo dependencies, including ESLint 10, the
  maintained Vitest ESLint plugin, npm 11.19.0, and Remotion 4.0.512.
- Extended the Docker-backed upstream parity scenario to cover a delayed key
  press in a nested frame with CloakBrowser humanization enabled.

## [1.11.0] - 2026-08-10

### Added

- Added validated `PLAYWRIGHT_MCP_CODEGEN` support for TypeScript, Python,
  Java, C#, and disabled code generation, plus validated
  `PLAYWRIGHT_MCP_SNAPSHOT_BOXES` generated-config support.
- Added Playwright MCP 0.0.79 WebP screenshot schema and runtime parity
  coverage, including the upstream settle timeout configuration.

### Changed

- Updated Playwright MCP to 0.0.79 and CloakBrowser to 0.5.6, retaining the
  existing humanized browser and persistent-context integrations.
- Refreshed supported npm, demo, Docker base-image, and pinned GitHub Action
  dependencies.
- Allowed compatibility generation to preserve an already manually translated
  localized row when package-version fields change.

### Removed

- Removed the obsolete `PLAYWRIGHT_MCP_OUTPUT_MODE` bridge and Docker default;
  it is no longer documented as a supported upstream setting.

## [1.10.0] - 2026-07-30

### Changed

- Upgraded CloakBrowser to 0.5.3 and added the startup-only Stable/Preview
  release-channel control.
- Inherited CloakBrowser's Windows font-profile argument alignment.

### Fixed

- Inherited CloakBrowser 0.5.3 authenticated-proxy GeoIP and per-launch proxy
  identity corrections.

## [1.9.0] - 2026-07-23

### Changed

- Updated CloakBrowser to 0.5.1 for GitHub free-tier sign-in, tier-aware
  diagnostics, authenticated HTTP proxy improvements, explicit GeoIP
  timezone/locale precedence, and the latest Chromium 150 Pro build.
- Refreshed compatible root npm and Python documentation dependencies and all
  pinned GitHub Actions, including the Node 24-based setup actions, while
  retaining ESLint 9 compatibility with the current Vitest lint plugin.

### Fixed

- Preserved CloakBrowser-generated fingerprint and native proxy launch
  arguments, retained Playwright proxy fallback for older binaries, and
  forwarded only the resolved CloakBrowser license key to the browser child.

## [1.8.0] - 2026-07-11

### Added

- Forwarded Playwright MCP's `browser_find` tool unchanged as part of the
  upstream 0.0.78 tool surface.

### Changed

- Refreshed npm, demo, Docker, and GitHub Actions dependencies, including
  Playwright MCP 0.0.78 and CloakBrowser 0.4.10.
- Updated supported development and CI Node.js versions to 22.13+ on the 22.x
  line and 24+.
- Aligned the release Docker build with the Playwright MCP 0.0.78 base image
  used by the application and parity checks.

## [1.7.0] - 2026-07-07

### Added

- Added a Hadolint pull request check and Docker-backed `npm run docker:lint`
  command for Dockerfile linting.
- Added ESLint plugin coverage for Node.js, import, Vitest, and regular
  expression checks.
- Added comparison and recipe documentation that explains when to use
  CloakBrowser MCP instead of plain upstream `@playwright/mcp`.
- Added README and docs homepage demo video coverage for npm startup, humanized
  prompt typing, web research, daily automation, and testing workflows.
- Added an Animated WebP demo asset and npm commands for rendering the README
  and docs demo from the generated MP4.

### Changed

- Updated the CloakBrowser dependency to `^0.4.8` and forwarded
  CloakBrowser-generated default launch args such as `--start-maximized`.
- Updated contributor and security policy documentation to reflect the current
  Node.js requirement and published release support policy.
- Made bridge CLI boolean environment variables reject unknown string values
  instead of silently treating typos as `false`.

### Fixed

- Handled malformed Streamable HTTP Host or URL values without surfacing an
  internal routing error.

### Security

- Narrowed upstream child-process environment inheritance to an allowlist so
  unrelated tokens and CI secrets are not forwarded by default.
- Added an advisory filesystem lock for persistent browser profiles across
  bridge processes.
- Added a Streamable HTTP startup warning for non-loopback HTTP binds without
  built-in auth or TLS, and documented the Docker no-sandbox trade-off.

## [1.6.1] - 2026-07-05

### Added

- Added a bundled MCP server schema and automated schema update workflow so
  `server.json` validation no longer depends on fetching the schema at runtime.
- Added CloakBrowser dependency metadata to the MkDocs project macros and
  generated `llms.txt` compatibility values from the same release metadata.

### Changed

- Updated the CloakBrowser dependency to `^0.4.7`.
- Updated npm dependencies and pinned Docker GitHub Actions used by CI and
  release workflows.

### Fixed

- Fixed duplicate Streamable HTTP request body reads.

## [1.6.0] - 2026-06-30

### Added

- Added persistent browser profile support through `PLAYWRIGHT_MCP_USER_DATA_DIR`
  and Streamable HTTP session metadata, including writable directory validation
  and in-process duplicate profile protection.
- Added validated context option support through
  `CLOAK_PLAYWRIGHT_MCP_CONTEXT_OPTIONS` and Streamable HTTP session metadata.
- Added extension path support through `CLOAK_PLAYWRIGHT_MCP_EXTENSION_PATHS`
  and Streamable HTTP session metadata, backed by CloakBrowser launch argument
  generation and persistent profile requirements.
- Added a CloakBrowser upstream monitor job and helper script alongside the
  Playwright MCP upstream monitor.
- Added Docker and extension documentation for persistent `/data` profiles,
  mounted extension directories, and cross-platform path handling.
- Added code-assistant E2E runbook coverage for single-subagent full tool
  sweeps and parallel multisession checks against one shared Streamable HTTP
  MCP server.

### Changed

- Updated the upstream Playwright MCP dependency and Docker baseline to
  `@playwright/mcp` `^0.0.77` and
  `mcr.microsoft.com/playwright/mcp:v0.0.77`.
- Updated the CloakBrowser dependency to `^0.4.5`.
- Switched the humanized input integration to CloakBrowser's public JavaScript
  helper surface while keeping the generated Playwright MCP config flow intact.
- Derived the Playwright MCP package tag used by the Tools documentation from
  the MkDocs project macro metadata.
- Simplified the release workflow so release publishing no longer repeats PR
  CI release checks or Docker smoke, and documentation deployment waits for
  npm, Docker, and MCP Registry publishing to succeed.

### Fixed

- Clarified Streamable HTTP metadata validation and normalized profile path
  assertions for cross-platform CI behavior.

## [1.5.0] - 2026-06-27

### Added

- Added a bridge option to match CloakBrowser timezone and locale fingerprint
  flags to the configured proxy's GeoIP location.
- Added a bridge option for CloakBrowser human-like mouse, keyboard, and scroll
  behavior with global and per-session Streamable HTTP configuration, including
  `default` and `careful` human presets.
- Auto-cleanup of stale Chromium `SingletonLock` files on stdio startup to prevent
  "Browser is already in use" errors after an unclean shutdown (SIGKILL/crash).
  Covers Linux, macOS, and Windows profile paths and lock formats, and skips
  locks whose owning process is still alive or whose status is indeterminate
  (EPERM / EACCES).

### Changed

- Extracted the singleton-lock cleanup logic into a new
  `src/cli/singleton-lock-cleanup.ts` module with platform-aware path
  resolution (POSIX XDG cache vs Windows `%LOCALAPPDATA%`) and a private
  `process.kill(pid, 0)` probe so the safety guarantees can be unit-tested
  with `vi.spyOn(process, 'kill')` instead of touching the global state.

## [1.4.0] - 2026-06-21

### Added

- Added pino-backed operational logging for Streamable HTTP startup and
  completed HTTP requests.
- Added protocol-selectable Streamable HTTP HTTPS support with certificate,
  key, PFX, and passphrase configuration.
- Added packaged CLI end-to-end coverage for stdio, Streamable HTTP, auth,
  HTTPS, CLI/env options, and doctor JSON output.
- Added generated compatibility tables shared by the README and documentation.

### Changed

- Expanded supported npm validation to Node.js 22 through 26 across Linux
  x64/arm64, macOS arm64/x64, and Windows x64.
- Expanded Docker release validation and publishing to `linux/amd64` and
  `linux/arm64`.
- Updated MCP client installation documentation for npm, Docker, Codex CLI,
  Claude Code, Claude Desktop, VS Code, Cursor, Continue, Windsurf/Cascade,
  Goose, Warp, and Streamable HTTP.
- Updated `@playwright/mcp` dependency to `^0.0.76`.
- Updated Playwright MCP Docker base image to `mcr.microsoft.com/playwright/mcp:v0.0.76`.
- Updated CloakBrowser dependency to `^0.3.32`.

### Fixed

- Hardened internal Streamable HTTP error responses so server exception details
  are not exposed to clients.
- Replaced global test TLS validation disabling with a scoped fixture
  certificate trust path.
- Fixed cross-platform command, path, line-ending, and import resolution issues
  for Windows, macOS, and Linux CI.

## [1.3.0] - 2026-06-06

### Added

- Added a project release skill for AI agents to prepare, publish, verify, and
  recover releases.
- Added a project Pull Request skill for AI agents to prepare, create, update,
  and report PRs consistently.
- Added property-based tests for CLI and environment parsing.
- Added agent instructions for supply-chain hardening and GitHub security
  changes.
- Added Streamable HTTP `GET /healthz` and `GET /readyz` probes for health and
  readiness checks.
- Added the `cloakbrowser-mcp doctor` diagnostics command with human and JSON
  output.
- Added a stable upstream Playwright MCP tool list reference to the Tools
  documentation.

### Changed

- Added the Advanced SEO MkDocs plugin for generated documentation metadata.
- Hardened GitHub workflow token permissions and pinned workflow actions.
- Updated CloakBrowser dependency to `^0.3.31`.
- Updated documentation dependency minimums for MkDocs plugins.
- Updated npm development dependency minimums to current compatible releases.
- Expanded Node.js workflow check coverage across major versions 20 through
  26.
- Updated the project Pull Request skill to assign PRs to the authenticated
  GitHub user by default.

## [1.2.7] - 2026-06-04

### Added

- Added Docker Hub publication and MCP Registry metadata for
  `docker.io/swimmwatch/cloakbrowser-mcp` alongside GHCR.
- Added automatic Docker Hub repository overview updates from a
  Docker-specific README.
- Added a Docker Hub pulls badge to the README.

## [1.2.6] - 2026-05-31

### Added

- Added a registry verification script for official MCP Registry, npm package,
  GHCR image, and GitHub MCP Registry visibility checks.
- Added documentation that distinguishes official MCP Registry publication from
  GitHub's curated `github.com/mcp` registry surface.

### Changed

- Refined registry-facing package and server metadata to describe the project
  as a Playwright MCP-compatible browser automation bridge.

## [1.2.5] - 2026-05-27

### Changed

- Replaced the separate npm, Docker, documentation, and MCP Registry release workflows with one unified `Release` workflow.
- Simplified the local `MCP Registry Publish` composite action so npm and Docker publication ordering is handled by workflow job dependencies.
- Added Glama ownership metadata, score badge, and release checklist documentation before the stable `1.2.5` release.

### Fixed

- Added retries with fresh GitHub OIDC login attempts around MCP Registry publishing to tolerate transient registry gateway timeouts.

## [1.2.3] - 2026-05-27

### Changed

- Refactored MCP Registry release publishing into a local `MCP Registry Publish` composite GitHub Action.
- Added a dedicated README badge for the official MCP Registry listing.

## [1.2.2] - 2026-05-27

### Fixed

- Fixed MCP Registry release verification to use the official registry API response shape.
- Made MCP Registry release reruns skip publishing when the target server version is already visible.

## [1.2.1] - 2026-05-27

### Fixed

- Removed the OCI package `registryBaseUrl` from `server.json` so official MCP Registry publishing accepts the GHCR image metadata.
- Added local validation for the official MCP Registry OCI metadata rule.

## [1.2.0] - 2026-05-27

### Added

- Added official MCP Registry publishing through `mcp-publisher` and GitHub Actions OIDC.

## [1.1.0] - 2026-05-24

### Added

- Added optional Streamable HTTP transport with per-session bridge isolation, in-memory session metadata, Bearer token support, and HTTP configuration flags.
- Added Codecov coverage upload and a README coverage badge.

### Fixed

- Streamable HTTP sessions now start upstream Playwright MCP with isolated browser profiles for concurrent users.
- Generated CLI docs no longer trigger infinite rebuilds during `mkdocs serve`.
- Hardened Streamable HTTP authorization parsing, IPv6 endpoint matching, and internal error responses.

### Security

- Updated the Vitest/Vite development test stack to patched transitive `vite` and `esbuild` versions.

## [1.0.2] - 2026-05-23

### Changed

- Migrated npm publishing from `NPM_TOKEN` authentication to npm Trusted Publishing with GitHub Actions OIDC.

## [1.0.1] - 2026-05-23

### Fixed

- Removed the direct `push` trigger from the main quality `CI` workflow while keeping pull request and manual runs.

## [1.0.0] - 2026-05-23

### Changed

- Rebuilt the runtime as a stdio bridge over upstream `@playwright/mcp`.
- Replaced the native browser adapter, tool registry, capability model, artifact manager, origin policy, and custom browser tool implementations with upstream Playwright MCP forwarding.
- Docker now uses `mcr.microsoft.com/playwright/mcp:v0.0.75` as the runtime base.
- npm publishing is now CLI-focused; no supported programmatic server API is exported.
- Configuration now uses `PLAYWRIGHT_MCP_*` for upstream behavior and `CLOAK_PLAYWRIGHT_MCP_*` for Cloak-specific bridge toggles.
- Documentation now leads with npm and Docker usage and groups development, testing, and architecture under contributor documentation.
- The outer bridge supports stdio transport only; upstream HTTP/SSE transport is not proxied.
- Upstream Playwright MCP contracts are authoritative and may change when the pinned upstream version changes.

### Added

- Generated Playwright MCP config that injects the CloakBrowser executable path into `browser.launchOptions.executablePath`.
- MCP proxy that forwards upstream tool list and tool calls unchanged.
- Local read-only introspection tools: `cloakbrowser_binary_info` and `cloakbrowser_bridge_info`.
- Console message fallback patch promoted from the experiment into the bridge runtime.
- Bridge-focused unit tests for environment parsing, config generation, launch args, and local tools.
- Integration test that verifies forwarding through a fake upstream MCP child process.
- Docker smoke and upstream parity comparison script.

### Removed

- Old `CLOAKBROWSER_MCP_*` environment aliases.
- `browser_get_config` custom implementation, verify helpers, and capability-gated project extensions.
- Native `createServer`, `ToolRegistry`, `BrowserAdapter`, `MockBrowserAdapter`, `SessionManager`, and related public exports.
- Generated configuration documentation based on the removed native config schema.
- Public SEO setup guide and stale roadmap page from the published documentation.

[Unreleased]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.15.1...HEAD
[1.15.1]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.15.0...v1.15.1
[1.15.0]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.14.1...v1.15.0
[1.14.1]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.14.0...v1.14.1
[1.14.0]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.13.0...v1.14.0
[1.13.0]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.12.0...v1.13.0
[1.12.0]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.11.0...v1.12.0
[1.11.0]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.10.0...v1.11.0
[1.10.0]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.9.0...v1.10.0
[1.9.0]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.8.0...v1.9.0
[1.8.0]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.7.0...v1.8.0
[1.7.0]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.6.1...v1.7.0
[1.6.1]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.5.0...v1.6.0
[1.5.0]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.2.7...v1.3.0
[1.2.7]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.2.6...v1.2.7
[1.2.6]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.2.5...v1.2.6
[1.2.5]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.2.3...v1.2.5
[1.2.3]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.2.2...v1.2.3
[1.2.2]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.2.1...v1.2.2
[1.2.1]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.2.0...v1.2.1
[1.2.0]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.0.2...v1.1.0
[1.0.2]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.0.1...v1.0.2
[1.0.1]: https://github.com/swimmwatch/cloakbrowser-mcp/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/swimmwatch/cloakbrowser-mcp/releases/tag/v1.0.0
