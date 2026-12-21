// Interactive full-screen menu for the installer CLI (2.28.0, `sabm` with no
// arguments or `sabm tui`). Zero dependencies: Node's readline decodes the
// keyboard in raw mode and this module renders with ANSI escapes (alternate
// screen, reverse-video cursor row).
//
// The module is split so the logic is testable without a terminal:
//   initialState / reduce   the pure menu state machine (keys -> state + effect)
//   renderLines / frame     the renderer (state + size -> lines / ANSI frame)
//   createDriver            runs effects through the injected command invoker
//                           and paints into an injected writer
//   runTui                  the interactive shell (TTY only): keypress -> driver
// Every action calls the existing command builders in commands.mjs; nothing is
// reimplemented here and the direct CLI commands are untouched.
import readline from 'node:readline';
import { errorEnvelope } from './envelope.mjs';
import { HARNESS_IDS, HARNESS_INFO } from './harnesses.mjs';
import { resolveDataRoot } from './paths.mjs';
import { readManifest } from './engine.mjs';
import * as commands from './commands.mjs';

export const ENTER_SCREEN = '\x1b[?1049h\x1b[?25l';
export const LEAVE_SCREEN = '\x1b[?25h\x1b[?1049l';
const REVERSE = '\x1b[7m';
const RESET = '\x1b[0m';
import { DOCUMENT_SETTINGS_KEYS } from '../vendor/lib/settings-precedence.mjs';

const CLEAR_HOME = '\x1b[2J\x1b[H';
const DEFAULT_NAME = 'cloakbrowser';
export const SETTING_LEVELS = Object.freeze(['global', 'harness', 'entry', 'project']);
const PAGE = 8;
const MAX_INPUT = 200;

export const ACTIONS = Object.freeze([
  { id: 'install-dry', label: 'Install: dry run (plan only)' },
  { id: 'install', label: 'Install' },
  { id: 'engine', label: 'Change engine…' },
  { id: 'uninstall', label: 'Uninstall' },
  { id: 'enable', label: 'Enable' },
  { id: 'disable', label: 'Disable' },
  { id: 'settings', label: 'Configure settings…' },
  { id: 'doctor-static', label: 'Doctor: static checks' },
  { id: 'doctor-start', label: 'Doctor: start handshake (no browser)' },
  { id: 'list', label: 'List' },
  { id: 'update', label: 'Update engine' },
  { id: 'back-entries', label: 'Back to entries' },
  { id: 'back-harnesses', label: 'Back to harnesses' },
]);

// manifest.json entries are "harness:scope:name"; a name may contain colons.
export function manifestEntriesFrom(manifest) {
  const entries = Array.isArray(manifest?.entries) ? manifest.entries : [];
  const result = [];
  for (const key of entries) {
    if (typeof key !== 'string') continue;
    const [harness, scope, ...rest] = key.split(':');
    const name = rest.join(':');
    if (!harness || !scope || name === '') continue;
    result.push({ harness, scope, name });
  }
  return result;
}

export async function loadManifestEntries(context) {
  const root = resolveDataRoot({}, context);
  return manifestEntriesFrom(await readManifest(root.path));
}

function harnessRows() {
  return HARNESS_IDS.map((id) => {
    const info = HARNESS_INFO[id];
    return {
      id,
      label: info.label,
      scopes: [...info.scopes],
      format: info.format,
      managed: Boolean(info.managed),
    };
  });
}

export function initialState({
  harnesses = harnessRows(),
  manifestEntries = [],
  engines = commands.ENGINE_IDS,
} = {}) {
  return {
    screen: 'harness',
    harnesses,
    manifestEntries,
    engines: [...engines],
    harnessIndex: 0,
    harness: null,
    entries: [],
    entryIndex: 0,
    scope: 'user',
    name: DEFAULT_NAME,
    engine: engines[0],
    engineIndex: 0,
    actionsIndex: 0,
    settings: [],
    settingsIndex: 0,
    levelIndex: 1,
    settingIndex: 0,
    inputRow: 0,
    input: null,
    result: null,
    status: null,
    busy: null,
    effect: null,
  };
}

