"""Entry point for camoufox-playwright-mcp that is safe on Windows.

The wrapper's stdio server starts an anyio signal watchdog unconditionally
(``camoufox_playwright_mcp.mcp.server._run_with_watchdog``). anyio's
``open_signal_receiver`` is not implemented on Windows: asyncio's
``add_signal_handler`` raises ``NotImplementedError`` and the server exits before
answering ``initialize``. The pinned wrapper 0.1.6 has no switch for it.

The broker owns shutdown on every platform: stdin EOF, then ``taskkill /T`` on
Windows. The watchdog therefore adds nothing there, and this entry point replaces
only that one receiver with an empty one, then runs the unmodified wrapper. On
POSIX the shim is not installed and the wrapper runs exactly as shipped.

A second Windows-only adjustment runs in the same branch: a guarded warm-up
import of ``camoufox.async_api``. The wrapper loads that module lazily inside
its first browser tool handler, and on Windows the numpy/orjson extension load
blocks while the MCP stdio reader has a ``readline()`` outstanding, freezing the
whole event loop until the client sends another line. Importing it here, before
the wrapper starts serving stdio, removes that concurrency.

A fourth step carries the plugin-owned overlay build (plugin 2.17.0). The
`camoufox` launcher always runs on that overlay, so it sets
`STEALTH_CAMOUFOX_OVERLAY_STATE=applied`; this entry then removes a user
`browser.camoufoxOptions.executable_path` from this session's copy of the wrapper
config so it cannot silently bypass the overlay (the search transform and - with
`password_manager` on - the password policies live in the overlay's own
`distribution/policies.json`, so no pref is needed for search). When the password
keys are in that document the launcher also sets
`STEALTH_PASSWORD_MANAGER_STATE=overlay`, and this entry merges the saved-login
and autofill prefs into the same per-profile `CAMOUFOX_MCP_CONFIG` the identity uses (one
file, never two writers racing). A build that no longer locks the login manager
off is used as-is with the same prefs (`state=prefs`). Nothing here formats, reads
or logs a credential: the plugin never opens the profile's login store. With the
overlay blocked or stock the environment is left exactly as before.
"""

from __future__ import annotations

import errno
import hashlib
import json
import os
import shutil
import sys
import threading
import time
import weakref

IDENTITY_MODE_ENV = 'STEALTH_IDENTITY_MODE'
IDENTITY_MODES = ('profile', 'random')
IDENTITY_MODE_DEFAULT = 'profile'
IDENTITY_FILE_NAME = '.camoufox-identity.json'
IDENTITY_VERSION = 1
IDENTITY_ENGINE = 'camoufox'
USER_DATA_ENV = 'PLAYWRIGHT_MCP_USER_DATA_DIR'
ISOLATED_ENV = 'PLAYWRIGHT_MCP_ISOLATED'
BUILD_ENV = 'CAMOUFOX_BROWSER_BUILD'
PLUGIN_DATA_ENV = 'CLAUDE_PLUGIN_DATA'
# The alias for installs without a plugin manager. CLAUDE_PLUGIN_DATA wins when
# both are set, so a host-level alias cannot move a working plugin install.
ALIAS_DATA_ENV = 'STEALTH_DATA_DIR'
CONFIG_ENV_NAMES = ('CAMOUFOX_MCP_CONFIG', 'PLAYWRIGHT_MCP_CONFIG')
PLUGIN_DATA_FALLBACK = '.camoufox-mcp-plugin'
CONFIG_DIR_PARTS = ('config', 'camoufox')
LOG_PREFIX = 'camoufox identity:'

PASSWORD_MANAGER_STATE_ENV = 'STEALTH_PASSWORD_MANAGER_STATE'
PASSWORD_MANAGER_STATE_OVERLAY = 'overlay'
PASSWORD_MANAGER_STATE_PREFS = 'prefs'
PASSWORD_MANAGER_STATES = (PASSWORD_MANAGER_STATE_OVERLAY, PASSWORD_MANAGER_STATE_PREFS)
# The launcher's overlay state (2.17.0). `applied` means the session runs the
# plugin-owned overlay build; the search transform is in that build's policy, so
# nothing else is merged for it - only a user `executable_path` is stripped from
# this session's config copy, because it would silently bypass the overlay.
OVERLAY_STATE_ENV = 'STEALTH_CAMOUFOX_OVERLAY_STATE'
OVERLAY_STATE_APPLIED = 'applied'
PASSWORD_LOG_PREFIX = 'camoufox passwords:'
# The prefs this setting owns (mirror of PASSWORD_MANAGER_PREFS in
# lib/password-manager.mjs). Plain-HTTP autofill stays off (USER DECISION P3);
# form history and address/credit-card autofill ARE included (2.27.0, Q1 = A,
# reversing the earlier P9 exclusion), including keeping saved form data across
# shutdowns. `toolkit.policies.perUserDir` is deliberately never set: with the
# overlay the install policies are already the modified ones, and that pref with
# no readable file disables every policy (the 2.15.0 finding).
PASSWORD_PREFS = {
    'signon.rememberSignons': True,
    'signon.autofillForms': True,
    'signon.autofillForms.http': False,
    'signon.formlessCapture.enabled': True,
    'browser.formfill.enable': True,
    'browser.urlbar.autoFill': True,
    'extensions.formautofill.addresses.enabled': True,
    'extensions.formautofill.creditCards.enabled': True,
    'extensions.formautofill.addresses.supported': 'on',
    'extensions.formautofill.creditCards.supported': 'on',
    'privacy.clearOnShutdown_v2.formdata': False,
}
WINDOWS_NO_LAUNCHER_ARG = '-no-launcher'
HUMANIZE_ENV = 'CLOAK_PLAYWRIGHT_MCP_HUMANIZE'
HUMANIZE_LOG_PREFIX = 'camoufox humanize:'
STEALTH_HAZARDS_PREFIX = '[camoufox-stealth-hazards] '
STEALTH_HAZARDS_VERSION = 1
STEALTH_HAZARDS_LOG_PREFIX = 'camoufox stealth:'
_TRUE_VALUES = ('true', '1', 'yes', 'on')
_FALSE_VALUES = ('false', '0', 'no', 'off')
_MAX_MANIFEST_BYTES = 2 * 1024 * 1024
LEGACY_USER_JS_KEYS = frozenset({
    'network.http.max-connections',
    'network.http.max-connections-per-server',
    'network.http.max-persistent-connections-per-proxy',
    'network.http.max-persistent-connections-per-server',
    'network.http.pipelining.maxrequests',
    'network.http.pipelining',
    'plugin.expose_full_path',
    'browser.turbo.enabled',
})
CAMOUCAT_PREFS_KEYS = frozenset({
    'gfx.blacklist.webgpu',
    'privacy.baselineFingerprintingProtection.overrides',
})
NEW_WINDOW_SENTINEL_NAME = '.juggler-open-new-window'
OMNI_CACHE_STAMP_NAME = '.sabm-omni-cache-stamp'
BROWSER_TABS_DESCRIPTION = (
    "List, create, close, or select a browser tab. For action='new', "
    "target='tab' (default) opens a tab in the current window and "
    "target='window' opens a new browser window."
)
BROWSER_TABS_TARGET_DESCRIPTION = (
    "Where to open a new page for action='new': 'tab' (default, same window) "
    "or 'window' (new browser window)."
)
_NEW_PAGE_LOCKS: weakref.WeakKeyDictionary[object, object] = weakref.WeakKeyDictionary()
# The one user key that would silently win over the launcher's overlay
# executable: the wrapper turns `camoufoxOptions.executable_path` into an explicit
# `launch_options` kwarg, which outranks `CAMOUFOX_EXECUTABLE_PATH`.
PASSWORD_EXECUTABLE_KEY = 'executable_path'


def _log(message: str) -> None:
    print(f'{LOG_PREFIX} {message}', file=sys.stderr, flush=True)


def _password_log(message: str) -> None:
    print(f'{PASSWORD_LOG_PREFIX} {message}', file=sys.stderr, flush=True)


def identity_mode(env=None):
    """The resolved identity mode and one warning when the value was unusable."""
    source = os.environ if env is None else env
    raw = source.get(IDENTITY_MODE_ENV)
    value = raw.strip() if isinstance(raw, str) else ''
    if value == '' or value.startswith('${'):
        # Unset is the default; an unsubstituted placeholder means the client
        # did not fill the setting, which is the default too.
        return IDENTITY_MODE_DEFAULT, None
    folded = value.lower()
    if folded in IDENTITY_MODES:
        return folded, None
    return IDENTITY_MODE_DEFAULT, f'ignoring unknown identity_mode "{value}"; using "{IDENTITY_MODE_DEFAULT}"'


def host_os(platform=None):
    """The Camoufox name for this host OS, or None when it is not one it knows."""
    name = sys.platform if platform is None else platform
    if name == 'win32' or name.startswith('win'):
        return 'windows'
    if name == 'darwin':
        return 'macos'
    if name.startswith('linux'):
        return 'linux'
    return None


def is_isolated(env=None) -> bool:
    source = os.environ if env is None else env
    value = source.get(ISOLATED_ENV)
    return isinstance(value, str) and value.strip().lower() in ('true', '1')


def identity_path(profile_dir: str) -> str:
    return os.path.join(profile_dir, IDENTITY_FILE_NAME)


def _timestamp() -> str:
    return time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())


def _valid_fingerprint(value) -> bool:
    """The minimum shape a stored fpgen fingerprint must have to be usable.

    A complete fpgen record carries far more, but these are the fields Camoufox's
    coherence pass and the identity seed need; a file without them is corrupt.
    """
    if not isinstance(value, dict):
        return False
    navigator = value.get('navigator')
    screen = value.get('screen')
    if not isinstance(navigator, dict) or not isinstance(screen, dict):
        return False
    user_agent = navigator.get('userAgent')
    if not isinstance(user_agent, str) or user_agent.strip() == '':
        return False
    width = screen.get('width')
    height = screen.get('height')
    return (
        isinstance(width, (int, float)) and not isinstance(width, bool) and width > 0
        and isinstance(height, (int, float)) and not isinstance(height, bool) and height > 0
    )


