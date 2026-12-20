import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import {
  ACTIONS,
  ENTER_SCREEN,
  LEAVE_SCREEN,
  createDriver,
  decodeKey,
  initialState,
  manifestEntriesFrom,
  reduce,
  renderLines,
  runTui,
  SETTING_LEVELS,
} from '../src/tui.mjs';
import { readFile } from 'node:fs/promises';
import { envForHome, invoke, makeTree } from './helpers.mjs';

// A minimal fake terminal buffer: interprets the ANSI subset the TUI emits
// (clear screen + home, reverse video on/off, CR/LF, backspace) so tests can
// read the painted screen and which rows are highlighted.
function createTerminal(rows, cols) {
  const cells = Array.from({ length: rows }, () =>
    Array.from({ length: cols }, () => ({ ch: ' ', rev: false })),
  );
  let row = 0;
  let col = 0;
  let reverse = false;
  function put(ch) {
    if (row >= 0 && row < rows && col >= 0 && col < cols) cells[row][col] = { ch, rev: reverse };
    col += 1;
  }
  function write(text) {
    const input = String(text);
    for (let index = 0; index < input.length; index += 1) {
      const ch = input[index];
      if (ch === '\x1b') {
        const rest = input.slice(index);
        if (rest.startsWith('\x1b[2J')) {
          for (const line of cells) for (const cell of line) Object.assign(cell, { ch: ' ', rev: false });
          index += 3;
        } else if (rest.startsWith('\x1b[H')) {
          row = 0;
          col = 0;
          index += 2;
        } else if (rest.startsWith('\x1b[7m')) {
          reverse = true;
          index += 3;
        } else if (rest.startsWith('\x1b[0m')) {
          reverse = false;
          index += 3;
        } else if (
          rest.startsWith('\x1b[?1049h') ||
          rest.startsWith('\x1b[?1049l') ||
          rest.startsWith('\x1b[?25l') ||
          rest.startsWith('\x1b[?25h')
        ) {
          index +=
            rest.indexOf('h') !== -1 && rest.indexOf('h') < rest.indexOf('l')
              ? rest.indexOf('h')
              : rest.indexOf('l');
        } else {
          index += 1;
        }
        continue;
      }
      if (ch === '\r') {
        col = 0;
        continue;
      }
      if (ch === '\n') {
        row += 1;
        continue;
      }
      put(ch);
    }
    return true;
  }
  return {
    write,
    lines: () =>
      cells.map((line) =>
        line
          .map((cell) => cell.ch)
          .join('')
          .trimEnd(),
      ),
    highlighted: () =>
      cells.map((line, index) => (line.some((cell) => cell.rev) ? index : -1)).filter((index) => index >= 0),
    rowText: (index) =>
      cells[index]
        .map((cell) => cell.ch)
        .join('')
        .trimEnd(),
  };
}

const key = (name, ch) => ({ type: 'key', name, ch });
const enter = key('enter');
const down = key('down');
const up = key('up');
const escape = key('escape');

// Moves the actions cursor to one action row, in whichever direction is shorter.
async function goToAction(driver, id) {
  const target = ACTIONS.findIndex((action) => action.id === id);
  for (let guard = 0; guard < ACTIONS.length * 2; guard += 1) {
    const index = driver.getState().actionsIndex;
    if (index === target) return;
    await driver.dispatch(index < target ? down : up);
  }
  throw new Error(`could not reach action ${id}`);
}

function baseState(manifestEntries = []) {
  return initialState({ manifestEntries });
}