export function entryOptions(state, harnessId) {
  const harness = state.harnesses.find((item) => item.id === harnessId);
  if (!harness) return [];
  const options = state.manifestEntries
    .filter((entry) => entry.harness === harnessId)
    .map((entry) => ({
      scope: entry.scope,
      name: entry.name,
      existing: true,
      label: `${entry.scope} · ${entry.name} (installed)`,
    }));
  for (const scope of harness.scopes) {
    options.push({
      scope,
      name: DEFAULT_NAME,
      existing: false,
      label: `new ${scope} entry · name ${DEFAULT_NAME}`,
    });
  }
  for (const scope of harness.scopes) {
    options.push({
      scope,
      name: null,
      existing: false,
      custom: true,
      label: `new ${scope} entry · custom name…`,
    });
  }
  return options;
}

function clampIndex(index, length) {
  if (length <= 0) return 0;
  return Math.max(0, Math.min(index, length - 1));
}

function move(index, delta, length) {
  return clampIndex(index + delta, length);
}

function actionOptions(state) {
  return {
    dataRoot: undefined,
    from: undefined,
    json: true,
    harness: state.harness,
    scope: state.scope,
    name: state.name,
  };
}

function targetLabel(state) {
  return `${state.harness} · ${state.scope} · ${state.name} · engine ${state.engine}`;
}

function runEffect(state, effect) {
  return { ...state, effect, status: null };
}

function backFromResult(state) {
  const result = state.result ?? {};
  const base = { ...state, result: null };
  if (result.refresh === 'settings') {
    return runEffect(
      { ...base, screen: 'settings' },
      {
        command: 'configure',
        purpose: 'settings',
        label: 'Loading settings',
        title: `configure --show · ${state.harness} · ${state.name}`,
        options: {
          dataRoot: undefined,
          from: undefined,
          harness: state.harness,
          entry: state.name,
          show: true,
        },
      },
    );
  }
  return { ...base, screen: result.returnTo ?? 'actions' };
}

function submitInput(state) {
  const input = state.input;
  if (!input) return state;
  if (input.purpose === 'entry-name') {
    const name = input.text.trim();
    if (name === '') {
      return { ...state, status: { text: 'The entry name cannot be empty.', error: true } };
    }
    return {
      ...state,
      screen: 'actions',
      scope: input.scope,
      name,
      actionsIndex: 0,
      input: null,
      status: null,
    };
  }
  if (input.purpose === 'setting-value') {
    const setting = state.settings[state.settingIndex];
    if (!setting) return { ...state, screen: 'settings', input: null };
    const level = SETTING_LEVELS[state.levelIndex];
    return runEffect(
      { ...state, input: null, screen: 'setting' },
      {
        command: 'configure',
        label: `Setting ${setting.key}`,
        title: `configure --set ${setting.key} (${level}) · ${state.harness} · ${state.name}`,
        returnTo: 'settings',
        refresh: 'settings',
        options: {
          dataRoot: undefined,
          from: undefined,
          json: true,
          harness: state.harness,
          entry: state.name,
          level,
          set: [`${setting.key}=${input.text}`],
          project: undefined,
        },
      },
    );
  }
  return { ...state, input: null };
}

