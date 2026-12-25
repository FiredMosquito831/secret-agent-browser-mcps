"""Ensure and locate the pinned Camoufox browser build.

Run by ``launch-camoufox.mjs`` with the vendored venv interpreter:

    <venv>/.../python -I camoufox_bootstrap.py ensure-build v156.0.1-beta.39
    <venv>/.../python -I camoufox_bootstrap.py binary-path v156.0.1-beta.39
    <venv>/.../python -I camoufox_bootstrap.py overlay-probe <executable>
    <venv>/.../python -I camoufox_bootstrap.py password-path
    <venv>/.../python -I camoufox_bootstrap.py password-probe <executable>

``ensure-build`` installs the exact build when it is absent, using Camoufox's own
version index and fetcher; it never installs a different build and never installs
Python. ``binary-path`` prints the launch executable for that build on stdout and
nothing else; every log line goes to stderr so the MCP stdout stays pure JSON-RPC.

``overlay-probe`` starts one short headless Camoufox from the given executable
(the plugin-owned overlay build) and asks a loopback page for the geolocation
permission state. The caller writes a temporary ``Permissions: Location:
BlockNewRequests`` policy document into the overlay's own
``distribution/policies.json``, so ``denied`` proves that Firefox read the
overlay's install policy; anything else means it did not. No
``toolkit.policies.perUserDir`` is set: with that pref and no readable per-user
file Firefox would apply no policies at all. It prints one JSON line and never
writes a credential or reads a profile.

``password-path`` and ``password-probe`` are the retained 2.15.0 per-user route
(``SHGetKnownFolderPath`` plus a probe that sets ``toolkit.policies.perUserDir``).
No shipped platform reaches them in 2.17.0; they stay so a future build or
platform with a readable per-user directory can use them unchanged.

The helper deliberately does not activate a build. Camoufox's installer activates
the build it installs, but the launched build is pinned by the caller through
``CAMOUFOX_EXECUTABLE_PATH`` regardless of which build is active. Camoufox reads
the spoofed version from the ``version.json`` beside the executable, not from the
active build.
"""

from __future__ import annotations

import json
import sys

USAGE_EXIT_STATUS = 2
LOG_PREFIX = '[camoufox-bootstrap]'


def log(message: str) -> None:
    print(f'{LOG_PREFIX} {message}', file=sys.stderr)


def normalize_version(raw: str) -> str:
    """Strip a leading ``v`` from a release tag (v156.0.1-beta.39 -> 156.0.1-beta.39)."""
    text = raw.strip()
    if text[:1] in ('v', 'V'):
        text = text[1:]
    if text == '':
        raise ValueError('the build version is empty')
    return text


def installed_build(version: str):
    """The installed build for ``version``, or ``None``. Reads the cache only."""
    from camoufox.multiversion import list_installed

    for installed in list_installed():
        if installed.version.full_string == version:
            return installed
    return None


def ensure_build(version: str) -> int:
    """Install exactly ``version`` when absent, through Camoufox's own fetcher."""
    if installed_build(version) is not None:
        log(f'build {version} is already installed')
        return 0

    from camoufox.pkgman import CamoufoxFetcher, list_available_versions

    for candidate in list_available_versions(include_prerelease=True):
        if candidate.version.full_string == version:
            log(f'installing build {version} from the Camoufox release index')
            CamoufoxFetcher(selected_version=candidate).install()
            return 0

    raise LookupError(
        f'Camoufox build {version} is not offered for this platform by the installed '
        'Camoufox release index. Check the network connection, or update the pinned '
        'build in the plugin configuration.'
    )


def binary_path(version: str) -> str:
    """The launch executable for an installed ``version``."""
    installed = installed_build(version)
    if installed is None:
        raise LookupError(f'Camoufox build {version} is not installed.')

    from camoufox.pkgman import launch_path

    return launch_path(browser_path=installed.path)