def valid_identity(value) -> bool:
    return isinstance(value, dict) and _valid_fingerprint(value.get('fingerprint'))


def read_identity(path: str):
    """('missing'|'present'|'corrupt', data or None). Never raises."""
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            text = handle.read()
    except FileNotFoundError:
        return 'missing', None
    except (OSError, UnicodeError):
        return 'corrupt', None
    try:
        data = json.loads(text)
    except (json.JSONDecodeError, ValueError):
        return 'corrupt', None
    if not valid_identity(data):
        return 'corrupt', None
    return 'present', data


def _default_generate(os_name):
    from camoufox.fingerprints import generate_fingerprint

    if os_name is None:
        return generate_fingerprint()
    return generate_fingerprint(os=os_name)


def _write_new_identity(path: str, data) -> bool:
    """Create the file exclusively; False when another process won the race."""
    payload = f'{json.dumps(data, indent=2, ensure_ascii=False)}\n'.encode('utf-8')
    try:
        descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        return False
    try:
        with os.fdopen(descriptor, 'wb') as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
    except OSError:
        # A torn file would read as corrupt on the next launch; remove our own
        # half-written file rather than leave it.
        try:
            os.remove(path)
        except OSError:
            pass
        raise
    return True


def ensure_identity(path, os_name, build, generate=None, log=_log):
    """Read or create the stored identity.

    Returns (fingerprint, stored_os, createdAt) or None when the identity cannot
    be read or created; the caller then starts without a pinned identity.
    """
    draw = _default_generate if generate is None else generate
    state, data = read_identity(path)
    if state == 'present':
        created = data.get('createdAt')
        stored_os = data.get('os')
        return (
            data['fingerprint'],
            stored_os if isinstance(stored_os, str) and stored_os.strip() != '' else os_name,
            created if isinstance(created, str) and created.strip() != '' else None,
        )
    regenerated_from = None
    if state == 'corrupt':
        try:
            os.remove(path)
        except OSError as exc:
            # Unreadable and not removable: never fail the start over an
            # identity, and never pass a file the wrapper cannot use.
            log(f'cannot remove the unreadable identity file {path}: {exc}; this start draws a new identity')
            return None
        regenerated_from = _timestamp()
        log(f'the identity file {path} was corrupt; removed it and drawing a new identity')
    try:
        fingerprint = draw(os_name)
    except Exception as exc:  # noqa: BLE001 - identity generation must never stop the server
        log(f'cannot generate a device identity for {path}: {exc}; this start keeps a random one')
        return None
    if not _valid_fingerprint(fingerprint):
        log(f'the generated identity for {path} is incomplete; this start keeps a random one')
        return None
    created = _timestamp()
    record = {
        'version': IDENTITY_VERSION,
        'engine': IDENTITY_ENGINE,
        'createdAt': created,
        'build': build if isinstance(build, str) and build.strip() != '' else None,
        'os': os_name,
        'fingerprint': fingerprint,
    }
    if regenerated_from is not None:
        record['regeneratedAt'] = regenerated_from
    try:
        created_here = _write_new_identity(path, record)
    except OSError as exc:
        log(f'cannot store the device identity in {path}: {exc}; this start keeps a random one')
        return None
    if not created_here:
        # Another process created the file between our read and our write.
        # Use its identity, never ours, so the profile keeps one device.
        state, data = read_identity(path)
        if state != 'present':
            log(f'the identity file {path} appeared but is unreadable; this start keeps a random one')
            return None
        created = data.get('createdAt')
        stored_os = data.get('os')
        return (
            data['fingerprint'],
            stored_os if isinstance(stored_os, str) and stored_os.strip() != '' else os_name,
            created if isinstance(created, str) and created.strip() != '' else None,
        )
    log(f'stored a new device identity in {path} (generated for {os_name or "any OS"})')
    return fingerprint, os_name, created


def plugin_data_dir(env=None) -> str:
    """Resolve the one data root, with the same rule as the JS launchers.

    CLAUDE_PLUGIN_DATA wins over STEALTH_DATA_DIR so an alias exported by a host
    shell cannot move a plugin-managed install. An unusable alias is ignored
    with exactly one log line; no directory is created here.
    """
    source = os.environ if env is None else env
    plugin = source.get(PLUGIN_DATA_ENV)
    plugin = plugin.strip() if isinstance(plugin, str) else ''
    has_alias = ALIAS_DATA_ENV in source and source.get(ALIAS_DATA_ENV) is not None
    alias = source.get(ALIAS_DATA_ENV)
    alias = alias.strip() if isinstance(alias, str) else ''
    if has_alias:
        if plugin:
            _log(
                'STEALTH_DATA_DIR is ignored because CLAUDE_PLUGIN_DATA is set; '
                'the plugin manager data root is kept, so a host-level alias '
                'cannot move this install.'
            )
        elif alias == '':
            _log('STEALTH_DATA_DIR is empty; the built-in fallback data root is kept.')
        elif (
            '${' in alias
            or not os.path.isabs(alias)
            or '\x00' in alias
            or '\n' in alias
            or '\r' in alias
        ):
            _log(
                f'STEALTH_DATA_DIR: ignoring unusable value {alias!r}; a data root '
                'must be an absolute path with no placeholder or control characters.'
            )
        else:
            return os.path.abspath(alias)
    if plugin:
        # Already trimmed and absolute: keep it byte-identical, as the launchers
        # do. Do not normalise it with os.path.abspath().
        return plugin
    return os.path.join(os.path.expanduser('~'), PLUGIN_DATA_FALLBACK)


def launch_config_path(profile_dir: str, env=None) -> str:
    """A per-profile config file, so two profiles never share one document."""
    key = os.path.normcase(os.path.abspath(profile_dir)).encode('utf-8')
    digest = hashlib.sha256(key).hexdigest()[:16]
    return os.path.join(plugin_data_dir(env), *CONFIG_DIR_PARTS, f'identity-{digest}.json')


def user_config_path(env=None):
    source = os.environ if env is None else env
    for name in CONFIG_ENV_NAMES:
        value = source.get(name)
        if isinstance(value, str) and value.strip() != '':
            return os.path.abspath(value.strip())
    return None


def usable_json_config(path):
    """(config, None) for a usable JSON object, else (None, reason)."""
    try:
        with open(path, 'r', encoding='utf-8') as handle:
            text = handle.read()
    except FileNotFoundError:
        return None, 'does not exist'
    except (OSError, UnicodeError) as exc:
        return None, f'cannot be read ({exc})'
    try:
        config = json.loads(text.lstrip('﻿'))
    except (json.JSONDecodeError, ValueError):
        return None, 'is not JSON (an INI config or malformed)'
    if not isinstance(config, dict):
        return None, 'is not a JSON object'
    browser = config.get('browser')
    if browser is not None and not isinstance(browser, dict):
        return None, 'has a "browser" value that is not an object'
    options = browser.get('camoufoxOptions') if isinstance(browser, dict) else None
    if options is not None and not isinstance(options, dict):
        return None, 'has a "browser.camoufoxOptions" value that is not an object'
    return config, None


def _write_config_file(path: str, config) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temporary = f'{path}.tmp-{os.getpid()}'
    try:
        with open(temporary, 'w', encoding='utf-8', newline='\n') as handle:
            handle.write(json.dumps(config, indent=2, ensure_ascii=False))
            handle.write('\n')
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    finally:
        try:
            os.remove(temporary)
        except OSError:
            pass


class _LaunchConfigContext:
    """Shared in-memory launch-config buffer for a single-pass startup merge."""

    def __init__(self, env):
        self.env = env
        self.theirs = user_config_path(env)
        self.config = None
        self.loaded = False
        self.load_error = None
        self.dirty = False
        self.target = None
        self.writes = 0
        self.written_path = None
        self.pending_logs: list[tuple[object, str]] = []

    def load(self):
        """Return (config_dict, None) or (None, reason). Reads disk at most once."""
        if self.loaded:
            if self.load_error is not None:
                return None, self.load_error
            return self.config, None
        self.loaded = True
        if self.theirs is None:
            self.config = {}
            return self.config, None
        loaded, reason = usable_json_config(self.theirs)
        if loaded is None:
            self.load_error = reason
            return None, reason
        self.config = loaded
        return self.config, None

    def set_target(self, scope: str) -> str:
        if self.target is None:
            self.target = launch_config_path(os.path.abspath(scope), self.env)
        return self.target

    def mark_dirty(self, scope: str) -> str:
        target = self.set_target(scope)
        self.dirty = True
        return target

    def defer_log(self, log, message: str) -> None:
        self.pending_logs.append((log, message))

    def flush(self, log=_log) -> dict:
        """Write the merged config atomically at most once per dirty pass."""
        if not self.dirty or self.config is None or self.target is None:
            return {'written': False, 'configFile': None, 'writes': self.writes}
        try:
            _write_config_file(self.target, self.config)
        except OSError as exc:
            self.pending_logs.clear()
            log(f'cannot write the launch config {self.target}: {exc}')
            return {'written': False, 'configFile': None, 'writes': self.writes, 'error': str(exc)}
        self.env['CAMOUFOX_MCP_CONFIG'] = self.target
        self.dirty = False
        self.writes += 1
        self.written_path = self.target
        pending = list(self.pending_logs)
        self.pending_logs.clear()
        for entry_log, entry_message in pending:
            entry_log(entry_message)
        return {'written': True, 'configFile': self.target, 'writes': self.writes}


_CURRENT_CONFIG_CTX: _LaunchConfigContext | None = None


def _begin_launch_config(env=None) -> _LaunchConfigContext:
    global _CURRENT_CONFIG_CTX
    source = os.environ if env is None else env
    _CURRENT_CONFIG_CTX = _LaunchConfigContext(source)
    return _CURRENT_CONFIG_CTX


