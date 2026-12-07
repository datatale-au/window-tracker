'use strict';
const fs = require('fs');
const path = require('path');
const vscode = require('vscode');
const store = require('./store');
const hooks = require('./hooks');
const { focusWindow, arrangeWindows } = require('./focus');
const { Panel } = require('./panel');
const docs = require('./docs');
const { lastAssistantText } = require('./transcript');

const FOCUS_REQUEST = path.join(store.ROOT, 'focus-request.json');
// The side bar width every window should match, written by whichever window was last resized by hand.
const WIDTH_TARGET = path.join(store.ROOT, 'width.json');
const WIDTH_STEP = 60;
// Asks every window to reload once its Claude sessions are idle, e.g. after an extension update.
const RELOAD_REQUEST = path.join(store.ROOT, 'reload-request.json');
const RELOAD_EXPIRY_MS = 3 * 60 * 60_000;
const BUSY = new Set(['working', 'background', 'question', 'input']); // a reload would lose this
 // VS Code resizes a part in 60px steps and offers nothing finer

const STATES = {
  question: { label: 'Asking you a question', waiting: true },
  input: { label: 'Needs your input', waiting: true },
  done: { label: 'Done, your turn', waiting: true },
  working: { label: 'Working', waiting: false },
  background: { label: 'Running in background', waiting: false },
  idle: { label: 'Idle', waiting: false },
  none: { label: 'No Claude session', waiting: false },
};

function toRow(w) {
  const tasks = [];
  for (const s of w.sessions) {
    for (const t of Object.values(s.background || {})) tasks.push(typeof t === 'number' ? { ts: t, name: 'Background task' } : t);
  }
  tasks.sort((a, b) => a.ts - b.ts);
  const label = w.state === 'background' ? `Running in background (${tasks.length} task${tasks.length === 1 ? '' : 's'})` : STATES[w.state].label;
  // A pending question speaks for the window; otherwise the most recent session's last reply.
  const asking = w.sessions.find((s) => (s.state === 'question' || s.state === 'input') && s.prompt);
  const latest = [...w.sessions].sort((a, b) => b.ts - a.ts)[0];
  return {
    id: w.id, name: w.name, state: w.state, label, since: w.since, folders: w.folders, sessions: w.sessions.length,
    prompt: asking ? asking.prompt : '',
    lastText: latest ? lastAssistantText(latest.transcriptPath) : '',
    tasks,
    docs: w.docs.map((d) => ({ kind: d.kind, hwnd: d.hwnd, name: d.name, problem: d.problem })),
  };
}