test('reducer: harness -> entry -> actions navigation, engine picker and back-out', () => {
  let state = baseState();
  assert.equal(state.screen, 'harness');
  assert.equal(state.harnessIndex, 0);
  state = reduce(state, down);
  state = reduce(state, down);
  assert.equal(state.harnessIndex, 2);
  state = reduce(state, up);
  assert.equal(state.harnessIndex, 1);
  state = reduce(state, down);
  state = reduce(state, down);
  state = reduce(state, down);
  state = reduce(state, down);
  state = reduce(state, down);
  assert.equal(state.harnessIndex, state.harnesses.length - 1, 'clamped at the last harness');
  for (let i = 0; i < 10; i += 1) state = reduce(state, up);
  assert.equal(state.harnessIndex, 0, 'clamped at the first harness');

  // Enter on codex (index 1): no manifest entries yet, so two "new" rows plus custom rows.
  state = reduce(state, down);
  state = reduce(state, enter);
  assert.equal(state.screen, 'entry');
  assert.equal(state.harness, 'codex');
  assert.deepEqual(
    state.entries.map((entry) => `${entry.scope}:${entry.name}:${entry.custom ? 'custom' : 'plain'}`),
    ['user:cloakbrowser:plain', 'project:cloakbrowser:plain', 'user:null:custom', 'project:null:custom'],
  );
  state = reduce(state, enter);
  assert.equal(state.screen, 'actions');
  assert.equal(state.scope, 'user');
  assert.equal(state.name, 'cloakbrowser');

  // Engine picker: move to the Change engine row, pick playwright.
  for (let i = 0; i < ACTIONS.findIndex((action) => action.id === 'engine'); i += 1) {
    state = reduce(state, down);
  }
  assert.equal(ACTIONS[state.actionsIndex].id, 'engine');
  state = reduce(state, enter);
  assert.equal(state.screen, 'engine');
  state = reduce(state, down); // cloak -> playwright
  state = reduce(state, enter);
  assert.equal(state.screen, 'actions');
  assert.equal(state.engine, 'playwright');

  // Esc walks back actions -> entry -> harness; q on the harness quits.
  state = reduce(state, escape);
  assert.equal(state.screen, 'entry');
  state = reduce(state, escape);
  assert.equal(state.screen, 'harness');
  state = reduce(state, key('char', 'q'));
  assert.equal(state.effect?.type, 'quit');
  assert.equal(reduce(baseState(), key('quit')).effect?.type, 'quit');
});

test('reducer: manifest entries come first in the entry picker and are selectable', () => {
  const entries = manifestEntriesFrom({
    entries: ['antigravity:user:camoufox', 'codex:user:cloakbrowser', 'antigravity:user:a:b'],
  });
  assert.deepEqual(entries, [
    { harness: 'antigravity', scope: 'user', name: 'camoufox' },
    { harness: 'codex', scope: 'user', name: 'cloakbrowser' },
    { harness: 'antigravity', scope: 'user', name: 'a:b' },
  ]);
  let state = baseState(entries);
  state = reduce(state, down); // codex
  state = reduce(state, down); // antigravity
  state = reduce(state, enter);
  assert.equal(state.entries[0].label, 'user · camoufox (installed)');
  assert.equal(state.entries[1].label, 'user · a:b (installed)');
  state = reduce(state, enter);
  assert.equal(state.screen, 'actions');
  assert.equal(state.name, 'camoufox');
  assert.equal(state.scope, 'user');
});

test('reducer: text input for a custom entry name and for a setting value', () => {
  let state = baseState();
  state = reduce(state, down); // codex
  state = reduce(state, down); // antigravity
  state = reduce(state, down); // opencode
  state = reduce(state, enter); // entry screen
  // opcode has user/project scopes too; pick the first custom row (index 2).
  state = reduce(state, down);
  state = reduce(state, down);
  assert.equal(state.entries[state.entryIndex].custom, true);
  state = reduce(state, enter);
  assert.equal(state.screen, 'input');
  assert.equal(state.input.purpose, 'entry-name');
  for (const ch of ['m', 'y', 'x']) state = reduce(state, key('char', ch));
  assert.equal(state.input.text, 'myx');
  state = reduce(state, key('backspace'));
  assert.equal(state.input.text, 'my');
  // Enter on an empty name refuses and stays in the input.
  let blank = { ...state, input: { ...state.input, text: '   ' } };
  blank = reduce(blank, enter);
  assert.equal(blank.screen, 'input');
  assert.equal(blank.status?.error, true);
  state = reduce(state, enter);
  assert.equal(state.screen, 'actions');
  assert.equal(state.name, 'my');
  // Esc cancels the input without changing the entry.
  let cancelled = reduce(state, escape); // actions -> entry
  cancelled = { ...cancelled, screen: 'input', input: { purpose: 'entry-name', scope: 'user', text: 'zz' } };
  cancelled = reduce(cancelled, escape);
  assert.equal(cancelled.screen, 'entry');
  assert.equal(cancelled.input, null);
});