function handleKey(state, key) {
  if (key.name === 'quit') return runEffect(state, { type: 'quit' });
  if (key.name === 'other') return state;
  // Any key clears a stale status line.
  const cleared = state.status === null ? state : { ...state, status: null };

  if (cleared.screen === 'input') {
    const input = cleared.input;
    if (!input) return { ...cleared, screen: 'actions' };
    if (key.name === 'escape') {
      return {
        ...cleared,
        input: null,
        screen: input.purpose === 'setting-value' ? 'setting' : 'entry',
      };
    }
    if (key.name === 'backspace') {
      const chars = [...input.text];
      chars.pop();
      return { ...cleared, input: { ...input, text: chars.join('') } };
    }
    if (key.name === 'enter') return submitInput(cleared);
    if (key.name === 'char' && input.text.length < MAX_INPUT) {
      return { ...cleared, input: { ...input, text: input.text + key.ch } };
    }
    return cleared;
  }

  const back = key.name === 'escape' || (key.name === 'char' && key.ch === 'q');
  switch (cleared.screen) {
    case 'harness': {
      if (key.name === 'up')
        return { ...cleared, harnessIndex: move(cleared.harnessIndex, -1, cleared.harnesses.length) };
      if (key.name === 'down')
        return { ...cleared, harnessIndex: move(cleared.harnessIndex, 1, cleared.harnesses.length) };
      if (key.name === 'enter') {
        const harness = cleared.harnesses[cleared.harnessIndex];
        if (!harness) return cleared;
        const entries = entryOptions(cleared, harness.id);
        return { ...cleared, harness: harness.id, entries, entryIndex: 0, screen: 'entry' };
      }
      if (back) return runEffect(cleared, { type: 'quit' });
      return cleared;
    }
    case 'entry': {
      if (key.name === 'up')
        return { ...cleared, entryIndex: move(cleared.entryIndex, -1, cleared.entries.length) };
      if (key.name === 'down')
        return { ...cleared, entryIndex: move(cleared.entryIndex, 1, cleared.entries.length) };
      if (back) return { ...cleared, screen: 'harness' };
      if (key.name === 'enter') {
        const option = cleared.entries[cleared.entryIndex];
        if (!option) return cleared;
        if (option.custom) {
          return {
            ...cleared,
            screen: 'input',
            input: {
              purpose: 'entry-name',
              scope: option.scope,
              text: '',
              title: `Entry name for ${cleared.harness} (${option.scope})`,
            },
          };
        }
        return {
          ...cleared,
          scope: option.scope,
          name: option.name ?? DEFAULT_NAME,
          actionsIndex: 0,
          screen: 'actions',
        };
      }
      return cleared;
    }
    case 'actions': {
      if (key.name === 'up')
        return { ...cleared, actionsIndex: move(cleared.actionsIndex, -1, ACTIONS.length) };
      if (key.name === 'down')
        return { ...cleared, actionsIndex: move(cleared.actionsIndex, 1, ACTIONS.length) };
      if (back)
        return {
          ...cleared,
          screen: 'entry',
          entries: entryOptions(cleared, cleared.harness),
          entryIndex: 0,
        };
      if (key.name !== 'enter') return cleared;
      const action = ACTIONS[cleared.actionsIndex];
      if (!action) return cleared;
      const base = {
        dataRoot: undefined,
        from: undefined,
        json: true,
        harness: cleared.harness,
        scope: cleared.scope,
        name: cleared.name,
      };
      switch (action.id) {
        case 'install-dry':
          return runEffect(cleared, {
            command: 'install',
            label: 'Planning install',
            title: `install --dry-run · ${targetLabel(cleared)}`,
            returnTo: 'actions',
            options: { ...base, engine: cleared.engine, dryRun: true, config: [] },
          });
        case 'install':
          return runEffect(cleared, {
            command: 'install',
            label: 'Installing',
            title: `install · ${targetLabel(cleared)}`,
            returnTo: 'actions',
            options: { ...base, engine: cleared.engine, dryRun: false, config: [] },
          });
        case 'engine':
          return {
            ...cleared,
            screen: 'engine',
            engineIndex: Math.max(0, cleared.engines.indexOf(cleared.engine)),
          };
        case 'uninstall':
          return runEffect(cleared, {
            command: 'uninstall',
            label: 'Uninstalling',
            title: `uninstall · ${cleared.harness} · ${cleared.scope} · ${cleared.name}`,
            returnTo: 'actions',
            options: { ...base, force: false, keepData: true, purge: false, dryRun: false },
          });
        case 'enable':
        case 'disable':
          return runEffect(cleared, {
            command: action.id,
            label: action.id === 'enable' ? 'Enabling' : 'Disabling',
            title: `${action.id} · ${cleared.harness} · ${cleared.scope} · ${cleared.name}`,
            returnTo: 'actions',
            options: { ...base, dryRun: false },
          });
        case 'settings':
          return runEffect(cleared, {
            command: 'configure',
            purpose: 'settings',
            label: 'Loading settings',
            title: `configure --show · ${cleared.harness} · ${cleared.name}`,
            options: {
              dataRoot: undefined,
              from: undefined,
              harness: cleared.harness,
              entry: cleared.name,
              show: true,
            },
          });
        case 'doctor-static':
          return runEffect(cleared, {
            command: 'doctor',
            label: 'Running doctor --static',
            title: `doctor --static · ${cleared.harness} · entry ${cleared.name}`,
            returnTo: 'actions',
            options: {
              dataRoot: undefined,
              from: undefined,
              json: true,
              harness: [cleared.harness],
              name: cleared.name,
              static: true,
              start: false,
            },
          });
        case 'doctor-start':
          return runEffect(cleared, {
            command: 'doctor',
            label: 'Running doctor --start (handshake only)',
            title: `doctor --start · ${cleared.harness} · entry ${cleared.name}`,
            returnTo: 'actions',
            options: {
              dataRoot: undefined,
              from: undefined,
              json: true,
              harness: [cleared.harness],
              name: cleared.name,
              start: true,
              timeout: 45000,
              era: 'classic',
            },
          });
        case 'list':
          return runEffect(cleared, {
            command: 'list',
            label: 'Listing',
            title: `list · ${cleared.harness}`,
            returnTo: 'actions',
            options: {
              dataRoot: undefined,
              from: undefined,
              json: true,
              harness: [cleared.harness],
              name: cleared.name,
            },
          });
        case 'update':
          return runEffect(cleared, {
            command: 'update',
            label: 'Updating the engine tree',
            title: 'update',
            returnTo: 'actions',
            options: {
              dataRoot: undefined,
              from: undefined,
              json: true,
              harness: null,
              keep: 2,
              dryRun: false,
            },
          });
        case 'back-entries':
          return {
            ...cleared,
            screen: 'entry',
            entries: entryOptions(cleared, cleared.harness),
            entryIndex: 0,
          };
        case 'back-harnesses':
          return { ...cleared, screen: 'harness' };
        default:
          return cleared;
      }
    }
    case 'engine': {
      if (key.name === 'up')
        return { ...cleared, engineIndex: move(cleared.engineIndex, -1, cleared.engines.length) };
      if (key.name === 'down')
        return { ...cleared, engineIndex: move(cleared.engineIndex, 1, cleared.engines.length) };
      if (back) return { ...cleared, screen: 'actions' };
      if (key.name === 'enter') {
        const engine = cleared.engines[cleared.engineIndex];
        if (!engine) return cleared;
        return { ...cleared, engine, screen: 'actions' };
      }
      return cleared;
    }
    case 'settings': {
      const rows = cleared.settings.length + 1;
      if (key.name === 'up') return { ...cleared, settingsIndex: move(cleared.settingsIndex, -1, rows) };
      if (key.name === 'down') return { ...cleared, settingsIndex: move(cleared.settingsIndex, 1, rows) };
      if (back) return { ...cleared, screen: 'actions' };
      if (key.name === 'enter') {
        if (cleared.settingsIndex === 0) {
          return { ...cleared, levelIndex: (cleared.levelIndex + 1) % SETTING_LEVELS.length };
        }
        const index = cleared.settingsIndex - 1;
        if (!cleared.settings[index]) return cleared;
        return { ...cleared, screen: 'setting', settingIndex: index, input: null };
      }
      return cleared;
    }
    case 'setting': {
      if (key.name === 'up') return { ...cleared, inputRow: move(cleared.inputRow ?? 0, -1, 3) };
      if (key.name === 'down') return { ...cleared, inputRow: move(cleared.inputRow ?? 0, 1, 3) };
      if (back) return { ...cleared, screen: 'settings', inputRow: 0 };
      if (key.name !== 'enter') return cleared;
      const setting = cleared.settings[cleared.settingIndex];
      if (!setting) return { ...cleared, screen: 'settings' };
      const row = cleared.inputRow ?? 0;
      const level = SETTING_LEVELS[cleared.levelIndex];
      if (row === 0) {
        return {
          ...cleared,
          screen: 'input',
          input: { purpose: 'setting-value', text: '', title: `${setting.key} at ${level}` },
        };
      }
      if (row === 1) {
        return runEffect(
          { ...cleared, inputRow: 0 },
          {
            command: 'configure',
            label: `Unsetting ${setting.key}`,
            title: `configure --unset ${setting.key} (${level}) · ${cleared.harness} · ${cleared.name}`,
            returnTo: 'settings',
            refresh: 'settings',
            options: {
              dataRoot: undefined,
              from: undefined,
              json: true,
              harness: cleared.harness,
              entry: cleared.name,
              level,
              unset: [setting.key],
              project: undefined,
            },
          },
        );
      }
      return { ...cleared, screen: 'settings', inputRow: 0 };
    }
    case 'result': {
      const lines = cleared.result?.lines?.length ?? 0;
      const scroll = cleared.result?.scroll ?? 0;
      let next = scroll;
      if (key.name === 'up') next = Math.max(0, scroll - 1);
      else if (key.name === 'down') next = Math.min(Math.max(0, lines - 1), scroll + 1);
      else if (key.name === 'pageup') next = Math.max(0, scroll - PAGE);
      else if (key.name === 'pagedown') next = Math.min(Math.max(0, lines - 1), scroll + PAGE);
      else if (key.name === 'enter' || back) return backFromResult(cleared);
      else return cleared;
      return { ...cleared, result: { ...cleared.result, scroll: next } };
    }
    default:
      return cleared;
  }
}