def _flush_launch_config(log=_log) -> dict:
    if _CURRENT_CONFIG_CTX is None:
        return {'written': False, 'configFile': None, 'writes': 0}
    try:
        return _CURRENT_CONFIG_CTX.flush(log=log)
    finally:
        _end_launch_config()


def _end_launch_config() -> None:
    global _CURRENT_CONFIG_CTX
    _CURRENT_CONFIG_CTX = None


def _merge_identity_into_config(config, fingerprint, os_name, user_path, log=_log):
    browser = config.get('browser')
    if browser is None:
        browser = {}
        config['browser'] = browser
    options = browser.get('camoufoxOptions')
    if options is None:
        options = {}
        browser['camoufoxOptions'] = options
    if user_path is not None and any(name in options for name in ('fingerprint', 'fingerprint_preset', 'os')):
        log(
            f'the config file {user_path} already sets a fingerprint; this session uses the profile identity instead '
            '(your file is unchanged)',
        )
    options['fingerprint'] = fingerprint
    if os_name is not None:
        options['os'] = os_name
    else:
        options.pop('os', None)
    return config


def launch_config(profile_dir, fingerprint, os_name, user_config, user_path, env=None, log=_log):
    """Write the config file the wrapper will read; set CAMOUFOX_MCP_CONFIG.

    Returns the path, or None when the file cannot be written. A user's JSON
    config (already parsed by the caller) is copied into the plugin data
    directory with our identity merged in; every other key of theirs is kept.
    Our identity keys win in the copy: the setting is what pins a generated
    identity, and the user's own file is never edited.
    """
    source = os.environ if env is None else env
    config = user_config if user_config is not None else {}
    _merge_identity_into_config(config, fingerprint, os_name, user_path if user_config is not None else None, log=log)
    target = launch_config_path(profile_dir, source)
    try:
        _write_config_file(target, config)
    except OSError as exc:
        log(f'cannot write the launch config {target}: {exc}; this start keeps a random identity')
        return None
    return target


def apply_identity(env=None, generate=None, log=_log, _ctx: _LaunchConfigContext | None = None):
    """Pin the stored device identity for this launch when the mode asks for it.

    Sets CAMOUFOX_MCP_CONFIG in ``env`` (``os.environ`` by default) so the
    wrapper, imported after this call, reads the generated config. Returns a
    small status dict; it never raises for a normal failure path, and it never
    starts a browser or touches the user's own config file.
    """
    source = os.environ if env is None else env
    mode, warning = identity_mode(source)
    if warning is not None:
        log(warning)
    if mode == 'random':
        return {'mode': mode, 'applied': False, 'reason': 'mode'}
    if is_isolated(source):
        return {'mode': mode, 'applied': False, 'reason': 'isolated'}
    raw_profile = source.get(USER_DATA_ENV)
    profile_dir = raw_profile.strip() if isinstance(raw_profile, str) else ''
    if profile_dir == '':
        log('no browser profile directory is set, so this start keeps a random device identity')
        return {'mode': mode, 'applied': False, 'reason': 'no-profile'}
    profile_dir = os.path.abspath(profile_dir)
    # The user's own config decides whether an identity can be applied at all:
    # an INI or unreadable file is left untouched and today's behaviour kept, so
    # no identity file is generated for a pin that would never reach the browser.
    own_ctx = _ctx is None
    ctx = _LaunchConfigContext(source) if own_ctx else _ctx
    theirs = ctx.theirs
    user_config = None
    if theirs is not None:
        user_config, reason = ctx.load()
        if user_config is None:
            log(f'the config file {theirs} {reason}; leaving it untouched and starting without a pinned identity')
            return {'mode': mode, 'applied': False, 'reason': 'config'}
    else:
        user_config, _ = ctx.load()
    path = identity_path(profile_dir)
    build = source.get(BUILD_ENV)
    result = ensure_identity(path, host_os(), build, generate=generate, log=log)
    if result is None:
        return {'mode': mode, 'applied': False, 'reason': 'identity'}
    fingerprint, stored_os, _created = result
    _merge_identity_into_config(user_config, fingerprint, stored_os, theirs, log=log)
    target = ctx.mark_dirty(profile_dir)
    if own_ctx:
        flushed = ctx.flush(
            log=lambda msg: log(f'{msg}; this start keeps a random identity'),
        )
        if not flushed['written']:
            return {'mode': mode, 'applied': False, 'reason': 'config'}
    return {'mode': mode, 'applied': True, 'identityFile': path, 'configFile': target}


def password_manager_enabled(env=None) -> bool:
    """True when the launcher prepared saved logins for this start.

    `overlay` means the plugin-owned overlay build is in use; `prefs` means the
    build no longer locks the manager off and the stock build gets the prefs.
    Both merge the same saved-login and autofill prefs.
    """
    source = os.environ if env is None else env
    value = source.get(PASSWORD_MANAGER_STATE_ENV)
    return isinstance(value, str) and value.strip().lower() in PASSWORD_MANAGER_STATES


def overlay_applied(env=None) -> bool:
    """True when the launcher is running this session on the plugin overlay build."""
    source = os.environ if env is None else env
    value = source.get(OVERLAY_STATE_ENV)
    return isinstance(value, str) and value.strip().lower() == OVERLAY_STATE_APPLIED


def merge_password_prefs(config):
    """Merge the prefs this setting owns into a wrapper config document.

    The user's other keys and their other `firefox_user_prefs` are preserved; ours
    win in the plugin-data copy. Returns a list of pref names that the user's
    config already set to a different value (for one honest log line), or None
    when the document cannot hold prefs at all.
    """
    browser = config.get('browser')
    if not isinstance(browser, dict):
        browser = {}
        config['browser'] = browser
    options = browser.get('camoufoxOptions')
    if not isinstance(options, dict):
        options = {}
        browser['camoufoxOptions'] = options
    prefs = options.get('firefox_user_prefs')
    if prefs is None:
        prefs = {}
        options['firefox_user_prefs'] = prefs
    if not isinstance(prefs, dict):
        return None
    overridden = sorted(name for name, value in PASSWORD_PREFS.items() if name in prefs and prefs[name] != value)
    prefs.update(PASSWORD_PREFS)
    return overridden


def strip_bypass_executable(config, user_path, log=_password_log):
    """Remove a user `camoufoxOptions.executable_path` from this session's copy.

    Only the plugin-data copy is changed; the user's own file is never edited.
    Returns the removed value when the key was present.
    """
    browser = config.get('browser')
    options = browser.get('camoufoxOptions') if isinstance(browser, dict) else None
    if not isinstance(options, dict) or PASSWORD_EXECUTABLE_KEY not in options:
        return None
    removed = options.pop(PASSWORD_EXECUTABLE_KEY)
    where = user_path if user_path is not None else 'the session config'
    log(
        f'the config file {where} sets browser.camoufoxOptions.executable_path; this session uses the plugin '
        'overlay build instead (your file is unchanged)'
    )
    return removed


def apply_password_manager(env=None, log=_password_log, _ctx: _LaunchConfigContext | None = None):
    """Apply the launcher's overlay/prefs decision to this session's config copy.

    Two independent inputs: the overlay state (`applied` => strip a bypassing
    user `camoufoxOptions.executable_path` from the plugin-data copy) and the
    saved-login state (`overlay`/`prefs` => merge the saved-login and autofill prefs). The
    search transform needs no pref at all: it lives in the overlay's policy
    document. Never raises for a normal failure path and never starts a browser:
    the overlay and its verification belong to the launcher. Returns a small
    status dict.
    """
    source = os.environ if env is None else env
    overlay = overlay_applied(source)
    if not password_manager_enabled(source) and not overlay:
        return {'applied': False, 'reason': 'off'}
    state = source.get(PASSWORD_MANAGER_STATE_ENV)
    state_value = state.strip().lower() if isinstance(state, str) else ''
    merge_prefs = state_value in PASSWORD_MANAGER_STATES
    own_ctx = _ctx is None
    ctx = _LaunchConfigContext(source) if own_ctx else _ctx
    theirs = ctx.theirs
    config, reason = ctx.load()
    if config is None:
        if merge_prefs:
            log(
                f'the config file {theirs} {reason}; leaving it untouched and starting without the saved-login prefs'
            )
        else:
            log(
                f'the config file {theirs} {reason}; leaving it untouched, so a user executable_path cannot be '
                'removed from this session'
            )
        return {'applied': False, 'reason': 'config'}
    raw_profile = source.get(USER_DATA_ENV)
    profile_dir = raw_profile.strip() if isinstance(raw_profile, str) else ''
    # An isolated start has no profile to store logins in; the prefs still apply to
    # the browser it launches, and the config file is keyed on the working
    # directory so two isolated servers in one project share one document.
    scope = profile_dir if profile_dir != '' else os.getcwd()
    if merge_prefs:
        browser = config.get('browser')
        options = browser.get('camoufoxOptions') if isinstance(browser, dict) else None
        existing_prefs = options.get('firefox_user_prefs') if isinstance(options, dict) else None
        if existing_prefs is not None and not isinstance(existing_prefs, dict):
            log(
                f'the config file {theirs} has a "browser.camoufoxOptions.firefox_user_prefs" value that is not an '
                'object; leaving it untouched and starting without the saved-login prefs'
            )
            return {'applied': False, 'reason': 'config'}
    bypass = None
    if overlay:
        bypass = strip_bypass_executable(config, theirs, log)
    if not merge_prefs and bypass is None:
        # The overlay is in use and nothing about this session's config needs to
        # change: leave the environment exactly as it was.
        return {'applied': False, 'reason': 'overlay-clean'}
    overridden = []
    if merge_prefs:
        overridden = merge_password_prefs(config)
        if overridden is None:
            log(
                f'the config file {theirs} has a "browser.camoufoxOptions.firefox_user_prefs" value that is not an '
                'object; leaving it untouched and starting without the saved-login prefs'
            )
            return {'applied': False, 'reason': 'config'}
        if overridden:
            log(
                f'the config file {theirs} already sets {", ".join(overridden)}; this session uses the saved-login '
                'values instead (your file is unchanged)'
            )
    target = ctx.mark_dirty(scope)
    summary = (
        f'merged the saved-login prefs into {target}'
        if merge_prefs
        else f'wrote the session config {target} for the overlay build'
    )
    if own_ctx:
        flushed = ctx.flush(
            log=lambda msg: log(f'{msg}; starting without the session config'),
        )
        if not flushed['written']:
            return {'applied': False, 'reason': 'config'}
        log(summary)
    else:
        ctx.defer_log(log, summary)
    return {
        'applied': True,
        'configFile': target,
        'overridden': overridden,
        'state': state_value,
        'overlayState': 'applied' if overlay else 'stock',
        'executablePathRemoved': bypass is not None,
    }