def local_app_data() -> str:
    """The Windows KnownFolder LocalAppData, independent of %LOCALAPPDATA%.

    ``SHGetKnownFolderPath(FOLDERID_LocalAppData)`` is what Windows itself uses;
    the 2026-10-26 investigation confirmed that setting ``$env:LOCALAPPDATA`` does
    not change the answer. Non-Windows platforms return nothing: the per-user
    Firefox policy path was only ever verified on Windows. Retained for the
    2.15.0 per-user route, which no shipped platform reaches in 2.17.0.
    """
    if sys.platform != 'win32':
        raise LookupError('the per-user Firefox policy path is resolved on Windows only')

    import ctypes
    from ctypes import wintypes

    class GUID(ctypes.Structure):
        _fields_ = [
            ('Data1', wintypes.DWORD),
            ('Data2', wintypes.WORD),
            ('Data3', wintypes.WORD),
            ('Data4', ctypes.c_ubyte * 8),
        ]

    # {F1B32785-6FBA-4FCF-9D55-7B8E7F157091}
    folder_id = GUID(
        0xF1B32785,
        0x6FBA,
        0x4FCF,
        (ctypes.c_ubyte * 8)(0x9D, 0x55, 0x7B, 0x8E, 0x7F, 0x15, 0x70, 0x91),
    )
    shell32 = ctypes.windll.shell32
    ole32 = ctypes.windll.ole32
    shell32.SHGetKnownFolderPath.argtypes = [
        ctypes.POINTER(GUID),
        wintypes.DWORD,
        wintypes.HANDLE,
        ctypes.POINTER(ctypes.c_wchar_p),
    ]
    shell32.SHGetKnownFolderPath.restype = ctypes.c_long
    ole32.CoTaskMemFree.argtypes = [ctypes.c_void_p]
    ole32.CoTaskMemFree.restype = None
    path_pointer = ctypes.c_wchar_p()
    result = shell32.SHGetKnownFolderPath(ctypes.byref(folder_id), 0, None, ctypes.byref(path_pointer))
    try:
        if result != 0:
            raise OSError(result, 'SHGetKnownFolderPath failed')
        value = path_pointer.value
        if not isinstance(value, str) or value.strip() == '':
            raise OSError('SHGetKnownFolderPath returned an empty path')
        return value
    finally:
        if path_pointer:
            ole32.CoTaskMemFree(path_pointer)


def password_path() -> dict:
    """The KnownFolder value and the per-user policy directory Firefox reads."""
    local = local_app_data()
    import os

    return {
        'platform': sys.platform,
        'knownFolder': 'LocalAppData',
        'localAppData': local,
        'perUserDir': os.path.join(local, 'Camoufox', 'Camoufox'),
    }


def _permission_state(binary: str, firefox_user_prefs=None) -> dict:
    """One short headless start; return the loopback page's geolocation state.

    The caller writes a temporary policy document that adds
    ``Permissions: {Location: {BlockNewRequests: true}}`` to the document under
    test. Firefox maps it to ``permissions.default.geo=2``, so a loopback page's
    ``navigator.permissions.query({name: 'geolocation'})`` reports ``denied`` only
    when that document was read. ``prompt`` (or anything else) means it was not.
    """
    import os
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    if not isinstance(binary, str) or binary.strip() == '' or not os.path.exists(binary):
        return {'state': 'error', 'detail': f'the Camoufox executable {binary!r} does not exist'}

    from camoufox.addons import DefaultAddons
    from camoufox.sync_api import Camoufox

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):  # noqa: N802 - the http.server API
            body = b'<!doctype html><meta charset="utf-8"><title>probe</title><p>probe</p>'
            self.send_response(200)
            self.send_header('Content-Type', 'text/html; charset=utf-8')
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args):
            pass

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        port = server.server_address[1]
        launch_kwargs = {
            'headless': True,
            'executable_path': binary,
            'geoip': False,
            'humanize': False,
            'exclude_addons': list(DefaultAddons),
        }
        if isinstance(firefox_user_prefs, dict) and firefox_user_prefs:
            launch_kwargs['firefox_user_prefs'] = firefox_user_prefs
        with Camoufox(**launch_kwargs) as browser:
            page = browser.new_page()
            page.goto(f'http://127.0.0.1:{port}/', wait_until='domcontentloaded', timeout=20000)
            state = page.evaluate(
                "() => navigator.permissions.query({name: 'geolocation'}).then((result) => result.state)"
            )
    finally:
        server.shutdown()
        server.server_close()

    if state in ('denied', 'prompt', 'granted'):
        return {'state': state}
    return {'state': 'error', 'detail': f'unexpected permission state {state!r}'}