function reduceData(state, event) {
  if (event.kind === 'manifest') {
    const manifestEntries = Array.isArray(event.entries) ? event.entries : [];
    const next = { ...state, manifestEntries };
    return { ...next, entries: next.harness ? entryOptions(next, next.harness) : [] };
  }
  if (event.kind === 'settings') {
    const payload = event.payload;
    if (!payload || payload.ok === false) {
      return {
        ...state,
        busy: null,
        screen: 'result',
        result: {
          title: event.effect?.title ?? 'configure --show',
          lines: JSON.stringify(payload, null, 2).split('\n'),
          scroll: 0,
          returnTo: 'actions',
          refresh: null,
        },
      };
    }
    // The settings list is configure --show's `settings` array; when the
    // break-owned precedence report is present, a document or session winner
    // replaces the plugin default so the list shows the value that will apply.
    const layered = payload.precedence?.settings ?? {};
    const settings = (Array.isArray(payload.settings) ? payload.settings : []).map((setting) => {
      const winner = layered[setting.key];
      if (
        winner &&
        typeof winner === 'object' &&
        Object.hasOwn(winner, 'value') &&
        winner.value !== null &&
        winner.value !== undefined
      ) {
        return { ...setting, value: winner.value, source: `${winner.level} · ${winner.source}` };
      }
      return setting;
    });
    return {
      ...state,
      busy: null,
      screen: 'settings',
      settings,
      settingsIndex: 0,
      levelIndex: 1,
      status: null,
    };
  }
  if (event.kind === 'result') {
    return {
      ...state,
      busy: null,
      screen: 'result',
      result: {
        title: event.effect?.title ?? event.effect?.command ?? 'result',
        lines: JSON.stringify(event.payload, null, 2).split('\n'),
        scroll: 0,
        returnTo: event.effect?.returnTo ?? 'actions',
        refresh: event.effect?.refresh ?? null,
      },
    };
  }
  return state;
}