function activate(context) {
  store.ensureDirs();
  store.log(`activate ${vscode.workspace.name} execPath=${process.execPath} appRoot=${vscode.env.appRoot}`);
  try { hooks.deployHookScript(context.extensionPath); } catch {}

  const selfId = vscode.env.sessionId;
  // Global storage sits at <user-data-dir>/User/globalStorage/<extension id>. VS Code finds
  // a running instance by an exact match on this path, so restore the upper-case drive
  // letter it was launched with, and leave it out entirely for the default location.
  const userDataDir = (() => {
    const dir = path.resolve(context.globalStorageUri.fsPath, '..', '..', '..').replace(/^[a-z]:/, (d) => d.toUpperCase());
    const defaultDir = process.env.APPDATA && path.join(process.env.APPDATA, path.basename(dir));
    return defaultDir && dir.toLowerCase() === defaultDir.toLowerCase() ? null : dir;
  })();
  const panel = new Panel((msg) => {
    if (msg.type === 'focus') vscode.commands.executeCommand('vsTracker.focus', msg.id);
    else if (msg.type === 'tile') arrange('tile');
    else if (msg.type === 'stack') arrange('stack');
    else if (msg.type === 'focusDoc') docs.focus(context.extensionPath, msg.hwnd);
    else if (msg.type === 'width') onPanelWidth(msg.width, msg.initial);
  });
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
  status.command = 'vsTracker.focusNext';
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('vsTracker.panel', panel), status);

  let windows = [];
  let lastStates = new Map();
  let lastDocProblems = new Map();

  // Brings a window forward and, if enabled, asks it to put the cursor in Claude's input.
  async function goTo(w) {
    await focusWindow(w);
    if (vscode.workspace.getConfiguration('vsTracker').get('focusClaudeInput')) {
      try { fs.writeFileSync(FOCUS_REQUEST, JSON.stringify({ id: w.id, ts: Date.now() })); } catch {}
    }
  }

  function focusClaude() {
    vscode.commands.executeCommand('claude-vscode.focus').then(undefined, (e) => store.log(`claude focus failed: ${e.message}`));
  }

  function handleFocusRequest() {
    let req;
    try { req = JSON.parse(fs.readFileSync(FOCUS_REQUEST, 'utf8')); } catch { return; }
    if (req.id !== selfId || Date.now() - req.ts > 5000) return;
    try { fs.unlinkSync(FOCUS_REQUEST); } catch { return; } // another event already took it
    setTimeout(focusClaude, 300); // let the window finish coming forward
  }

  function heartbeat() {
    const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
    if (!folders.length) return store.removeWindow(selfId);
    const ws = vscode.workspace.workspaceFile;
    store.writeWindow({
      id: selfId,
      name: vscode.workspace.name || folders[0],
      folders,
      workspaceFile: ws && ws.scheme === 'file' ? ws.fsPath : null,
      userDataDir,
      pid: process.pid,
    });
  }

  function others() {
    return windows.filter((w) => w.id !== selfId);
  }

  function refresh() {
    windows = store.snapshot(docs.read());
    const waiting = others().filter((w) => STATES[w.state].waiting);
    const self = windows.find((w) => w.id === selfId);
    panel.update(
      { self: self ? toRow(self) : null, others: others().map(toRow) },
      waiting.length ? { value: waiting.length, tooltip: `${waiting.length} window(s) waiting on you` } : undefined);
    if (waiting.length) {
      status.text = `$(bell) ${waiting.length} waiting`;
      status.tooltip = waiting.map((w) => `${w.name}: ${STATES[w.state].label}`).join('\n');
      status.show();
    } else {
      status.hide();
    }

    notify();
    if (self && vscode.window.state.focused) store.markSeen(self);
  }

  // Pop-up in the focused window only, so four windows don't all toast at once.
  function notify() {
    const next = new Map(windows.map((w) => [w.id, w.state]));
    const fresh = others().filter((w) =>
      lastStates.has(w.id) && lastStates.get(w.id) !== w.state &&
      (w.state === 'question' || w.state === 'input' || (w.state === 'done' && lastStates.get(w.id) === 'background')));
    lastStates = next;

    const problems = new Map();
    const stuck = [];
    for (const w of windows) {
      for (const d of w.docs) {
        if (!d.problem) continue;
        problems.set(d.hwnd, d.problem);
        if (lastDocProblems.get(d.hwnd) !== d.problem) stuck.push({ w, d });
      }
    }
    lastDocProblems = problems;

    if (!vscode.window.state.focused) return;
    if (!vscode.workspace.getConfiguration('vsTracker').get('notify')) return;
    for (const w of fresh) {
      const text = w.state === 'done' ? 'Background work finished' : STATES[w.state].label;
      vscode.window.showInformationMessage(`${w.name}: ${text}`, 'Go there').then((pick) => {
        if (pick) goTo(w);
      });
    }
    for (const { w, d } of stuck) {
      vscode.window.showWarningMessage(`${w.name}: "${d.name}" - ${d.problem}`, 'Show it').then((pick) => {
        if (pick) docs.focus(context.extensionPath, d.hwnd);
      });
    }
  }

  // Grid order is by name so windows keep their place; when stacking, this
  // window goes last so it ends up on top.
  async function arrange(mode) {
    quietUntil = Date.now() + 5000; // tiling can squeeze this side bar; that is not a hand resize
    const byName = [...windows].sort((a, b) => a.name.localeCompare(b.name));
    const order = mode === 'tile' ? byName : [...byName.filter((w) => w.id !== selfId), ...byName.filter((w) => w.id === selfId)];
    try {
      await arrangeWindows(mode, order, context.extensionPath);
      context.globalState.update('vsTracker.layout', mode);
      const self = windows.find((w) => w.id === selfId);
      if (self) focusWindow(self);
    } catch (e) {
      vscode.window.showErrorMessage(`Window Tracker could not arrange windows: ${e.message}`);
    }
  }

  // ---- Side bar width sync ----
  // A hand resize in the focused window becomes the shared target. Other windows match it
  // straight away if they are in the background, or when their tracker panel next opens.
  // VS Code has no way to set a width, so we focus the panel and step it 60px at a time,
  // measuring after each step, until it is within half a step of the target.
  let panelWidth = 0;
  let widthWaiters = [];
  let syncing = false;
  let quietUntil = 0; // ignore our own resizes, and tiling, for a moment
  let widthTimer = null;

  const syncOn = () => vscode.workspace.getConfiguration('vsTracker').get('syncWidth');

  function readTarget() {
    try { return JSON.parse(fs.readFileSync(WIDTH_TARGET, 'utf8')); } catch { return null; }
  }

  function onPanelWidth(width, initial) {
    panelWidth = width;
    const waiters = widthWaiters;
    widthWaiters = [];
    waiters.forEach((r) => r(width));
    if (!syncOn()) return;
    if (initial) return void setTimeout(() => matchWidth(false), 300); // panel just opened
    if (syncing || Date.now() < quietUntil || !vscode.window.state.focused) return;
    clearTimeout(widthTimer);
    widthTimer = setTimeout(() => {
      if (syncing || Date.now() < quietUntil || !vscode.window.state.focused || !panel.visible()) return;
      const t = readTarget();
      if (t && Math.abs(t.width - panelWidth) < 4) return;
      try { fs.writeFileSync(WIDTH_TARGET, JSON.stringify({ width: panelWidth, from: selfId, ts: Date.now() })); } catch {}
    }, 700); // wait for the drag to finish
  }

  function nextWidth(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(() => { widthWaiters = widthWaiters.filter((r) => r !== done); resolve(null); }, ms);
      const done = (w) => { clearTimeout(t); resolve(w); };
      widthWaiters.push(done);
    });
  }

  async function matchWidth(fromOtherWindow) {
    if (syncing || !syncOn() || !panel.visible() || !panelWidth) return;
    const t = readTarget();
    if (!t || t.from === selfId || Math.abs(t.width - panelWidth) <= WIDTH_STEP / 2) return;
    // A change from another window only applies here if this window is in the background,
    // so we never move the side bar under someone who is working in this window.
    if (fromOtherWindow && vscode.window.state.focused) return;
    const restoreFocus = !vscode.window.state.focused;
    const run = (c) => vscode.commands.executeCommand(c).then(undefined, (e) => store.log(`width sync: ${c} failed: ${e.message}`));
    syncing = true;
    try {
      await run('vsTracker.panel.focus');
      for (let i = 0; i < 12; i++) {
        const diff = t.width - panelWidth;
        if (Math.abs(diff) <= WIDTH_STEP / 2) break;
        const before = panelWidth;
        await run(diff > 0 ? 'workbench.action.increaseViewSize' : 'workbench.action.decreaseViewSize');
        const after = await nextWidth(500);
        if (after == null || after === before) break; // at the side bar's min or max
      }
      if (restoreFocus) await run('workbench.action.focusActiveEditorGroup');
    } finally {
      syncing = false;
      quietUntil = Date.now() + 1500;
    }
  }

  // ---- Reload all windows ----
  const startedAt = Date.now();
  let reloadPending = false;

  function checkReloadRequest() {
    let req;
    try { req = JSON.parse(fs.readFileSync(RELOAD_REQUEST, 'utf8')); } catch { return; }
    if (req.ts > startedAt && Date.now() - req.ts < RELOAD_EXPIRY_MS) reloadPending = true;
  }

  function maybeReload() {
    if (!reloadPending) return;
    const self = windows.find((w) => w.id === selfId);
    if (self && self.sessions.some((x) => BUSY.has(x.state === 'done' && x.seen ? 'idle' : x.state))) return;
    reloadPending = false;
    store.log('reloading for reload-all request');
    vscode.commands.executeCommand('workbench.action.reloadWindow');
  }

  let timer = null;
  function scheduleRefresh() {
    clearTimeout(timer);
    timer = setTimeout(refresh, 150);
  }

  try {
    const watcher = fs.watch(store.ROOT, (_, name) => {
      if (name === path.basename(docs.DOCS_FILE)) scheduleRefresh();
      else if (name === path.basename(FOCUS_REQUEST)) handleFocusRequest();
      else if (name === path.basename(RELOAD_REQUEST)) { checkReloadRequest(); setTimeout(maybeReload, 1000); }
      else if (name === path.basename(WIDTH_TARGET)) setTimeout(() => matchWidth(true), 100);
    });
    context.subscriptions.push({ dispose: () => watcher.close() });
  } catch {}

  for (const dir of [store.WINDOWS, store.SESSIONS]) {
    try {
      const watcher = fs.watch(dir, scheduleRefresh);
      context.subscriptions.push({ dispose: () => watcher.close() });
    } catch {}
  }

  heartbeat();
  refresh();
  // Demo recordings start with the panel showing in every window.
  // (delayed so it lands after VS Code restores the window's last view).
  if (process.env.VS_TRACKER_DEMO) setTimeout(demoLayout, 4000);
  const beat = setInterval(heartbeat, store.HEARTBEAT_MS);
  docs.maybeScan(context.extensionPath);
  const tick = setInterval(() => { refresh(); docs.maybeScan(context.extensionPath); maybeReload(); }, 5_000); // ages, stale windows, documents
  context.subscriptions.push(
    { dispose: () => { clearInterval(beat); clearInterval(tick); clearTimeout(timer); } },
    vscode.workspace.onDidChangeWorkspaceFolders(heartbeat),
    vscode.window.onDidChangeWindowState((s) => { if (!s.focused) matchWidth(false); if (s.focused) { refresh(); if (process.env.VS_TRACKER_DEMO) demoView(); } }),

    vscode.commands.registerCommand('vsTracker.focus', async (id) => {
      const w = windows.find((x) => x.id === id);
      store.log(`click ${id} found=${!!w} self=${id === selfId}`);
      if (w && w.id === selfId) return focusClaude();
      if (!w) return;
      try {
        await goTo(w);
      } catch (e) {
        store.log(`focus failed: ${e.stack || e}`);
        vscode.window.showErrorMessage(`Window Tracker could not switch to ${w.name}: ${e.message}`);
      }
    }),
    vscode.commands.registerCommand('vsTracker.focusNext', () => {
      const w = others().find((x) => STATES[x.state].waiting);
      if (w) goTo(w);
    }),
    vscode.commands.registerCommand('vsTracker.refresh', () => { heartbeat(); refresh(); }),
    vscode.commands.registerCommand('vsTracker.tile', () => arrange('tile')),
    vscode.commands.registerCommand('vsTracker.stack', () => arrange('stack')),
    vscode.commands.registerCommand('vsTracker.toggleLayout', () =>
      arrange(context.globalState.get('vsTracker.layout') === 'tile' ? 'stack' : 'tile')),
    vscode.commands.registerCommand('vsTracker.reloadAll', async () => {
      const busy = windows.filter((w) => BUSY.has(w.state)).map((w) => w.name);
      const msg = busy.length
        ? `Reload all ${windows.length} VS Code windows? Idle ones reload now; ${busy.join(', ')} will reload when Claude finishes.`
        : `Reload all ${windows.length} VS Code windows now?`;
      if (await vscode.window.showWarningMessage(msg, { modal: true }, 'Reload') !== 'Reload') return;
      try { fs.writeFileSync(RELOAD_REQUEST, JSON.stringify({ ts: Date.now(), from: selfId })); } catch (e) {
        return vscode.window.showErrorMessage(`Window Tracker could not ask the windows to reload: ${e.message}`);
      }
      checkReloadRequest(); // fs.watch can miss our own write
    }),
    vscode.commands.registerCommand('vsTracker.enablePhone', () => {
      try {
        hooks.setPhone(true);
        vscode.window.showInformationMessage('New Claude sessions in every window will now show on your phone (Claude app, Code tab). For chats already open, type /rc or reload the window.');
      } catch (e) {
        vscode.window.showErrorMessage(`Window Tracker could not update ${hooks.SETTINGS}: ${e.message}`);
      }
    }),
    vscode.commands.registerCommand('vsTracker.installHooks', () => {
      try {
        hooks.install(context.extensionPath);
        vscode.window.showInformationMessage('Window Tracker hooks added to ~/.claude/settings.json (backup saved next to it). New Claude sessions will report their status.');
      } catch (e) {
        vscode.window.showErrorMessage(`Window Tracker could not update ${hooks.SETTINGS}: ${e.message}`);
      }
    }),
    vscode.commands.registerCommand('vsTracker.uninstallHooks', () => {
      try {
        hooks.uninstall();
        vscode.window.showInformationMessage('Window Tracker hooks removed from ~/.claude/settings.json.');
      } catch (e) {
        vscode.window.showErrorMessage(`Window Tracker could not update ${hooks.SETTINGS}: ${e.message}`);
      }
    }),
  );

  if (!hooks.installed()) {
    vscode.window.showInformationMessage(
      'Window Tracker needs Claude Code hooks to see session status. Add them to ~/.claude/settings.json?',
      'Install hooks').then((pick) => {
      if (pick) vscode.commands.executeCommand('vsTracker.installHooks');
    });
  }

  // Offer once to put every Claude session on the phone, unless it is already on.
  if (hooks.installed() && !hooks.phoneOn() && !context.globalState.get('vsTracker.phoneAsked')) {
    context.globalState.update('vsTracker.phoneAsked', true);
    vscode.window.showInformationMessage(
      'Show every Claude session on your phone? Questions and finished work will ping the Claude app, and you can answer from there.',
      'Turn on', 'Not now').then((pick) => {
      if (pick === 'Turn on') vscode.commands.executeCommand('vsTracker.enablePhone');
    });
  }

  context.subscriptions.push({ dispose: () => store.removeWindow(selfId) });
}

// Demo recordings: the choreographer writes 'explorer' or 'tracker' to <state>/demo-view,
// and a window shows that side bar view whenever it comes to the front.
function demoView() {
  let view = 'tracker';
  try { view = fs.readFileSync(path.join(store.ROOT, 'demo-view'), 'utf8').trim(); } catch {}
  vscode.commands.executeCommand(view === 'explorer' ? 'workbench.view.explorer' : 'workbench.view.extension.vsTracker');
}

// Recording layout: no secondary side bar, the panel showing, and a wider side bar.
// With the editor focused, decreaseViewWidth shrinks the editor, so the side bar grows.
async function demoLayout() {
  const run = (c) => vscode.commands.executeCommand(c).then(undefined, () => {});
  await run('workbench.action.closeAuxiliaryBar');
  await run('workbench.view.extension.vsTracker');
  await run('workbench.action.focusActiveEditorGroup');
  const steps = Number(process.env.VS_TRACKER_DEMO_WIDEN || 3);
  for (let i = 0; i < steps; i++) await run('workbench.action.decreaseViewWidth');
}

function deactivate() {}

module.exports = { activate, deactivate };