def _apply_password_manager_safely() -> None:
    try:
        apply_password_manager(_ctx=_CURRENT_CONFIG_CTX)
    except Exception as exc:  # noqa: BLE001 - saved logins must never stop the server from starting
        _password_log(f'saved-login setup failed: {exc}; this start runs without the saved-login prefs')


def _apply_identity_safely() -> None:
    try:
        apply_identity(_ctx=_CURRENT_CONFIG_CTX)
    except Exception as exc:  # noqa: BLE001 - an identity must never stop the server from starting
        _log(f'identity setup failed: {exc}; this start keeps a random device identity')


def _install_windows_signal_receiver() -> None:
    import anyio

    class _NoSignals:
        """An async iterator that yields no signals."""

        def __aiter__(self):
            return self

        async def __anext__(self):
            raise StopAsyncIteration

    class _EmptyReceiver:
        """The sync context manager anyio.open_signal_receiver returns."""

        def __enter__(self):
            return _NoSignals()

        def __exit__(self, *_exc_info):
            return False

    anyio.open_signal_receiver = lambda *_args, **_kwargs: _EmptyReceiver()


# --- parent-death watchdog (L4, 2.29.0, #70) --------------------------------
# On Windows the worker's direct parent is the venv shim (Scripts\python.exe),
# which starts the real interpreter and waits on it; the shim's parent is the
# launcher (node). taskkill /F on the launcher without /T kills only the
# launcher, and a killed shim leaves the worker with no parent at all, so the
# watchdog watches both: a SYNCHRONIZE handle to the direct parent, and one to
# the launcher process id the launcher passes in STEALTH_LAUNCHER_PID. A handle
# opened while the process is alive stays bound to that process object, so a
# recycled pid can never look like a live parent. On the first dead watch the
# worker asks the wrapper to shut down through its own close_all path, waits a
# bounded grace, and then exits hard with os._exit(1): a wedged event loop or a
# hanging browser close cannot keep the worker alive. POSIX installs no
# watchdog (the launcher's signal forwarding and the broker own shutdown there).
LAUNCHER_PID_ENV = 'STEALTH_LAUNCHER_PID'
PARENT_WATCH_INTERVAL_S = 0.5
PARENT_WATCH_GRACE_S = 5.0
_WAIT_TIMEOUT = 0x00000102
_SYNCHRONIZE = 0x00100000
# The wrapper server object and its running event loop, captured best-effort by
# _hook_wrapper_server_state() so the watchdog can ask it to close its backends.
_WATCHDOG_SERVER = {'server': None, 'loop': None}


def _win_kernel32():
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)
    kernel32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    kernel32.OpenProcess.restype = wintypes.HANDLE
    kernel32.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel32.WaitForSingleObject.restype = wintypes.DWORD
    kernel32.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel32.CloseHandle.restype = wintypes.BOOL
    kernel32.GetCurrentProcess.argtypes = []
    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    return kernel32


def _win_ntdll():
    import ctypes
    from ctypes import wintypes

    ntdll = ctypes.WinDLL('ntdll')
    ntdll.NtQueryInformationProcess.argtypes = [
        wintypes.HANDLE,
        wintypes.ULONG,
        ctypes.c_void_p,
        wintypes.ULONG,
        ctypes.POINTER(wintypes.ULONG),
    ]
    ntdll.NtQueryInformationProcess.restype = ctypes.c_long
    return ntdll


class WindowsProcessWatch:
    """One watched process: a SYNCHRONIZE handle opened while it was alive."""

    def __init__(self, label, pid, handle):
        self.label = label
        self.pid = pid
        self._handle = handle

    def alive(self):
        if self._handle is None:
            return False
        try:
            result = _win_kernel32().WaitForSingleObject(self._handle, 0)
        except Exception:
            return True
        if result == _WAIT_TIMEOUT:
            return True
        # WAIT_OBJECT_0 (0) means the process exited; anything else (WAIT_FAILED)
        # is unknown, and unknown never kills a healthy worker.
        return result != 0


def windows_process_watch(label, pid):
    """Watch process ``pid`` on Windows; a handle of None reads as already gone."""
    if sys.platform != 'win32':
        return None
    if not isinstance(pid, int) or pid < 1:
        return None
    try:
        handle = _win_kernel32().OpenProcess(_SYNCHRONIZE, False, int(pid))
    except Exception:
        return WindowsProcessWatch(label, pid, None)
    return WindowsProcessWatch(label, pid, handle or None)


def windows_parent_process_id():
    """The pid that created this process (InheritedFromUniqueProcessId), or None."""
    if sys.platform != 'win32':
        return None
    import ctypes
    from ctypes import wintypes

    class _ProcessBasicInformation(ctypes.Structure):
        _fields_ = [
            ('ExitStatus', ctypes.c_long),
            ('PebBaseAddress', ctypes.c_void_p),
            ('AffinityMask', ctypes.c_size_t),
            ('BasePriority', ctypes.c_long),
            ('UniqueProcessId', ctypes.c_size_t),
            ('InheritedFromUniqueProcessId', ctypes.c_size_t),
        ]

    try:
        info = _ProcessBasicInformation()
        status = _win_ntdll().NtQueryInformationProcess(
            _win_kernel32().GetCurrentProcess(),
            0,
            ctypes.byref(info),
            ctypes.sizeof(info),
            None,
        )
    except Exception:
        return None
    if status != 0:
        return None
    pid = int(info.InheritedFromUniqueProcessId)
    return pid if pid > 0 else None


def launcher_pid(env=None):
    """The launcher pid the launcher passed in STEALTH_LAUNCHER_PID, or None."""
    source = os.environ if env is None else env
    raw = source.get(LAUNCHER_PID_ENV)
    text = raw.strip() if isinstance(raw, str) else ''
    if text.isdigit():
        pid = int(text)
        return pid if pid > 0 else None
    return None


def watchdog_watches(env=None):
    """The processes whose death must end this worker, as (label, pid) pairs.

    Windows only. The direct parent (the venv shim) always; the launcher as
    well when STEALTH_LAUNCHER_PID names it, because the shim outlives a killed
    launcher.
    """
    if sys.platform != 'win32':
        return []
    watches = []
    parent = windows_parent_process_id()
    if parent is not None:
        watches.append(('venv shim', parent))
    launcher = launcher_pid(env)
    if launcher is not None and launcher != parent:
        watches.append(('launcher', launcher))
    return watches


class ParentWatchdog:
    """Polls the watched processes; on the first dead one, closes and exits.

    ``watches`` is a list of (label, is_alive) pairs. The graceful step asks the
    wrapper server (``server_state``) to cancel its run scope from the loop
    thread, which runs the wrapper's own ``backend_pool.close_all()``; the wait
    is bounded by ``grace_s`` and the process then exits hard through
    ``exit_fn(1)``. Nothing here can block forever: every step is a fixed sleep.
    """

    def __init__(
        self,
        watches,
        *,
        interval_s=PARENT_WATCH_INTERVAL_S,
        grace_s=PARENT_WATCH_GRACE_S,
        server_state=None,
        log=_log,
        sleep=time.sleep,
        exit_fn=None,
        clock=time.monotonic,
    ):
        self.watches = list(watches)
        self.interval_s = interval_s
        self.grace_s = grace_s
        self.server_state = _WATCHDOG_SERVER if server_state is None else server_state
        self._log = log
        self._sleep = sleep
        self._exit_fn = os._exit if exit_fn is None else exit_fn
        self._clock = clock
        self._attempted = False
        self.thread = None

    def dead_labels(self):
        gone = []
        for label, is_alive in self.watches:
            try:
                alive = bool(is_alive())
            except Exception:
                alive = True
            if not alive:
                gone.append(label)
        return gone

    def poll_once(self):
        gone = self.dead_labels()
        if not gone:
            return False
        self._handle_death(gone)
        return True

    def run(self):
        while True:
            self._sleep(self.interval_s)
            if self.poll_once():
                return

    def _schedule_wrapper_shutdown(self):
        state = self.server_state or {}
        loop = state.get('loop')
        server = state.get('server')
        trigger = getattr(server, 'trigger_shutdown', None)
        if loop is None or trigger is None:
            return False
        if self._attempted:
            return False
        self._attempted = True
        try:
            loop.call_soon_threadsafe(trigger)
            return True
        except Exception as exc:  # noqa: BLE001 - a closed loop must not stop the watchdog
            self._log(f'camoufox reaper: cannot schedule the wrapper shutdown: {exc}')
            return False

    def _handle_death(self, labels):
        self._log(
            f'camoufox reaper: watched parent is gone ({", ".join(labels)}); closing the backend and exiting '
            f'(bounded {self.grace_s} s)'
        )
        self._schedule_wrapper_shutdown()
        deadline = self._clock() + max(0.0, self.grace_s)
        while self._clock() < deadline:
            self._sleep(0.05)
            self._schedule_wrapper_shutdown()
        self._log('camoufox reaper: the wrapper did not exit within the grace period; exiting the worker hard')
        self._exit_fn(1)