// Pure reducer: one event in, the next state out. An effect (if any) is left on
// state.effect for the driver to execute; the reducer itself never does I/O.
// `event` is { type: 'key', name, ch? } or { type: 'data', kind, ... }.
export function reduce(state, event) {
  if (!event || typeof event !== 'object') return state;
  if (event.type === 'key') return handleKey(state, event);
  if (event.type === 'data') return reduceData(state, event);
  return state;
}

// --- rendering --------------------------------------------------------------

function clean(text) {
  return String(text ?? '')
    .replace(/\t/g, '  ')
    .replace(/\r?\n/g, ' ')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '');
}

function fit(text, cols) {
  const clean_ = clean(text);
  const chars = [...clean_];
  if (chars.length <= cols) return clean_;
  if (cols <= 1) return chars.slice(0, Math.max(0, cols)).join('');
  return `${chars.slice(0, cols - 1).join('')}…`;
}

function pad(text, cols) {
  const fitted = fit(text, cols);
  const width = [...fitted].length;
  return `${fitted}${' '.repeat(Math.max(0, cols - width))}`;
}

function windowStart(cursor, count, height) {
  if (count <= height) return 0;
  return Math.max(0, Math.min(cursor - height + 1, count - height));
}

function menuLines(items, cursor, height, cols) {
  const start = windowStart(cursor, items.length, height);
  const rows = [];
  for (let index = start; index < start + height && index < items.length; index += 1) {
    const text = fit(items[index].label ?? items[index], cols);
    rows.push(index === cursor ? `${REVERSE}${pad(text, cols)}${RESET}` : pad(text, cols));
  }
  while (rows.length < height) rows.push(' '.repeat(cols));
  return rows;
}