def overlay_probe(binary: str) -> dict:
    """Is the overlay's own install policy read? (no per-user flag is set)

    With ``toolkit.policies.perUserDir`` and no readable per-user file Firefox
    would apply no policies at all, so the overlay probe must not set it: the
    overlay's ``distribution/policies.json`` is the only policy document in play.
    """
    return _permission_state(binary)


def password_probe(binary: str) -> dict:
    """Is the retained 2.15.0 per-user policy file read? (per-user flag set)

    Kept for the retained per-user route, which no shipped platform reaches in
    2.17.0. The caller writes the temporary geolocation document into the
    per-user file this probe makes Firefox read.
    """
    return _permission_state(binary, firefox_user_prefs={'toolkit.policies.perUserDir': True})


def patch_omni_juggler(src: str, dst: str) -> dict:
    """Guard Juggler's ``loadSubScript`` calls and enable same-window tabs in ``omni.ja``.

    Camoufox 156 ships ``modules/juggler/content/main.js`` and
    ``modules/juggler/components/Juggler.js`` calling ``loadSubScript`` on
    ``SimpleChannel.js`` (and ``Runtime.js``) unconditionally. When headed
    startup initializes more than one frame/tab in the same process global
    (e.g. ``browser.startup.page = 3`` restoring tabs), Firefox throws
    ``SyntaxError: redeclaration of let SimpleChannel`` and breaks the Juggler
    channel. Guarding those calls with ``typeof ... === 'undefined'`` fixes the
    race inside the plugin-owned overlay without modifying the stock build or
    any profile preference.

    In addition, ``modules/juggler/TargetRegistry.js`` unconditionally calls
    ``Services.ww.openWindow(...)`` inside ``_newPageInternal``. Patching it
    checks a one-shot ``ProfD/.juggler-open-new-window`` sentinel first; when
    absent it reuses the most recent non-closed, non-popup ``navigator:browser``
    window matching ``browserContext.userContextId`` via ``gBrowser.addTab(...)``
    and falls back to the original ``Services.ww.openWindow(...)`` path when
    forced, when no reusable window exists, or when ``addTab`` throws.
    """
    import os
    import zipfile

    target_registry_old = (
        '    const browserContext = this.browserContextForId(browserContextId);\n'
        '    const features = "chrome,dialog=no,all";'
    )
    target_registry_new = (
        '    const browserContext = this.browserContextForId(browserContextId);\n'
        '    let forceNewWindow = false;\n'
        '    try {\n'
        "      const sentinel = Services.dirsvc.get('ProfD', Ci.nsIFile);\n"
        "      sentinel.append('.juggler-open-new-window');\n"
        '      if (sentinel.exists()) {\n'
        '        sentinel.remove(false);\n'
        '        forceNewWindow = true;\n'
        '      }\n'
        '    } catch (e) {}\n'
        '    if (!forceNewWindow) {\n'
        '      const desiredUserContextId = browserContext.userContextId || 0;\n'
        '      const collectWindows = () => {\n'
        '        const list = [];\n'
        '        try {\n'
        "          const zEnum = Services.wm.getZOrderDOMWindowEnumerator('navigator:browser', true);\n"
        '          while (zEnum.hasMoreElements())\n'
        '            list.push(zEnum.getNext());\n'
        '        } catch (e) {}\n'
        '        if (!list.length) {\n'
        "          const fallbackEnum = Services.wm.getEnumerator('navigator:browser');\n"
        '          while (fallbackEnum.hasMoreElements())\n'
        '            list.push(fallbackEnum.getNext());\n'
        '        }\n'
        '        return list;\n'
        '      };\n'
        '      let selectedMatch = null;\n'
        '      let anyMatch = null;\n'
        '      for (const win of collectWindows()) {\n'
        '        if (!win || win.closed || !win.gBrowser)\n'
        '          continue;\n'
        '        if (\n'
        '          win.browsingContext?.usePrivateBrowsing ||\n'
        '          win.gBrowser?.selectedBrowser?.browsingContext?.usePrivateBrowsing ||\n'
        '          win.PrivateBrowsingUtils?.isWindowPrivate?.(win)\n'
        '        )\n'
        '          continue;\n'
        '        if (win.toolbar && win.toolbar.visible === false)\n'
        '          continue;\n'
        "        const chromeHidden = win.document?.documentElement?.getAttribute('chromehidden') || '';\n"
        "        if (chromeHidden.includes('toolbar'))\n"
        '          continue;\n'
        '        const tabs = win.gBrowser.tabs || [];\n'
        '        if (!tabs.some(t => this._browserToTarget.has(t.linkedBrowser)))\n'
        '          continue;\n'
        '        const selectedTab = win.gBrowser.selectedTab;\n'
        '        if (selectedTab && (selectedTab.userContextId || 0) === desiredUserContextId) {\n'
        '          selectedMatch = win;\n'
        '          break;\n'
        '        }\n'
        '        if (!anyMatch && tabs.some(t => (t.userContextId || 0) === desiredUserContextId))\n'
        '          anyMatch = win;\n'
        '      }\n'
        '      const existingWindow = selectedMatch || anyMatch;\n'
        '      if (existingWindow) {\n'
        '        let tab = null;\n'
        '        try {\n'
        "          tab = existingWindow.gBrowser.addTab('about:blank', {\n"
        '            userContextId: browserContext.userContextId,\n'
        '            triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(),\n'
        '            skipAnimation: true,\n'
        '          });\n'
        '        } catch (e) {\n'
        '          tab = null;\n'
        '        }\n'
        '        if (tab && tab.linkedBrowser) {\n'
        '          existingWindow.gBrowser.selectedTab = tab;\n'
        '          const browser = tab.linkedBrowser;\n'
        '          let target = this._browserToTarget.get(browser);\n'
        '          while (!target) {\n'
        '            if (existingWindow.closed || tab.closing || !tab.linkedBrowser)\n'
        '              break;\n'
        '            let onTabClose = null;\n'
        '            let onWinUnload = null;\n'
        '            let onTargetCreated = null;\n'
        '            let detachTargetCreated = null;\n'
        '            let timerId = null;\n'
        '            let aborted = false;\n'
        '            try {\n'
        '              aborted = await new Promise((resolve) => {\n'
        '                let done = false;\n'
        '                const finish = (value) => {\n'
        '                  if (done) return;\n'
        '                  done = true;\n'
        '                  resolve(value);\n'
        '                };\n'
        '                onTargetCreated = () => finish(false);\n'
        '                onTabClose = () => finish(true);\n'
        '                onWinUnload = () => finish(true);\n'
        "                if (typeof this.addEventListener === 'function' && typeof this.removeEventListener === 'function') {\n"
        '                  this.addEventListener(TargetRegistry.Events.TargetCreated, onTargetCreated);\n'
        '                  detachTargetCreated = () => this.removeEventListener(TargetRegistry.Events.TargetCreated, onTargetCreated);\n'
        "                } else if (typeof this.on === 'function' && typeof this.off === 'function') {\n"
        '                  this.on(TargetRegistry.Events.TargetCreated, onTargetCreated);\n'
        '                  detachTargetCreated = () => this.off(TargetRegistry.Events.TargetCreated, onTargetCreated);\n'
        "                } else if (typeof helper.addEventListener === 'function' && typeof helper.removeListeners === 'function') {\n"
        '                  const listener = helper.addEventListener(this, TargetRegistry.Events.TargetCreated, onTargetCreated);\n'
        '                  detachTargetCreated = () => helper.removeListeners([listener]);\n'
        '                } else {\n'
        '                  finish(true);\n'
        '                  return;\n'
        '                }\n'
        "                tab.addEventListener?.('TabClose', onTabClose, { once: true });\n"
        "                existingWindow.addEventListener?.('unload', onWinUnload, { once: true });\n"
        '                timerId = setTimeout(() => finish(true), 10000);\n'
        '              });\n'
        '            } finally {\n'
        '              if (timerId !== null) clearTimeout(timerId);\n'
        '              if (detachTargetCreated) {\n'
        '                try { detachTargetCreated(); } catch (e) {}\n'
        '              }\n'
        "              if (onTabClose) tab.removeEventListener?.('TabClose', onTabClose);\n"
        "              if (onWinUnload) existingWindow.removeEventListener?.('unload', onWinUnload);\n"
        '            }\n'
        '            target = this._browserToTarget.get(browser);\n'
        '            if (aborted)\n'
        '              break;\n'
        '          }\n'
        '          if (target) {\n'
        '            browser.focus();\n'
        '            if (browserContext.crossProcessCookie.settings.timezoneId) {\n'
        '              if (await target.hasFailedToOverrideTimezone())\n'
        "                throw new Error('Failed to override timezone');\n"
        '            }\n'
        '            return target.id();\n'
        '          }\n'
        '          if (!existingWindow.closed && !tab.closing) {\n'
        '            try {\n'
        '              existingWindow.gBrowser.removeTab(tab);\n'
        '            } catch (e) {}\n'
        '          }\n'
        '        } else if (tab && !existingWindow.closed && !tab.closing) {\n'
        '          try {\n'
        '            existingWindow.gBrowser.removeTab(tab);\n'
        '          } catch (e) {}\n'
        '        }\n'
        '      }\n'
        '    }\n'
        '    const features = "chrome,dialog=no,all";'
    )

    replacements = {
        'modules/juggler/content/main.js': [
            (
                "Services.scriptloader.loadSubScript('resource://gre/modules/juggler/SimpleChannel.js');",
                "if (typeof SimpleChannel === 'undefined') Services.scriptloader.loadSubScript('resource://gre/modules/juggler/SimpleChannel.js');",
            ),
            (
                "Services.scriptloader.loadSubScript('resource://gre/modules/juggler/content/Runtime.js');",
                "if (typeof Runtime === 'undefined') Services.scriptloader.loadSubScript('resource://gre/modules/juggler/content/Runtime.js');",
            ),
        ],
        'modules/juggler/components/Juggler.js': [
            (
                "Services.scriptloader.loadSubScript('resource://gre/modules/juggler/SimpleChannel.js');",
                "if (typeof SimpleChannel === 'undefined') Services.scriptloader.loadSubScript('resource://gre/modules/juggler/SimpleChannel.js');",
            ),
        ],
        'modules/juggler/TargetRegistry.js': [
            (target_registry_old, target_registry_new),
        ],
    }
    changed = 0
    with zipfile.ZipFile(src, 'r') as zin:
        for member, pairs in replacements.items():
            try:
                text = zin.read(member).decode('utf-8')
            except KeyError:
                continue
            for old, new in pairs:
                if old in text and new not in text:
                    changed += 1
        if changed == 0:
            return {'patched': False, 'changed': 0}
        tmp = f'{dst}.tmp-{os.getpid()}'
        try:
            import struct
            import zlib

            entries = []
            with open(src, 'rb') as fsrc, open(tmp, 'wb') as fdst:
                for info in zin.infolist():
                    if info.filename in replacements:
                        data = zin.read(info.filename)
                        text = data.decode('utf-8')
                        for old, new in replacements[info.filename]:
                            if old in text and new not in text:
                                text = text.replace(old, new)
                        new_data = text.encode('utf-8')
                        new_crc = zlib.crc32(new_data) & 0xFFFFFFFF
                        if info.compress_type == zipfile.ZIP_DEFLATED:
                            comp = zlib.compressobj(zlib.Z_DEFAULT_COMPRESSION, zlib.DEFLATED, -zlib.MAX_WBITS)
                            payload = comp.compress(new_data) + comp.flush()
                        elif info.compress_type == zipfile.ZIP_STORED:
                            payload = new_data
                        else:
                            raise ValueError(f'unsupported compression type {info.compress_type} for {info.filename}')
                        name_bytes = info.filename.encode('utf-8') if (info.flag_bits & 0x800) else info.filename.encode('cp437')
                        fsrc.seek(info.header_offset)
                        lh = fsrc.read(30)
                        if len(lh) != 30 or lh[:4] != b'PK\x03\x04':
                            raise ValueError(f'invalid local file header for {info.filename}')
                        lh_name_len, lh_extra_len = struct.unpack('<HH', lh[26:30])
                        lh_extra = fsrc.read(lh_name_len + lh_extra_len)[lh_name_len:]
                        # Clear data-descriptor bit (bit 3) since exact sizes/CRC are in the header
                        flag_bits = info.flag_bits & ~0x8
                        dos_time = (info.date_time[3] << 11) | (info.date_time[4] << 5) | (info.date_time[5] // 2)
                        dos_date = ((info.date_time[0] - 1980) << 9) | (info.date_time[1] << 5) | info.date_time[2]
                        new_offset = fdst.tell()
                        fdst.write(
                            struct.pack(
                                '<4sHHHHHIIIHH',
                                b'PK\x03\x04',
                                info.extract_version,
                                flag_bits,
                                info.compress_type,
                                dos_time,
                                dos_date,
                                new_crc,
                                len(payload),
                                len(new_data),
                                len(name_bytes),
                                len(lh_extra),
                            )
                            + name_bytes
                            + lh_extra
                            + payload
                        )
                        entries.append((info, new_offset, flag_bits, new_crc, len(payload), len(new_data), name_bytes))
                    else:
                        # Copy local header + extra + exact raw compressed stream verbatim
                        # (zero recompression, zero create_system/flag_bits/metadata stripping).
                        fsrc.seek(info.header_offset)
                        lh = fsrc.read(30)
                        if len(lh) != 30 or lh[:4] != b'PK\x03\x04':
                            raise ValueError(f'invalid local file header for {info.filename}')
                        lh_name_len, lh_extra_len = struct.unpack('<HH', lh[26:30])
                        raw_name_extra = fsrc.read(lh_name_len + lh_extra_len)
                        raw_payload = fsrc.read(info.compress_size)
                        flag_bits = info.flag_bits & ~0x8
                        dos_time = (info.date_time[3] << 11) | (info.date_time[4] << 5) | (info.date_time[5] // 2)
                        dos_date = ((info.date_time[0] - 1980) << 9) | (info.date_time[1] << 5) | info.date_time[2]
                        new_offset = fdst.tell()
                        fdst.write(
                            struct.pack(
                                '<4sHHHHHIIIHH',
                                b'PK\x03\x04',
                                info.extract_version,
                                flag_bits,
                                info.compress_type,
                                dos_time,
                                dos_date,
                                info.CRC,
                                info.compress_size,
                                info.file_size,
                                lh_name_len,
                                lh_extra_len,
                            )
                            + raw_name_extra
                            + raw_payload
                        )
                        name_bytes = raw_name_extra[:lh_name_len]
                        entries.append((info, new_offset, flag_bits, info.CRC, info.compress_size, info.file_size, name_bytes))
                cd_offset = fdst.tell()
                for info, new_offset, flag_bits, crc, csize, fsize, name_bytes in entries:
                    dos_time = (info.date_time[3] << 11) | (info.date_time[4] << 5) | (info.date_time[5] // 2)
                    dos_date = ((info.date_time[0] - 1980) << 9) | (info.date_time[1] << 5) | info.date_time[2]
                    create_ver = (info.create_system << 8) | info.create_version
                    extra = info.extra or b''
                    comment = info.comment or b''
                    fdst.write(
                        struct.pack(
                            '<4sHHHHHHIIIHHHHHII',
                            b'PK\x01\x02',
                            create_ver,
                            info.extract_version,
                            flag_bits,
                            info.compress_type,
                            dos_time,
                            dos_date,
                            crc,
                            csize,
                            fsize,
                            len(name_bytes),
                            len(extra),
                            len(comment),
                            info.volume,
                            info.internal_attr,
                            info.external_attr,
                            new_offset,
                        )
                        + name_bytes
                        + extra
                        + comment
                    )
                cd_size = fdst.tell() - cd_offset
                fdst.write(
                    struct.pack(
                        '<4sHHHHIIH',
                        b'PK\x05\x06',
                        0,
                        0,
                        len(entries),
                        len(entries),
                        cd_size,
                        cd_offset,
                        len(zin.comment or b''),
                    )
                    + (zin.comment or b'')
                )
            os.replace(tmp, dst)
        except Exception:
            try:
                if os.path.exists(tmp):
                    os.unlink(tmp)
            except OSError:
                pass
            raise
    return {'patched': True, 'changed': changed}


def ensure_and_path(version: str) -> str:
    """Ensure ``version`` is installed and return its launch executable in one process."""
    installed = installed_build(version)
    if installed is not None:
        log(f'build {version} is already installed')
        from camoufox.pkgman import launch_path

        return launch_path(browser_path=installed.path)
    ensure_build(version)
    return binary_path(version)


def main(argv: list[str]) -> int:
    # Camoufox prints download progress to stdout. Keep fd 1 for the path only by
    # pointing Python's stdout at stderr before anything imports camoufox.
    protocol_stdout = sys.stdout
    sys.stdout = sys.stderr
    try:
        if len(argv) == 3 and argv[1] in ('ensure-build', 'binary-path', 'ensure-and-path'):
            version = normalize_version(argv[2])
            if argv[1] == 'ensure-build':
                return ensure_build(version)
            path = ensure_and_path(version) if argv[1] == 'ensure-and-path' else binary_path(version)
            protocol_stdout.write(f'{path}\n')
            protocol_stdout.flush()
            return 0
        if len(argv) == 2 and argv[1] == 'password-path':
            protocol_stdout.write(f'{json.dumps(password_path())}\n')
            protocol_stdout.flush()
            return 0
        if len(argv) == 3 and argv[1] in ('overlay-probe', 'password-probe'):
            function = overlay_probe if argv[1] == 'overlay-probe' else password_probe
            protocol_stdout.write(f'{json.dumps(function(argv[2]))}\n')
            protocol_stdout.flush()
            return 0
        if len(argv) == 4 and argv[1] == 'patch-omni':
            protocol_stdout.write(f'{json.dumps(patch_omni_juggler(argv[2], argv[3]))}\n')
            protocol_stdout.flush()
            return 0
        print(
            'usage: camoufox_bootstrap.py ensure-build <version> | binary-path <version> | '
            'ensure-and-path <version> | password-path | overlay-probe <executable> | '
            'password-probe <executable> | patch-omni <src_omni_ja> <dst_omni_ja>',
            file=sys.stderr,
        )
        return USAGE_EXIT_STATUS
    except Exception as exc:  # noqa: BLE001 - one actionable line, never a traceback
        detail = f'{type(exc).__name__}: {exc}'
        if any(name in argv for name in ('overlay-probe', 'password-probe', 'password-path', 'patch-omni')):
            protocol_stdout.write(f'{json.dumps({"state": "error", "detail": detail})}\n')
            protocol_stdout.flush()
        print(detail, file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main(sys.argv))