test('reducer: settings screen cycles the write level and opens a setting', () => {
  let state = {
    ...baseState(),
    screen: 'settings',
    harness: 'codex',
    name: 'cloakbrowser',
    settings: [
      { key: 'headless', value: false, source: 'plugin.json' },
      { key: 'browser_engine', value: 'cloak', source: 'plugin.json' },
    ],
  };
  assert.equal(SETTING_LEVELS[state.levelIndex], 'harness');
  state = reduce(state, enter); // level row cycles
  assert.equal(SETTING_LEVELS[state.levelIndex], 'entry');
  state = reduce(state, enter);
  assert.equal(SETTING_LEVELS[state.levelIndex], 'project');
  state = reduce(state, enter);
  assert.equal(SETTING_LEVELS[state.levelIndex], 'global');
  state = reduce(state, down); // first setting row
  state = reduce(state, enter);
  assert.equal(state.screen, 'setting');
  assert.equal(state.settings[state.settingIndex].key, 'headless');
  // Row 0 -> input -> Enter produces a configure --set effect at the chosen level.
  state = reduce(state, enter);
  assert.equal(state.screen, 'input');
  for (const ch of ['t', 'r', 'u', 'e']) state = reduce(state, key('char', ch));
  state = reduce(state, enter);
  assert.equal(state.effect.command, 'configure');
  assert.deepEqual(state.effect.options.set, ['headless=true']);
  assert.equal(state.effect.options.level, 'global');
  assert.equal(state.effect.refresh, 'settings');
  // Row 1 -> unset effect; row 2 -> back to settings.
  let unset = { ...state, effect: null, settings: state.settings, screen: 'setting', inputRow: 1 };
  unset = reduce(unset, enter);
  assert.equal(unset.effect.command, 'configure');
  assert.deepEqual(unset.effect.options.unset, ['headless']);
  let back = { ...state, effect: null, screen: 'setting', inputRow: 2 };
  back = reduce(back, enter);
  assert.equal(back.screen, 'settings');
});

test('reducer: the result screen scrolls and returns to its origin', () => {
  const lines = Array.from({ length: 50 }, (_, index) => `line ${index}`);
  let state = {
    ...baseState(),
    screen: 'result',
    result: { title: 't', lines, scroll: 0, returnTo: 'actions', refresh: null },
  };
  state = reduce(state, up);
  assert.equal(state.result.scroll, 0, 'clamped at the top');
  state = reduce(state, down);
  state = reduce(state, down);
  assert.equal(state.result.scroll, 2);
  state = reduce(state, key('pagedown'));
  assert.equal(state.result.scroll, 10);
  state = reduce(state, key('pageup'));
  assert.equal(state.result.scroll, 2);
  for (let i = 0; i < 200; i += 1) state = reduce(state, down);
  assert.equal(state.result.scroll, 49, 'clamped at the last line');
  state = reduce(state, escape);
  assert.equal(state.screen, 'actions');
  assert.equal(state.result, null);
  // A configure result returns to settings and asks for a refresh effect.
  let refreshed = {
    ...baseState(),
    screen: 'result',
    result: { title: 't', lines, scroll: 3, returnTo: 'settings', refresh: 'settings' },
  };
  refreshed = reduce(refreshed, key('char', 'q'));
  assert.equal(refreshed.screen, 'settings');
  assert.equal(refreshed.effect?.command, 'configure');
  assert.equal(refreshed.effect?.purpose, 'settings');
});