function header(state) {
  if (state.screen === 'harness') return 'Choose a harness';
  if (state.screen === 'entry') return `Harness ${state.harness} — choose an entry`;
  if (state.screen === 'result') return `Result: ${state.result?.title ?? ''}`;
  if (state.screen === 'settings') return `Settings for ${state.harness} · entry ${state.name}`;
  if (state.screen === 'setting') {
    const setting = state.settings[state.settingIndex];
    return `${setting?.key ?? 'setting'} at ${SETTING_LEVELS[state.levelIndex]}`;
  }
  if (state.screen === 'input') return state.input?.title ?? 'Input';
  if (state.screen === 'engine') return 'Choose the engine';
  return `Action for ${state.harness} · ${state.scope} · ${state.name} · engine ${state.engine}`;
}

function footer(state) {
  if (state.screen === 'input')
    return 'Type a value · Enter confirm · Esc cancel · Backspace delete · Ctrl+C quit';
  if (state.screen === 'result') return '↑/↓ scroll · PgUp/PgDn page · Enter/Esc/q back · Ctrl+C quit';
  if (state.screen === 'harness') return '↑/↓ move · Enter select · q/Esc quit';
  if (state.screen === 'engine') return '↑/↓ move · Enter select · Esc/q back · Ctrl+C quit';
  if (state.screen === 'settings')
    return '↑/↓ move · Enter select (level row cycles the write level) · Esc/q back · Ctrl+C quit';
  if (state.screen === 'setting') return '↑/↓ move · Enter select · Esc/q back · Ctrl+C quit';
  return '↑/↓ move · Enter select · Esc/q back · Ctrl+C quit';
}

function bodyLines(state, height, cols) {
  switch (state.screen) {
    case 'harness':
      return menuLines(
        state.harnesses.map((item) => ({
          label: `${item.label} (${item.id}) · ${item.managed ? 'plugin-managed, print-only commands' : `${item.format} · ${item.scopes.join(', ')}`}`,
        })),
        state.harnessIndex,
        height,
        cols,
      );
    case 'entry': {
      const items = state.entries.length > 0 ? state.entries : [{ label: '(no entries)' }];
      return menuLines(items, state.entryIndex, height, cols);
    }
    case 'actions':
      return menuLines(
        ACTIONS.map((action) =>
          action.id === 'engine'
            ? { label: `${action.label} (current: ${state.engine})` }
            : action.id === 'install' || action.id === 'install-dry'
              ? { label: `${action.label} · engine ${state.engine}` }
              : action,
        ),
        state.actionsIndex,
        height,
        cols,
      );
    case 'engine':
      return menuLines(
        state.engines.map((id) => ({ label: id === state.engine ? `${id} (current)` : id })),
        state.engineIndex,
        height,
        cols,
      );
    case 'settings': {
      const levelRow = `Write level: ${SETTING_LEVELS[state.levelIndex]} (Enter cycles global → harness → entry → project)`;
      const rows = [levelRow];
      for (const setting of state.settings) {
        const value = setting.value === '' || setting.value === undefined ? '(unset)' : String(setting.value);
        const tag = DOCUMENT_SETTINGS_KEYS.includes(setting.key)
          ? setting.source
          : `${setting.source} · env-only`;
        rows.push(`${setting.key} = ${value}  [${tag}]`);
      }
      return menuLines(rows, state.settingsIndex, height, cols);
    }
    case 'setting': {
      const current = state.settings[state.settingIndex];
      const writable = current ? DOCUMENT_SETTINGS_KEYS.includes(current.key) : true;
      const items = writable
        ? ['Set value…', 'Unset at this level', 'Back']
        : ['Env/entry-only (set via harness config env)', 'Back'];
      return menuLines(items, state.inputRow ?? 0, height, cols);
    }
    case 'input': {
      const text = state.input?.text ?? '';
      const current = state.settings?.[state.settingIndex];
      const hint =
        current?.type === 'boolean'
          ? 'Allowed: true | false'
          : Array.isArray(current?.options) && current.options.length > 0
            ? `Allowed: ${current.options.join(' | ')}`
            : current?.description
              ? current.description.split('\n')[0]
              : '';
      const rows = hint ? [`> ${text}_`, '', hint] : [`> ${text}_`];
      while (rows.length < height) rows.push('');
      return rows.map((row) => pad(row, cols));
    }
    case 'result': {
      const all = state.result?.lines ?? [];
      const scroll = Math.max(0, Math.min(state.result?.scroll ?? 0, Math.max(0, all.length - height)));
      const rows = [];
      for (let index = scroll; index < scroll + height && index < all.length; index += 1) {
        rows.push(pad(all[index], cols));
      }
      while (rows.length < height) rows.push(' '.repeat(cols));
      return rows;
    }
    default:
      return Array.from({ length: height }, () => ' '.repeat(cols));
  }
}