def _hook_wrapper_server_state():
    """Capture the wrapper's server object and running loop for the watchdog.

    Best effort: a wrapper without PlaywrightMCPServer.run_async leaves the
    state empty, and the watchdog then exits the worker hard after its grace.
    """
    try:
        import camoufox_playwright_mcp.mcp.server as server_module
    except Exception:  # noqa: BLE001 - the watchdog works without the capture
        return False
    server_cls = getattr(server_module, 'PlaywrightMCPServer', None)
    original = getattr(server_cls, 'run_async', None) if server_cls is not None else None
    if original is None:
        return False

    async def run_async_capturing(server_self, *args, **kwargs):
        _WATCHDOG_SERVER['server'] = server_self
        try:
            import asyncio

            _WATCHDOG_SERVER['loop'] = asyncio.get_running_loop()
        except Exception:  # noqa: BLE001 - the loop is only an optimisation
            _WATCHDOG_SERVER['loop'] = None
        return await original(server_self, *args, **kwargs)

    try:
        server_cls.run_async = run_async_capturing
    except Exception:  # noqa: BLE001 - never stop the server over a hook
        return False
    return True


def start_parent_watchdog(env=None, log=_log, server_state=None):
    """Arm the Windows parent-death watchdog thread; returns it, or None."""
    if sys.platform != 'win32':
        return None
    watches = []
    described = []
    for label, pid in watchdog_watches(env):
        watch = windows_process_watch(label, pid)
        if watch is None:
            continue
        watches.append((label, watch.alive))
        described.append(f'{label} pid={pid}')
    if not watches:
        return None
    log(f'camoufox reaper: watching {", ".join(described)} every {PARENT_WATCH_INTERVAL_S} s')
    watchdog = ParentWatchdog(watches, server_state=server_state, log=log)
    thread = threading.Thread(target=watchdog.run, name='camoufox-parent-watchdog', daemon=True)
    watchdog.thread = thread
    thread.start()
    return watchdog


def _start_parent_watchdog_safely() -> None:
    try:
        start_parent_watchdog()
    except Exception as exc:  # noqa: BLE001 - the watchdog must never stop the server from starting
        _log(f'parent watchdog setup failed: {exc}; the worker runs without it')


def apply_windows_no_launcher(env=None, log=_log, _ctx: _LaunchConfigContext | None = None):
    """Ensure ``-no-launcher`` is passed to Camoufox on Windows.

    Firefox's Windows Launcher Process is tracked per executable path in the
    registry. When active for a build or overlay path it intercepts the launch
    and can cause Playwright's Juggler ``SimpleChannel.js`` to load twice on
    headed starts with session restore (``browser.startup.page = 3``) or home
    page (``= 1``), hanging ``launch_persistent_context`` indefinitely. Passing
    ``-no-launcher`` bypasses the Launcher Process without touching the
    registry or any user profile preference.
    """
    if sys.platform != 'win32':
        return {'applied': False, 'reason': 'non-windows'}
    source = os.environ if env is None else env
    own_ctx = _ctx is None
    ctx = _LaunchConfigContext(source) if own_ctx else _ctx
    theirs = ctx.theirs
    config, reason = ctx.load()
    if config is None:
        log(f'the config file {theirs} {reason}; cannot inject {WINDOWS_NO_LAUNCHER_ARG}')
        return {'applied': False, 'reason': 'config'}
    browser = config.get('browser')
    if not isinstance(browser, dict):
        browser = {}
        config['browser'] = browser
    launch_options = browser.get('launchOptions')
    if not isinstance(launch_options, dict):
        launch_options = {}
        browser['launchOptions'] = launch_options
    args = launch_options.get('args')
    if args is None:
        args = []
        launch_options['args'] = args
    if not isinstance(args, list):
        log(f'browser.launchOptions.args is not a list; cannot inject {WINDOWS_NO_LAUNCHER_ARG}')
        return {'applied': False, 'reason': 'config'}
    if WINDOWS_NO_LAUNCHER_ARG in args:
        return {'applied': False, 'reason': 'already-present'}
    args.append(WINDOWS_NO_LAUNCHER_ARG)
    raw_profile = source.get(USER_DATA_ENV)
    profile_dir = raw_profile.strip() if isinstance(raw_profile, str) else ''
    scope = profile_dir if profile_dir != '' else os.getcwd()
    target = ctx.mark_dirty(scope)
    if own_ctx:
        flushed = ctx.flush(
            log=lambda msg: log(f'{msg}; starting without {WINDOWS_NO_LAUNCHER_ARG}'),
        )
        if not flushed['written']:
            return {'applied': False, 'reason': 'config'}
    return {'applied': True, 'configFile': target, 'arg': WINDOWS_NO_LAUNCHER_ARG}


def _apply_windows_no_launcher_safely() -> None:
    try:
        apply_windows_no_launcher(_ctx=_CURRENT_CONFIG_CTX)
    except Exception as exc:  # noqa: BLE001 - never stop the server over this guard
        _log(f'cannot apply {WINDOWS_NO_LAUNCHER_ARG}: {exc}')


# Defaults applied ONLY when the user enabled session restore (browser.startup.page == 3)
# in their profile prefs.js/user.js AND did not explicitly set the individual pref.
# Overrides camoufox.cfg's eager-restore defaults while keeping every restored tab intact.
SESSION_RESTORE_DEFAULT_PREFS = {
    'browser.sessionstore.restore_on_demand': True,
    'browser.sessionstore.restore_tabs_lazily': True,
    'browser.sessionstore.restore_pinned_tabs_on_demand': True,
    'browser.sessionstore.resume_from_crash': True,
    'privacy.clearOnShutdown_v2.openWindows': False,
}


def _read_profile_pref_subset(
    profile_dir: str,
    keys: set[str],
    filenames: tuple[str, ...] = ('prefs.js', 'user.js'),
    match_any_value: bool = False,
) -> dict:
    """Read only the specified Firefox prefs from profile JS files (never URLs/secrets).

    When ``match_any_value`` is True, records only key presence (``True``)
    without capturing or returning the pref value.
    """
    import re

    found: dict = {}
    if not profile_dir or not os.path.isdir(profile_dir):
        return found
    if match_any_value:
        pattern = re.compile(r'^\s*user_pref\(\s*"([^"]+)"\s*,', re.MULTILINE)
    else:
        pattern = re.compile(r'^\s*user_pref\(\s*"([^"]+)"\s*,\s*(true|false|-?\d+)\s*\)\s*;', re.MULTILINE)
    for filename in filenames:
        path = os.path.join(profile_dir, filename)
        if not os.path.isfile(path):
            continue
        try:
            with open(path, 'r', encoding='utf-8', errors='replace') as handle:
                text = handle.read()
        except OSError:
            continue
        for match in pattern.finditer(text):
            name = match.group(1)
            if name not in keys:
                continue
            if match_any_value:
                found[name] = True
                continue
            raw = match.group(2)
            if raw == 'true':
                found[name] = True
            elif raw == 'false':
                found[name] = False
            else:
                try:
                    found[name] = int(raw)
                except ValueError:
                    continue
    return found


def apply_session_restore_defaults(env=None, log=_log, _ctx: _LaunchConfigContext | None = None):
    """Apply lazy session-restore defaults when the profile has browser.startup.page == 3."""
    source = os.environ if env is None else env
    if is_isolated(source):
        return {'applied': False, 'reason': 'isolated'}
    raw_profile = source.get(USER_DATA_ENV)
    profile_dir = raw_profile.strip() if isinstance(raw_profile, str) else ''
    if profile_dir == '':
        return {'applied': False, 'reason': 'no-profile'}
    keys = {'browser.startup.page', *SESSION_RESTORE_DEFAULT_PREFS.keys()}
    profile_prefs = _read_profile_pref_subset(profile_dir, keys)
    own_ctx = _ctx is None
    ctx = _LaunchConfigContext(source) if own_ctx else _ctx
    theirs = ctx.theirs
    config, reason = ctx.load()
    if config is None:
        log(f'the config file {theirs} {reason}; skipping session-restore defaults')
        return {'applied': False, 'reason': 'config'}
    browser = config.get('browser')
    if not isinstance(browser, dict):
        browser = {}
        config['browser'] = browser
    camoufox_opts = browser.get('camoufoxOptions')
    if not isinstance(camoufox_opts, dict):
        camoufox_opts = {}
        browser['camoufoxOptions'] = camoufox_opts
    user_prefs = camoufox_opts.get('firefox_user_prefs')
    if user_prefs is None:
        user_prefs = {}
        camoufox_opts['firefox_user_prefs'] = user_prefs
    if not isinstance(user_prefs, dict):
        return {'applied': False, 'reason': 'config'}
    startup_page = user_prefs.get('browser.startup.page', profile_prefs.get('browser.startup.page'))
    if startup_page != 3:
        return {'applied': False, 'reason': 'not-session-restore'}
    added = []
    for pref_name, default_value in SESSION_RESTORE_DEFAULT_PREFS.items():
        if pref_name in profile_prefs or pref_name in user_prefs:
            continue
        user_prefs[pref_name] = default_value
        added.append(pref_name)
    if not added:
        return {'applied': False, 'reason': 'already-set'}
    target = ctx.mark_dirty(profile_dir)
    summary = f'applied session-restore defaults ({", ".join(added)}) for browser.startup.page=3'
    if own_ctx:
        flushed = ctx.flush(
            log=lambda msg: log(f'{msg}; skipping session-restore defaults'),
        )
        if not flushed['written']:
            return {'applied': False, 'reason': 'config'}
        log(summary)
    else:
        ctx.defer_log(log, summary)
    return {'applied': True, 'configFile': target, 'added': added}


def _humanize_log(message: str) -> None:
    print(f'{HUMANIZE_LOG_PREFIX} {message}', file=sys.stderr, flush=True)


def _stealth_log(message: str) -> None:
    print(f'{STEALTH_HAZARDS_LOG_PREFIX} {message}', file=sys.stderr, flush=True)