test('rendering: renderLines paints every screen into rows x cols and marks the selected row', () => {
  const size = { rows: 24, cols: 80 };
  const lines = renderLines(baseState(), size);
  assert.equal(lines.length, 24);
  for (const line of lines) assert.ok(line.replace(/\x1b\[[0-9;]*m/g, '').length <= 80);
  assert.match(lines[0], /secret-agent-browser-mcps/);
  assert.match(lines[1], /Choose a harness/);
  assert.match(lines.join('\n'), /Claude Code \(claude-code\)/);
  assert.match(lines.join('\n'), /Codex \(codex\)/);
  assert.match(lines[3], /\x1b\[7m/, 'first row highlighted');

  let state = reduce(baseState(), down);
  const moved = renderLines(state, size);
  assert.doesNotMatch(moved[3], /\x1b\[7m/);
  assert.match(moved[3], /Claude Code/);
  assert.doesNotMatch(moved[4], /Claude Code/);
  assert.match(moved[4], /Codex/);
  assert.match(moved[4], /\x1b\[7m/);

  const result = renderLines(
    {
      ...baseState(),
      screen: 'result',
      result: { title: 'install', lines: ['one', 'two', 'three'], scroll: 0, returnTo: 'actions' },
    },
    size,
  );
  assert.match(result[1], /Result: install/);
  assert.match(result[3], /one/);
  assert.match(result[5], /three/);
  assert.match(result[23], /scroll/);
});

test('rendering: a fake terminal buffer receives the ANSI frame and shows the highlighted row', () => {
  const terminal = createTerminal(24, 80);
  const state = reduce(baseState(), down); // Codex highlighted
  terminal.write(`\x1b[2J\x1b[H${renderLines(state, { rows: 24, cols: 80 }).join('\r\n')}`);
  const lines = terminal.lines();
  assert.match(lines[0], /secret-agent-browser-mcps — interactive menu/);
  assert.match(lines[1], /Choose a harness/);
  assert.match(lines[3], /Claude Code/);
  assert.match(lines[4], /Codex/);
  assert.deepEqual(
    terminal.highlighted(),
    [0, 4, 23],
    'title bar, selected row and footer are reverse video',
  );
  assert.match(terminal.rowText(4), /Codex \(codex\) · toml · user, project/);
});

test('driver: actions call the injected commands and show their envelope in a scrollable panel', async () => {
  const terminal = createTerminal(24, 80);
  const calls = [];
  const envelopes = {
    install: {
      schema: 'sabm/1',
      ok: true,
      command: 'install',
      dryRun: true,
      harness: 'codex',
      scope: 'user',
      entry: 'cloakbrowser',
      engine: 'cloak',
      lines: Array.from({ length: 40 }, (_, index) => `row-${index}`),
    },
    configure: {
      schema: 'sabm/1',
      ok: true,
      command: 'configure',
      settings: [
        {
          key: 'headless',
          value: false,
          source: 'plugin.json',
          note: 'default',
          type: 'boolean',
          options: [],
        },
        { key: 'browser_engine', value: 'cloak', source: 'entry environment (STEALTH_ENGINE)' },
      ],
    },
    doctor: {
      payload: {
        schema: 'sabm/1',
        ok: true,
        command: 'doctor',
        checks: [{ name: 'schema', status: 'ok' }],
        writes: [],
      },
      hasError: false,
    },
  };
  let manifest = [];
  const driver = createDriver({
    state: baseState(),
    write: (text) => terminal.write(text),
    size: () => ({ rows: 24, cols: 80 }),
    invokeCommand: async (effect) => {
      calls.push(effect);
      if (effect.command === 'configure' && effect.purpose === 'settings') return envelopes.configure;
      if (effect.command === 'doctor') return envelopes.doctor;
      if (effect.command === 'install') return envelopes.install;
      return { schema: 'sabm/1', ok: true, command: effect.command, writes: [] };
    },
    loadManifest: async () => manifest,
  });

  // harness: down to codex, Enter; entry: Enter (new user entry); actions.
  await driver.dispatch(down);
  await driver.dispatch(enter);
  assert.equal(driver.getState().screen, 'entry');
  await driver.dispatch(enter);
  assert.equal(driver.getState().screen, 'actions');
  // Install (dry run) is the first action.
  await driver.dispatch(enter);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].command, 'install');
  assert.equal(calls[0].options.harness, 'codex');
  assert.equal(calls[0].options.scope, 'user');
  assert.equal(calls[0].options.name, 'cloakbrowser');
  assert.equal(calls[0].options.engine, 'cloak');
  assert.equal(calls[0].options.dryRun, true);
  assert.equal(driver.getState().screen, 'result');
  const frame = terminal.lines().join('\n');
  assert.match(frame, /Result: install --dry-run/);
  assert.match(frame, /"schema": "sabm\/1"/);
  assert.match(frame, /"dryRun": true/);
  // Scroll the result panel with the arrow keys.
  await driver.dispatch(down);
  await driver.dispatch(down);
  assert.equal(driver.getState().result.scroll, 2);
  await driver.dispatch(escape);
  assert.equal(driver.getState().screen, 'actions');

  // Configure settings: move to the settings row, load the list, select headless, set true.
  while (ACTIONS[driver.getState().actionsIndex].id !== 'settings') await driver.dispatch(down);
  await driver.dispatch(enter);
  assert.equal(driver.getState().screen, 'settings');
  assert.equal(calls.at(-1).command, 'configure');
  assert.equal(calls.at(-1).options.show, true);
  assert.match(terminal.lines().join('\n'), /headless = false/);
  await driver.dispatch(down); // first setting row
  await driver.dispatch(enter); // setting screen
  assert.equal(driver.getState().screen, 'setting');
  await driver.dispatch(enter); // Set value…
  assert.equal(driver.getState().screen, 'input');
  for (const ch of 'true') await driver.dispatch(key('char', ch));
  await driver.dispatch(enter);
  const setCall = calls.find((call) => call.options.set);
  assert.ok(setCall, 'configure --set was invoked');
  assert.deepEqual(setCall.options.set, ['headless=true']);
  assert.equal(setCall.options.level, 'harness');
  assert.equal(setCall.options.entry, 'cloakbrowser');
  assert.equal(driver.getState().screen, 'result');
  // Back from the result refreshes the settings list through configure --show.
  const shows = calls.filter((call) => call.command === 'configure' && call.options.show).length;
  await driver.dispatch(escape);
  assert.equal(driver.getState().screen, 'settings');
  assert.equal(calls.filter((call) => call.command === 'configure' && call.options.show).length, shows + 1);

  // Doctor (static) calls the real payload shape and shows the checks.
  await driver.dispatch(escape); // settings -> actions
  while (ACTIONS[driver.getState().actionsIndex].id !== 'doctor-static') await driver.dispatch(down);
  await driver.dispatch(enter);
  const doctorCall = calls.find((call) => call.command === 'doctor');
  assert.ok(doctorCall);
  assert.deepEqual(doctorCall.options.harness, ['codex']);
  assert.equal(doctorCall.options.name, 'cloakbrowser');
  assert.equal(doctorCall.options.start, false);
  assert.match(terminal.lines().join('\n'), /"command": "doctor"/);
  await driver.dispatch(escape);

  // An install that changes the manifest refreshes the entry list through loadManifest.
  manifest = [{ harness: 'codex', scope: 'user', name: 'cloakbrowser' }];
  while (ACTIONS[driver.getState().actionsIndex].id !== 'install') {
    await driver.dispatch(up);
  }
  await driver.dispatch(enter);
  assert.deepEqual(driver.getState().manifestEntries, manifest);
  await driver.dispatch(escape);

  // Errors from a command become a failure envelope on the result screen.
  const failing = createDriver({
    state: { ...baseState(), screen: 'actions', harness: 'codex' },
    write: () => {},
    invokeCommand: async () => {
      throw Object.assign(new Error('boom'), { code: 'refused', kind: 'foreign-entry', remedy: 'fix it' });
    },
  });
  await failing.dispatch(enter);
  assert.equal(failing.getState().screen, 'result');
  assert.match(failing.getState().result.lines.join('\n'), /"ok": false/);
  assert.match(failing.getState().result.lines.join('\n'), /foreign-entry/);
});

test('driver: quit leaves the alternate screen and resolves', async () => {
  const output = [];
  const driver = createDriver({
    state: baseState(),
    write: (text) => output.push(text),
    invokeCommand: async () => ({ schema: 'sabm/1', ok: true, writes: [] }),
  });
  await driver.dispatch(escape);
  assert.equal(driver.isClosed(), true);
  assert.ok(output.join('').endsWith(LEAVE_SCREEN));
  const finished = await driver.done;
  assert.equal(finished.screen, 'harness');
});

test('decodeKey maps readline keypress objects to menu keys', () => {
  const k = (event) => ({ type: 'key', ...event });
  assert.deepEqual(decodeKey('\x1b[A', { name: 'up', sequence: '\x1b[A' }), k({ name: 'up' }));
  assert.deepEqual(decodeKey('\x1b[B', { name: 'down', sequence: '\x1b[B' }), k({ name: 'down' }));
  assert.deepEqual(decodeKey('\r', { name: 'return', sequence: '\r' }), k({ name: 'enter' }));
  assert.deepEqual(decodeKey('\n', { name: 'enter', sequence: '\n' }), k({ name: 'enter' }));
  assert.deepEqual(decodeKey('\x1b', { name: 'escape', sequence: '\x1b' }), k({ name: 'escape' }));
  assert.deepEqual(decodeKey('\x7f', { name: 'backspace', sequence: '\x7f' }), k({ name: 'backspace' }));
  assert.deepEqual(decodeKey('\x03', { name: 'c', ctrl: true, sequence: '\x03' }), k({ name: 'quit' }));
  assert.deepEqual(decodeKey('q', { name: 'q', sequence: 'q' }), k({ name: 'char', ch: 'q' }));
  assert.deepEqual(decodeKey('\x1b[5~', { name: 'pageup', sequence: '\x1b[5~' }), k({ name: 'pageup' }));
  assert.deepEqual(decodeKey('\x1b[6~', { name: 'pagedown', sequence: '\x1b[6~' }), k({ name: 'pagedown' }));
  assert.deepEqual(
    decodeKey('\x1b[Z', { name: 'tab', shift: true, sequence: '\x1b[Z' }),
    k({ name: 'other' }),
  );
});

test('runTui drives an injected TTY stream with real keypress sequences and restores the terminal', async () => {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  const rawModes = [];
  stdin.setRawMode = (value) => {
    rawModes.push(value);
    return stdin;
  };
  const output = [];
  const stdout = {
    isTTY: true,
    columns: 80,
    rows: 24,
    write: (text) => {
      output.push(String(text));
      return true;
    },
  };
  const state = baseState();
  const running = runTui({
    context: { env: {}, cwd: process.cwd(), homedir: '' },
    io: { stdin, stdout },
    state,
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  stdin.write('\x1b[B'); // down: Codex
  await new Promise((resolve) => setTimeout(resolve, 20));
  stdin.write('\r'); // enter: entry picker
  await new Promise((resolve) => setTimeout(resolve, 20));
  stdin.write('q'); // back: harness picker
  await new Promise((resolve) => setTimeout(resolve, 20));
  stdin.write('q'); // quit
  const code = await running;
  assert.equal(code, 0);
  const text = output.join('');
  assert.ok(text.startsWith(ENTER_SCREEN));
  assert.ok(text.endsWith(LEAVE_SCREEN));
  assert.match(text, /Choose a harness/);
  assert.match(text, /Harness codex — choose an entry/);
  assert.deepEqual(rawModes, [true, false], 'raw mode is enabled and then restored');
});

test('driver with the real command builders installs and uninstalls an entry end to end', async () => {
  const tree = await makeTree('codex', 'user');
  const before = await readFile(tree.target.path);
  const context = { platform: 'linux', env: envForHome(tree), homedir: tree.home, cwd: tree.project };
  const terminal = createTerminal(24, 80);
  const driver = createDriver({
    state: baseState(),
    write: (text) => terminal.write(text),
    size: () => ({ rows: 24, cols: 80 }),
    context,
    // No invokeCommand: the driver calls the real installResult/uninstallResult/...
    loadManifest: async () => {
      const { readManifest } = await import('../src/engine.mjs');
      const { resolveDataRoot } = await import('../src/paths.mjs');
      return manifestEntriesFrom(await readManifest(resolveDataRoot({}, context).path));
    },
  });
  // Codex -> entry picker (new user entry) -> actions.
  await driver.dispatch(down);
  await driver.dispatch(enter);
  await driver.dispatch(enter);
  assert.equal(driver.getState().screen, 'actions');
  // Change engine to camoufox via the picker.
  await goToAction(driver, 'engine');
  await driver.dispatch(enter);
  while (driver.getState().engines[driver.getState().engineIndex] !== 'camoufox') {
    await driver.dispatch(down);
  }
  await driver.dispatch(enter);
  assert.equal(driver.getState().engine, 'camoufox');
  // Install (the second action).
  await goToAction(driver, 'install');
  await driver.dispatch(enter);
  assert.equal(driver.getState().screen, 'result');
  assert.match(driver.getState().result.lines.join('\n'), /"ok": true/);
  const installed = await readFile(tree.target.path, 'utf8');
  assert.match(installed, /STEALTH_ENGINE = "camoufox"/);
  assert.deepEqual(driver.getState().manifestEntries, [
    { harness: 'codex', scope: 'user', name: 'cloakbrowser' },
  ]);
  await driver.dispatch(escape);
  // Uninstall restores the original bytes.
  await goToAction(driver, 'uninstall');
  await driver.dispatch(enter);
  assert.equal(driver.getState().screen, 'result');
  assert.deepEqual(await readFile(tree.target.path), before);
  await driver.dispatch(escape);
  // Doctor static and list run through the real builders and show their envelopes.
  await goToAction(driver, 'doctor-static');
  await driver.dispatch(enter);
  assert.match(driver.getState().result.lines.join('\n'), /"command": "doctor"/);
  assert.match(driver.getState().result.lines.join('\n'), /"checks"/);
  await driver.dispatch(escape);
  await goToAction(driver, 'list');
  await driver.dispatch(enter);
  assert.match(driver.getState().result.lines.join('\n'), /"command": "list"/);
  await driver.dispatch(escape);
  // Configure settings loads the real key list from the schema and writes through configureResult.
  await goToAction(driver, 'settings');
  await driver.dispatch(enter);
  assert.equal(driver.getState().screen, 'settings');
  assert.ok(driver.getState().settings.some((setting) => setting.key === 'browser_engine'));
  const index = driver.getState().settings.findIndex((setting) => setting.key === 'headless');
  for (let i = 0; i <= index; i += 1) await driver.dispatch(down);
  await driver.dispatch(enter); // setting screen
  await driver.dispatch(enter); // Set value…
  for (const ch of 'true') await driver.dispatch(key('char', ch));
  await driver.dispatch(enter); // submit -> configure --set headless=true
  assert.equal(driver.getState().screen, 'result');
  assert.match(driver.getState().result.lines.join('\n'), /"ok": true/);
  await driver.dispatch(escape);
  assert.equal(driver.getState().screen, 'settings');
  // The driver uses the CLI's default data root, which in this tree is STEALTH_DATA_DIR.
  const document = JSON.parse(await readFile(`${tree.envRoot}/settings.d/codex.json`, 'utf8'));
  assert.equal(document.settings.headless, 'true');
  // The refreshed list shows the resolved document value as the effective headless value.
  assert.equal(driver.getState().settings.find((setting) => setting.key === 'headless').value, true);
});

test('CLI: a bare sabm or sabm tui without a TTY prints help instead of starting the menu', async () => {
  const tree = await makeTree('codex', 'user');
  const bare = await invoke([], tree);
  assert.equal(bare.code, 0, bare.out);
  assert.match(bare.out, /Usage: secret-agent-browser-mcps/);
  assert.doesNotMatch(bare.out, /\x1b\[\?1049h/);
  const explicit = await invoke(['tui'], tree);
  assert.equal(explicit.code, 0, explicit.out);
  assert.match(explicit.err, /stdin is not a TTY/);
  assert.match(explicit.out, /Usage: secret-agent-browser-mcps/);
  assert.doesNotMatch(explicit.out, /\x1b\[\?1049h/);
  // The help lists the new command.
  const help = await invoke(['--help'], tree);
  assert.match(help.out, /tui\b/);
  // A direct command is unchanged by the TUI wiring.
  const version = await invoke(['--version'], tree);
  assert.equal(version.code, 0);
  assert.match(version.out, /^secret-agent-browser-mcps /);
});