// The rendered screen as plain lines (highlight rows carry ANSI reverse-video).
// Exactly `rows` lines, each at most `cols` visible characters wide.
export function renderLines(state, { rows = 24, cols = 80 } = {}) {
  const height = Math.max(1, rows);
  const width = Math.max(10, cols);
  const lines = [];
  lines.push(
    `${REVERSE}${pad(`secret-agent-browser-mcps ${state.busy ? `— ${state.busy}…` : '— interactive menu'}`, width)}${RESET}`,
  );
  if (lines.length < height) lines.push(pad(header(state), width));
  if (lines.length < height) lines.push('─'.repeat(width));
  const bodyHeight = Math.max(1, height - 5);
  if (lines.length < height) lines.push(...bodyLines(state, bodyHeight, width));
  const status = state.status?.text ?? '';
  const statusLine = status === '' ? ' '.repeat(width) : pad(status, width);
  while (lines.length < height - 2) lines.push(' '.repeat(width));
  if (lines.length < height - 1) lines.push(statusLine);
  if (lines.length < height) lines.push(`${REVERSE}${pad(footer(state), width)}${RESET}`);
  return lines.slice(0, height);
}

// A full ANSI frame: clear, home, then the lines separated by CRLF (raw mode
// does not translate LF to CRLF).
export function frame(state, size = {}) {
  return `${CLEAR_HOME}${renderLines(state, size).join('\r\n')}`;
}

// --- the driver and the interactive shell ------------------------------------

function defaultInvoke(effect, context) {
  const { command, options } = effect;
  switch (command) {
    case 'install':
      return commands.installResult(options, context);
    case 'uninstall':
      return commands.uninstallResult(options, context);
    case 'enable':
      return commands.enableResult(options, context, true);
    case 'disable':
      return commands.disableResult(options, context, false);
    case 'configure':
      return commands.configureResult(options, context);
    case 'doctor':
      return commands.doctorResult(options, context);
    case 'list':
      return commands.listResult(options, context);
    case 'update':
      return commands.updateResult(options, context);
    default:
      throw new Error(`unknown TUI command: ${command}`);
  }
}