def _read_addon_manifest(addon_path: str):
    """Read manifest.json from an XPI zip or addon directory (read-only). Never raises."""
    import zipfile

    if not isinstance(addon_path, str) or addon_path == '':
        return None
    try:
        if os.path.isdir(addon_path):
            manifest_path = os.path.join(addon_path, 'manifest.json')
            if not os.path.isfile(manifest_path):
                return None
            if os.path.getsize(manifest_path) > _MAX_MANIFEST_BYTES:
                return None
            with open(manifest_path, 'r', encoding='utf-8', errors='replace') as handle:
                data = json.load(handle)
            return data if isinstance(data, dict) else None
        if os.path.isfile(addon_path):
            with zipfile.ZipFile(addon_path, 'r') as archive:
                info = archive.getinfo('manifest.json')
                if info.file_size > _MAX_MANIFEST_BYTES:
                    return None
                raw = archive.read(info)
            data = json.loads(raw.decode('utf-8', errors='replace'))
            return data if isinstance(data, dict) else None
    except (OSError, KeyError, ValueError, zipfile.BadZipFile, zipfile.LargeZipFile):
        return None
    return None


def _running_firefox_major(executable_path: str | None) -> int | None:
    """Resolve the running browser Firefox major version from application.ini or dir name."""
    import re

    if not isinstance(executable_path, str) or executable_path.strip() == '':
        return None
    exe_dir = os.path.dirname(os.path.abspath(executable_path.strip()))
    app_ini = os.path.join(exe_dir, 'application.ini')
    if os.path.isfile(app_ini):
        try:
            with open(app_ini, 'r', encoding='utf-8', errors='replace') as handle:
                for line in handle:
                    match = re.match(r'^Version=(\d+)\.', line.strip())
                    if match:
                        return int(match.group(1))
        except (OSError, ValueError):
            pass
    dir_match = re.search(r'(?:^|[^0-9])(\d{2,3})\.\d+(?:\.\d+)?', os.path.basename(exe_dir))
    if dir_match:
        try:
            return int(dir_match.group(1))
        except ValueError:
            return None
    return None


def inspect_profile_stealth_hazards(
    profile_dir: str,
    executable_path: str | None = None,
    env=None,
) -> dict:
    """Inspect a Firefox profile strictly read-only for known stealth hazards.

    Reads metadata only (extensions.json, addon manifest.json, allowlisted
    user.js/prefs.js key names, non-secret identity UA/DNT fields). Never reads
    cookies, tokens, logins, passwords, or URLs, and never raises.
    """
    import re

    result: dict = {
        'version': STEALTH_HAZARDS_VERSION,
        'extensions': [],
        'userJsPrefs': [],
        'camoucatPrefs': [],
        'identityNotes': [],
    }
    if env is not None and is_isolated(env):
        return result
    if not isinstance(profile_dir, str) or profile_dir.strip() == '' or not os.path.isdir(profile_dir):
        return result

    # (a) Active non-builtin extensions with MAIN-world scripts, scripting, or webRequestBlocking.
    extensions_file = os.path.join(profile_dir, 'extensions.json')
    if os.path.isfile(extensions_file):
        try:
            with open(extensions_file, 'r', encoding='utf-8', errors='replace') as handle:
                ext_data = json.load(handle)
        except (OSError, ValueError):
            ext_data = None
        addons = ext_data.get('addons') if isinstance(ext_data, dict) else None
        if isinstance(addons, list):
            for addon in addons:
                if not isinstance(addon, dict) or addon.get('active') is not True:
                    continue
                location = addon.get('location')
                if isinstance(location, str) and (
                    location.startswith('app-builtin')
                    or location.startswith('app-system')
                    or location in ('app-global', 'app-profile-builtin')
                ):
                    continue
                addon_type = addon.get('type')
                if addon_type in ('theme', 'locale', 'dictionary'):
                    continue
                addon_id = addon.get('id')
                if not isinstance(addon_id, str) or addon_id.strip() == '':
                    continue
                candidate_paths = []
                raw_path = addon.get('path')
                if isinstance(raw_path, str) and raw_path.strip() != '':
                    candidate_paths.append(raw_path.strip())
                candidate_paths.append(os.path.join(profile_dir, 'extensions', f'{addon_id}.xpi'))
                candidate_paths.append(os.path.join(profile_dir, 'extensions', addon_id))
                manifest = None
                for candidate in candidate_paths:
                    manifest = _read_addon_manifest(candidate)
                    if manifest is not None:
                        break
                if manifest is None:
                    continue
                reasons: set[str] = set()
                content_scripts = manifest.get('content_scripts')
                if isinstance(content_scripts, list):
                    for script in content_scripts:
                        if isinstance(script, dict) and script.get('world') == 'MAIN':
                            reasons.add('content_script_main_world')
                            break
                permissions = manifest.get('permissions')
                if isinstance(permissions, list):
                    if 'scripting' in permissions:
                        reasons.add('permission_scripting')
                    if 'webRequestBlocking' in permissions:
                        reasons.add('permission_webRequestBlocking')
                if not reasons:
                    continue
                default_locale = addon.get('defaultLocale')
                name = default_locale.get('name') if isinstance(default_locale, dict) else None
                if not isinstance(name, str) or name.strip() == '':
                    manifest_name = manifest.get('name')
                    if isinstance(manifest_name, str) and manifest_name.strip() != '' and not manifest_name.startswith('__MSG_'):
                        name = manifest_name.strip()
                    else:
                        name = addon_id
                version = addon.get('version')
                if not isinstance(version, str) or version.strip() == '':
                    manifest_ver = manifest.get('version')
                    version = manifest_ver.strip() if isinstance(manifest_ver, str) and manifest_ver.strip() != '' else None
                result['extensions'].append({
                    'id': addon_id,
                    'name': name.strip(),
                    'version': version,
                    'reasons': sorted(reasons),
                })

    # (b) Legacy/non-stock user.js prefs (key names only, never values).
    user_js_found = _read_profile_pref_subset(
        profile_dir,
        set(LEGACY_USER_JS_KEYS),
        filenames=('user.js',),
        match_any_value=True,
    )
    result['userJsPrefs'] = sorted(user_js_found.keys())

    # (c) Stale camoucat prefs.js residue (allowlist key names only).
    camoucat_found = _read_profile_pref_subset(
        profile_dir,
        set(CAMOUCAT_PREFS_KEYS),
        filenames=('prefs.js',),
        match_any_value=True,
    )
    result['camoucatPrefs'] = sorted(camoucat_found.keys())

    # (d) Stored-vs-effective .camoufox-identity.json drift notes.
    try:
        id_state, id_data = read_identity(identity_path(profile_dir))
    except Exception:  # noqa: BLE001 - diagnostics must never raise
        id_state, id_data = 'missing', None
    if id_state == 'present' and isinstance(id_data, dict):
        fingerprint = id_data.get('fingerprint')
        navigator = fingerprint.get('navigator') if isinstance(fingerprint, dict) else None
        if isinstance(navigator, dict):
            if navigator.get('doNotTrack') == '1':
                result['identityNotes'].append(
                    "Stored .camoufox-identity.json has navigator.doNotTrack='1' "
                    '(Camoufox 0.5.8 strips generated DNT/GPC and keeps both off).'
                )
            user_agent = navigator.get('userAgent')
            if isinstance(user_agent, str):
                ua_match = re.search(r'Firefox/(\d+)', user_agent)
                exe = executable_path if executable_path is not None else os.environ.get('CAMOUFOX_EXECUTABLE_PATH')
                running_major = _running_firefox_major(exe)
                if ua_match and running_major is not None:
                    stored_major = int(ua_match.group(1))
                    if stored_major != running_major:
                        result['identityNotes'].append(
                            f'Stored .camoufox-identity.json userAgent is Firefox/{stored_major} '
                            f'while running build is Firefox/{running_major} '
                            '(Camoufox rewrites UA version at launch).'
                        )
    return result


def _emit_stealth_hazards_safely(env=None, log=_stealth_log) -> None:
    try:
        source = os.environ if env is None else env
        profile_dir = _active_profile_dir(source)
        if profile_dir is None:
            return
        hazards = inspect_profile_stealth_hazards(profile_dir, source.get('CAMOUFOX_EXECUTABLE_PATH'), env=source)
        for ext in hazards['extensions']:
            ver = f" v{ext['version']}" if ext.get('version') else ''
            log(f"active extension {ext['name']}{ver} ({ext['id']}) declares {', '.join(ext['reasons'])}")
        if hazards['userJsPrefs']:
            log(f"legacy user.js overrides present: {', '.join(hazards['userJsPrefs'])}")
        if hazards['camoucatPrefs']:
            log(f"stale camoucat prefs.js residue present: {', '.join(hazards['camoucatPrefs'])}")
        for note in hazards['identityNotes']:
            log(note)
        print(
            f"{STEALTH_HAZARDS_PREFIX}{json.dumps(hazards, separators=(',', ':'), ensure_ascii=False)}",
            file=sys.stderr,
            flush=True,
        )
    except Exception:  # noqa: BLE001 - diagnostics must never stop startup
        pass