// The driver owns the state and the I/O it was given. `write` receives ANSI
// frames (a terminal, or a fake buffer in tests); `invokeCommand(effect)`
// resolves to the command's sabm/1 envelope (doctorResult's payload) or throws.
export function createDriver({
  state,
  write = () => {},
  size = () => ({ rows: 24, cols: 80 }),
  invokeCommand = defaultInvoke,
  loadManifest: loadEntries = async () => null,
  context = {},
  onExit = () => {},
}) {
  let current = state;
  let busy = false;
  let closed = false;
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const paint = () => {
    write(frame(current, size()));
  };

  const finish = () => {
    if (closed) return;
    closed = true;
    write(LEAVE_SCREEN);
    onExit(current);
    resolveDone(current);
  };

  async function runEffect(effect) {
    if (effect.type === 'quit') {
      finish();
      return;
    }
    busy = true;
    current = { ...current, effect: null, busy: effect.label ?? effect.command };
    paint();
    let event;
    try {
      const raw = await invokeCommand(effect, context);
      const payload = effect.command === 'doctor' ? (raw?.payload ?? raw) : raw;
      event = { type: 'data', kind: effect.purpose === 'settings' ? 'settings' : 'result', effect, payload };
    } catch (error) {
      event = {
        type: 'data',
        kind: 'result',
        effect,
        payload: errorEnvelope(error, effect.command),
        failed: true,
      };
    }
    current = { ...current, busy: null, effect: null };
    if (closed) return;
    current = reduce(current, event);
    if (['install', 'uninstall', 'update'].includes(effect.command)) {
      const entries = await loadEntries();
      if (Array.isArray(entries) && !closed)
        current = reduce(current, { type: 'data', kind: 'manifest', entries });
    }
    busy = false;
  }

  async function dispatch(event) {
    if (closed) return;
    if (busy) {
      if (event && event.name === 'quit') finish();
      return;
    }
    current = reduce(current, event);
    paint();
    while (current.effect && !closed) {
      const effect = current.effect;
      await runEffect(effect);
      if (!closed) paint();
    }
  }

  return {
    dispatch,
    getState: () => current,
    done,
    isClosed: () => closed,
    close: finish,
  };
}

export function decodeKey(sequence, key = {}) {
  const asKey = (event) => ({ type: 'key', ...event });
  if (key.ctrl && key.name === 'c') return asKey({ name: 'quit' });
  const name = key.name;
  if (['up', 'down', 'pageup', 'pagedown', 'backspace'].includes(name)) return asKey({ name });
  if (name === 'return' || name === 'enter') return asKey({ name: 'enter' });
  if (name === 'escape') return asKey({ name: 'escape' });
  if (typeof sequence === 'string' && [...sequence].length === 1 && !key.ctrl && !key.meta) {
    return asKey({ name: 'char', ch: sequence });
  }
  return asKey({ name: 'other' });
}

export function isInteractive(stdout, stdin) {
  return Boolean(stdin && stdin.isTTY && stdout && stdout.isTTY);
}

// Interactive shell: alternate screen, raw-mode keypress decoding and the
// driver. Returns the exit code (0). TTY status is checked by the caller.
export async function runTui({ context, io, state }) {
  const stdin = io.stdin;
  const stdout = io.stdout;
  let cleanup = () => {};
  const driver = createDriver({
    state,
    context,
    write: (text) => stdout.write(text),
    size: () => ({ rows: stdout.rows || 24, cols: stdout.columns || 80 }),
    invokeCommand: (effect, ctx) => defaultInvoke(effect, ctx),
    loadManifest: () => loadManifestEntries(context),
    onExit: () => cleanup(),
  });
  readline.emitKeypressEvents(stdin);
  if (typeof stdin.setRawMode === 'function') stdin.setRawMode(true);
  if (typeof stdin.resume === 'function') stdin.resume();
  const onKey = (sequence, key) => {
    void driver.dispatch(decodeKey(sequence, key));
  };
  const onEnd = () => {
    driver.close();
  };
  cleanup = () => {
    stdin.off('keypress', onKey);
    stdin.off('end', onEnd);
    if (typeof stdin.setRawMode === 'function') stdin.setRawMode(false);
    if (typeof stdin.pause === 'function') stdin.pause();
  };
  stdin.on('keypress', onKey);
  stdin.on('end', onEnd);
  stdout.write(ENTER_SCREEN);
  // First paint (the 'refresh' key is a no-op transition that renders).
  void driver.dispatch({ type: 'key', name: 'refresh' });
  await driver.done;
  return 0;
}