def apply_humanize(env=None, log=_humanize_log, _ctx: _LaunchConfigContext | None = None) -> dict:
    """Merge ``browser.camoufoxOptions.humanize`` (default ``True``) into the launch config copy.

    Never overrides an explicit ``browser.camoufoxOptions.humanize`` already
    present in the user's JSON config (boolean or float maxTime).
    """
    source = os.environ if env is None else env
    raw = source.get(HUMANIZE_ENV)
    trimmed = raw.strip() if isinstance(raw, str) else ''
    if trimmed == '' or '${' in trimmed:
        effective = True
    else:
        folded = trimmed.lower()
        if folded in _TRUE_VALUES:
            effective = True
        elif folded in _FALSE_VALUES:
            effective = False
        else:
            log(f'ignoring invalid {HUMANIZE_ENV} value "{trimmed}"; defaulting to true')
            effective = True

    own_ctx = _ctx is None
    ctx = _LaunchConfigContext(source) if own_ctx else _ctx
    theirs = ctx.theirs
    config, reason = ctx.load()
    if config is None:
        log(f'the config file {theirs} {reason}; skipping humanize default')
        return {'applied': False, 'reason': 'config'}
    browser = config.get('browser')
    if not isinstance(browser, dict):
        browser = {}
        config['browser'] = browser
    camoufox_opts = browser.get('camoufoxOptions')
    if not isinstance(camoufox_opts, dict):
        camoufox_opts = {}
        browser['camoufoxOptions'] = camoufox_opts
    if 'humanize' in camoufox_opts:
        return {'applied': False, 'reason': 'already-set', 'value': camoufox_opts['humanize']}
    camoufox_opts['humanize'] = effective
    raw_profile = source.get(USER_DATA_ENV)
    profile_dir = raw_profile.strip() if isinstance(raw_profile, str) else ''
    scope = profile_dir if profile_dir != '' else os.getcwd()
    target = ctx.mark_dirty(scope)
    if own_ctx:
        flushed = ctx.flush(
            log=lambda msg: log(f'{msg}; skipping humanize default'),
        )
        if not flushed['written']:
            return {'applied': False, 'reason': 'config'}
    return {'applied': True, 'configFile': target, 'value': effective}


def _apply_humanize_safely() -> None:
    try:
        apply_humanize(_ctx=_CURRENT_CONFIG_CTX)
    except Exception as exc:  # noqa: BLE001 - never stop the server over humanize default
        _humanize_log(f'cannot apply humanize default: {exc}')


def _apply_session_restore_defaults_safely() -> None:
    try:
        apply_session_restore_defaults(_ctx=_CURRENT_CONFIG_CTX)
    except Exception as exc:  # noqa: BLE001 - never stop the server over this default helper
        _log(f'cannot apply session-restore defaults: {exc}')


def _active_profile_dir(env=None) -> str | None:
    """Return the active existing profile dir, or None when isolated/unset."""
    source = os.environ if env is None else env
    raw_isolated = source.get(ISOLATED_ENV)
    if isinstance(raw_isolated, str) and raw_isolated.strip().lower() in ('1', 'true', 'yes'):
        return None
    raw_profile = source.get(USER_DATA_ENV)
    profile_dir = raw_profile.strip() if isinstance(raw_profile, str) else ''
    if profile_dir != '' and os.path.isdir(profile_dir):
        return profile_dir
    return None


def _create_new_window_sentinel(sentinel_path: str) -> None:
    tmp_path = f'{sentinel_path}.tmp-{os.getpid()}-{time.monotonic_ns()}'
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    replaced = False
    try:
        try:
            os.write(fd, b'1\n')
        finally:
            os.close(fd)
        os.replace(tmp_path, sentinel_path)
        replaced = True
    finally:
        if not replaced:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def _remove_file_if_exists(path: str) -> None:
    try:
        os.unlink(path)
    except OSError:
        pass


def _get_new_page_lock():
    import asyncio

    loop = asyncio.get_running_loop()
    lock = _NEW_PAGE_LOCKS.get(loop)
    if lock is None:
        lock = asyncio.Lock()
        _NEW_PAGE_LOCKS[loop] = lock
    return lock


def cleanup_stale_new_window_sentinel(env=None, log=_log) -> bool:
    """Remove any leftover .juggler-open-new-window sentinel on startup."""
    profile_dir = _active_profile_dir(env)
    if profile_dir is None:
        return False
    sentinel = os.path.join(profile_dir, NEW_WINDOW_SENTINEL_NAME)
    if not os.path.exists(sentinel):
        return False
    try:
        os.unlink(sentinel)
        log(f'removed stale {NEW_WINDOW_SENTINEL_NAME} from {profile_dir}')
        return True
    except OSError as exc:
        log(f'cannot remove stale {NEW_WINDOW_SENTINEL_NAME}: {exc}')
        return False


def _cleanup_stale_new_window_sentinel_safely() -> None:
    try:
        cleanup_stale_new_window_sentinel()
    except Exception as exc:  # noqa: BLE001 - never stop the server over sentinel cleanup
        _log(f'cannot clean up stale {NEW_WINDOW_SENTINEL_NAME}: {exc}')


def _profile_parent_lock_held(profile_dir: str) -> bool:
    """Best-effort check whether Firefox holds ``parent.lock`` exclusively (read-only).

    Never creates, modifies, or removes ``parent.lock``. On Windows, Firefox keeps
    ``parent.lock`` open without read sharing while running; opening it fails with
    ``EACCES``/``EPERM`` or ``ERROR_SHARING_VIOLATION`` (32) / ``ERROR_LOCK_VIOLATION`` (33).
    """
    if sys.platform != 'win32':
        return False
    lock_path = os.path.join(profile_dir, 'parent.lock')
    if not os.path.isfile(lock_path):
        return False
    try:
        with open(lock_path, 'rb') as handle:
            handle.read(1)
    except FileNotFoundError:
        return False
    except OSError as exc:
        if (
            isinstance(exc, PermissionError)
            or exc.errno in (errno.EACCES, errno.EPERM)
            or getattr(exc, 'winerror', None) in (32, 33)
        ):
            return True
        return False
    return False


def _write_omni_cache_stamp(stamp_path: str, stamp: str) -> None:
    tmp_path = f'{stamp_path}.tmp-{os.getpid()}-{time.monotonic_ns()}'
    try:
        with open(tmp_path, 'w', encoding='utf-8', newline='\n') as handle:
            handle.write(f'{stamp}\n')
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_path, stamp_path)
    finally:
        try:
            os.remove(tmp_path)
        except OSError:
            pass


def invalidate_stale_startup_cache(env=None, log=_log) -> dict:
    """Purge ``<profile>/startupCache`` when the overlay ``omni.ja`` stamp changed.

    Firefox keys ``startupCache/`` on ``compatibility.ini`` (version + platform dir)
    and zip entry mtimes. Our overlay keeps the same version/platform dir across
    ``OVERLAY_FORMAT`` bumps and ``omni.ja`` preserves ``2010-01-01`` zip timestamps,
    so Firefox otherwise keeps serving stale unpatched bytecode after an overlay
    ``omni.ja`` update. Stock builds (no ``overlay.json``) are never touched.
    """
    source = os.environ if env is None else env
    profile_dir = _active_profile_dir(source)
    if profile_dir is None:
        return {'purged': False, 'reason': 'no-profile'}
    raw_exe = source.get('CAMOUFOX_EXECUTABLE_PATH')
    exe = raw_exe.strip() if isinstance(raw_exe, str) else ''
    if exe == '':
        return {'purged': False, 'reason': 'no-executable'}
    marker_path = os.path.join(os.path.dirname(exe), 'overlay.json')
    try:
        with open(marker_path, 'r', encoding='utf-8') as handle:
            marker = json.loads(handle.read().lstrip('\ufeff'))
    except (OSError, ValueError, UnicodeError):
        return {'purged': False, 'reason': 'no-overlay'}
    if not isinstance(marker, dict):
        return {'purged': False, 'reason': 'no-overlay'}
    files = marker.get('files')
    omni = None
    if isinstance(files, list):
        for entry in files:
            if isinstance(entry, dict) and entry.get('name') == 'omni.ja':
                omni = entry
                break
    if omni is None:
        return {'purged': False, 'reason': 'no-omni'}
    stamp = (
        f"{marker.get('pluginOverlayFormat')}:{omni.get('size')}:"
        f"{omni.get('mtimeMs')}:{bool(omni.get('patched'))}"
    )
    stamp_path = os.path.join(profile_dir, OMNI_CACHE_STAMP_NAME)
    existing = None
    try:
        with open(stamp_path, 'r', encoding='utf-8') as handle:
            existing = handle.read().strip()
    except (OSError, UnicodeError):
        existing = None
    if existing == stamp:
        return {'purged': False, 'reason': 'current', 'stamp': stamp}
    startup_cache = os.path.join(profile_dir, 'startupCache')
    if os.path.exists(startup_cache):
        if _profile_parent_lock_held(profile_dir):
            return {'purged': False, 'reason': 'profile-locked'}
        try:
            shutil.rmtree(startup_cache, ignore_errors=False)
        except OSError as exc:
            log(f'camoufox overlay: cannot purge stale startupCache ({exc}); will retry next launch')
            return {'purged': False, 'reason': 'error', 'error': str(exc)}
        try:
            _write_omni_cache_stamp(stamp_path, stamp)
        except OSError as exc:
            log(f'camoufox overlay: purged startupCache but cannot write {OMNI_CACHE_STAMP_NAME}: {exc}')
        log(f'camoufox overlay: purged stale startupCache after omni.ja update ({stamp})')
        return {'purged': True, 'reason': 'purged', 'stamp': stamp}
    try:
        _write_omni_cache_stamp(stamp_path, stamp)
    except OSError as exc:
        log(f'camoufox overlay: cannot write {OMNI_CACHE_STAMP_NAME}: {exc}')
    return {'purged': False, 'reason': 'no-cache', 'stamp': stamp}


def _invalidate_stale_startup_cache_safely() -> None:
    try:
        invalidate_stale_startup_cache()
    except Exception as exc:  # noqa: BLE001 - never stop the server over startupCache invalidation
        _log(f'cannot invalidate stale startupCache: {exc}')


def _patch_tabs_tool() -> None:
    """Add ``target: Literal["tab", "window"] = "tab"`` to ``browser_tabs``."""
    from dataclasses import replace
    from typing import Literal

    import camoufox_playwright_mcp.backend.tools as tools_mod
    import camoufox_playwright_mcp.backend.tools.tabs as tabs_mod
    from camoufox_playwright_mcp.backend.tool import param

    orig_handle_tabs = getattr(tabs_mod, '_handle_tabs', None)
    if not callable(orig_handle_tabs):
        return
    if getattr(orig_handle_tabs, '_sabm_guarded', False):
        guarded_handle_tabs = orig_handle_tabs
    else:
        async def guarded_handle_tabs(context, params, response):
            action = params.get('action')
            if action == 'list':
                tabs_attr = getattr(context, 'tabs', None)
                if tabs_attr is None:
                    tabs_attr = getattr(context, '_tabs', None)
                if callable(tabs_attr):
                    try:
                        current_tabs = tabs_attr()
                    except Exception:  # noqa: BLE001 - fall back to locked call safely
                        current_tabs = None
                else:
                    current_tabs = tabs_attr
                if current_tabs is None or (
                    isinstance(current_tabs, (list, tuple, set)) and len(current_tabs) == 0
                ):
                    lock = _get_new_page_lock()
                    async with lock:
                        return await orig_handle_tabs(context, params, response)
                return await orig_handle_tabs(context, params, response)
            if action != 'new':
                return await orig_handle_tabs(context, params, response)
            target = params.get('target', 'tab')
            lock = _get_new_page_lock()
            async with lock:
                if target == 'window':
                    profile_dir = _active_profile_dir()
                    if profile_dir is None:
                        await orig_handle_tabs(context, params, response)
                        response.add_text_result(
                            'Note: target="window" requires a profile directory '
                            '(PLAYWRIGHT_MCP_USER_DATA_DIR); fell back to default new-page behavior.'
                        )
                        return
                    sentinel = os.path.join(profile_dir, NEW_WINDOW_SENTINEL_NAME)
                    _create_new_window_sentinel(sentinel)
                    try:
                        return await orig_handle_tabs(context, params, response)
                    finally:
                        _remove_file_if_exists(sentinel)
                return await orig_handle_tabs(context, params, response)

        guarded_handle_tabs._sabm_guarded = True
        tabs_mod._handle_tabs = guarded_handle_tabs

    def _upgrade_tabs_tool(tool):
        if getattr(tool, 'name', None) != 'browser_tabs':
            return tool
        existing_params = tuple(getattr(tool, 'parameters', ()))
        if any(getattr(p, 'name', None) == 'target' for p in existing_params):
            new_params = existing_params
        else:
            new_params = (
                *existing_params,
                param(
                    'target',
                    Literal['tab', 'window'],
                    'tab',
                    description=BROWSER_TABS_TARGET_DESCRIPTION,
                ),
            )
        return replace(
            tool,
            parameters=new_params,
            title=tool.title or 'Manage tabs',
            description=BROWSER_TABS_DESCRIPTION,
            handler=guarded_handle_tabs,
        )

    tabs_tools = getattr(tabs_mod, 'tabs_tools', None)
    if isinstance(tabs_tools, list):
        tabs_tools[:] = [_upgrade_tabs_tool(t) for t in tabs_tools]
    implemented = getattr(tools_mod, 'IMPLEMENTED_TOOLS', None)
    if isinstance(implemented, list):
        implemented[:] = [_upgrade_tabs_tool(t) for t in implemented]


def _file_uri_to_windows_path(uri: str) -> str:
    """Convert a ``file://`` URI to a Windows path, preserving drive letters and UNC netloc."""
    import nturl2path
    from urllib.parse import urlparse

    parsed = urlparse(uri)
    netloc = parsed.netloc
    if netloc and netloc.lower() != 'localhost':
        return nturl2path.url2pathname(f'//{netloc}{parsed.path}')
    return nturl2path.url2pathname(parsed.path)


def _patch_wrapper_guards() -> None:
    """Apply minimal, targeted guards for known bugs in camoufox-playwright-mcp 0.1.5/0.1.6."""
    try:
        import camoufox_playwright_mcp.backend.browser_backend as bb_mod
        import camoufox_playwright_mcp.backend.tab as tab_mod
    except Exception:  # noqa: BLE001 - optional wrapper guard
        return

    # 1. Prevent bare "### Error\n" when TimeoutError() / empty-message exception occurs.
    orig_format = getattr(bb_mod, '_format_exception', None)
    if callable(orig_format) and not getattr(orig_format, '_sabm_guarded', False):
        def _guarded_format_exception(exc):
            rendered = orig_format(exc)
            if isinstance(rendered, str) and rendered.strip() != '':
                return rendered
            return f'{type(exc).__name__} (no detail)'
        _guarded_format_exception._sabm_guarded = True
        bb_mod._format_exception = _guarded_format_exception

    # 2. Treat about:blank self-interruption on restored sessions as aborted (tab.py checks same URL).
    orig_aborted = getattr(tab_mod, '_is_aborted_navigation_error', None)
    if callable(orig_aborted) and not getattr(orig_aborted, '_sabm_guarded', False):
        def _guarded_aborted(error):
            if orig_aborted(error):
                return True
            return 'interrupted by another navigation to "about:blank"' in str(error)
        _guarded_aborted._sabm_guarded = True
        tab_mod._is_aborted_navigation_error = _guarded_aborted

    # 3. Tab._title_or_empty() uses asyncio.timeout(5) but only catches Playwright Error.
    tab_cls = getattr(tab_mod, 'Tab', None)
    orig_title = getattr(tab_cls, '_title_or_empty', None) if tab_cls is not None else None
    if callable(orig_title) and not getattr(orig_title, '_sabm_guarded', False):
        async def _guarded_title_or_empty(self):
            try:
                return await orig_title(self)
            except TimeoutError:
                return ''
        _guarded_title_or_empty._sabm_guarded = True
        tab_cls._title_or_empty = _guarded_title_or_empty

    # 4. Extend browser_tabs with target="tab" (default) | "window" and serialize sentinel writes.
    try:
        _patch_tabs_tool()
    except Exception as exc:  # noqa: BLE001 - never stop the server over optional tabs patch
        _log(f'cannot patch browser_tabs target parameter: {exc}')

    # 5. Prevent ValueError on cross-drive paths (e.g. C: vs D:) in log_file._relative_path.
    try:
        import camoufox_playwright_mcp.backend.log_file as log_file_mod
    except Exception:  # noqa: BLE001 - optional wrapper guard
        log_file_mod = None
    orig_relative_path = getattr(log_file_mod, '_relative_path', None) if log_file_mod is not None else None
    if callable(orig_relative_path) and not getattr(orig_relative_path, '_sabm_guarded', False):
        def _guarded_relative_path(path, start):
            try:
                return orig_relative_path(path, start)
            except ValueError:
                from pathlib import Path

                return Path(path).resolve().as_posix()
        _guarded_relative_path._sabm_guarded = True
        log_file_mod._relative_path = _guarded_relative_path

    # 6. Prevent ValueError on cross-drive paths (e.g. C: vs D:) in Response._compute_relative_to.
    try:
        import camoufox_playwright_mcp.backend.response as response_mod
    except Exception:  # noqa: BLE001 - optional wrapper guard
        response_mod = None
    response_cls = getattr(response_mod, 'Response', None) if response_mod is not None else None
    orig_compute_rel = getattr(response_cls, '_compute_relative_to', None) if response_cls is not None else None
    if callable(orig_compute_rel) and not getattr(orig_compute_rel, '_sabm_guarded', False):
        def _guarded_compute_relative_to(self, file_name):
            try:
                return orig_compute_rel(self, file_name)
            except ValueError:
                from pathlib import Path

                return Path(file_name).resolve().as_posix()
        _guarded_compute_relative_to._sabm_guarded = True
        response_cls._compute_relative_to = _guarded_compute_relative_to

    # 7. Fix Windows file:// root URI parsing (avoid /D:/... -> D:\D:\... and preserve UNC netloc).
    try:
        import camoufox_playwright_mcp.mcp.server as server_mod
    except Exception:  # noqa: BLE001 - optional wrapper guard
        server_mod = None
    orig_list_roots = getattr(server_mod, '_list_roots', None) if server_mod is not None else None
    if callable(orig_list_roots) and not getattr(orig_list_roots, '_sabm_guarded', False):
        async def _guarded_list_roots(ctx):
            if sys.platform != 'win32':
                return await orig_list_roots(ctx)
            if ctx is None:
                return None
            try:
                roots = await ctx.list_roots()
            except Exception:
                return None
            result = []
            for root in roots:
                uri = str(root.uri)
                if uri.startswith('file://'):
                    result.append(_file_uri_to_windows_path(uri))
            return result
        _guarded_list_roots._sabm_guarded = True
        server_mod._list_roots = _guarded_list_roots


def main() -> None:
    if sys.platform == 'win32':
        _install_windows_signal_receiver()
        # The wrapper imports camoufox.async_api lazily inside its first browser
        # tool handler. On Windows that extension load (numpy, orjson) blocks
        # while the MCP stdio reader has a readline() outstanding, freezing the
        # event loop until the client sends another line. Warm it here, before
        # stdio starts reading, so the first browser tool call stays responsive.
        try:
            import camoufox.async_api  # noqa: F401 - imported for its side effects
        except Exception as exc:  # noqa: BLE001 - a warm-up must never stop the server from starting
            print(f'camoufox warm-up import failed: {exc}', file=sys.stderr, flush=True)
        # L4 (2.29.0, #70): record the wrapper server object and its loop so the
        # parent-death watchdog can ask it to close its backends, then start the
        # watchdog. The hook is best effort and never raises.
        _hook_wrapper_server_state()
        _start_parent_watchdog_safely()
    _begin_launch_config(os.environ)
    _apply_identity_safely()
    _apply_password_manager_safely()
    _apply_session_restore_defaults_safely()
    _apply_windows_no_launcher_safely()
    _apply_humanize_safely()
    _flush_launch_config(log=_log)
    _emit_stealth_hazards_safely()
    _cleanup_stale_new_window_sentinel_safely()
    _invalidate_stale_startup_cache_safely()
    _patch_wrapper_guards()
    from camoufox_playwright_mcp.cli import main as wrapper_main

    wrapper_main()


if __name__ == '__main__':
    main()
