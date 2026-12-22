const KGA_SERVICE = "org.kde.kglobalaccel";
let Entries;
let workspace;
let options;
let readConfig;
let registerShortcut;
let destroyShortcut;
let callDBus;
let log;

let started = false;
let stopped = false;
let entries = Object.create(null);
// Indexed loops over these rows avoid QV4's per-iteration allocations on shortcuts and window signals.
let rows = [];
let choosing = [];
let registered = Object.create(null);
let handlers = Object.create(null);
let pending = Object.create(null);
let dying = Object.create(null);
// Windows this script took off the taskbar. Only these get skipTaskbar back: Plasma panels and docks set it themselves.
let hidden = new Set();
// The desktops and activities that windows had before this script put them on all.
let pinned = new Map();
let watched = new Map();

function readEntries() {
    const byId = Object.create(null);
    rows = Entries.parseEntries(readConfig("Entries", "").toString()).entries;
    for (let i = 0; i < rows.length; ++i) {
        const entry = rows[i];
        entry.resourceClassLower = entry.resourceClass.toLowerCase();
        entry.captionLower = entry.caption.toLowerCase();
        const old = entries[entry.id];
        if (old && old.resourceClass === entry.resourceClass && old.caption === entry.caption) {
            entry.window = old.window;
        }
        byId[entry.id] = entry;
    }
    entries = byId;
    // Rows with a title filter choose first, so a general row doesn't take the window they need.
    choosing = rows.filter((entry) => entry.captionLower).concat(rows.filter((entry) => !entry.captionLower));
}

function unregisterShortcut(id) {
    callDBus(KGA_SERVICE, "/kglobalaccel", "org.kde.KGlobalAccel", "unregister", "kwin", id);
}

function afterHandlerGone(id, done) {
    const handler = handlers[id];
    delete handlers[id];
    if (handler) {
        dying[id] = [done];
        destroyShortcut(handler, () => {
            // stop() can run before KWin deletes the handler.
            if (stopped) return;
            const waiting = dying[id];
            delete dying[id];
            waiting.forEach((f) => f());
        });
    } else if (dying[id]) {
        dying[id].push(done);
    } else {
        done();
    }
}

function isManageableWindow(win) {
    return Boolean(win && !win.deleted && (win.normalWindow || win.dialog));
}

// On Wayland, KWin gives a dialog the normal window type, so a parent also marks one.
function isMainWindow(win) {
    return win.normalWindow && !win.transient;
}

function findWindow(entry, windows, claimed) {
    let matches = windows.filter((win) => {
        if (win.resourceClass.toLowerCase() !== entry.resourceClassLower) return false;
        if (!win.normalWindow && !win.dialog) return false;
        return !entry.captionLower || win.caption.toLowerCase().includes(entry.captionLower);
    });
    // A row that has a window gives it up only for a main window that no other row has.
    if (entry.window) matches = matches.filter((win) => isMainWindow(win) && !claimed.has(win));
    if (!matches.length) return;
    const main = matches.filter(isMainWindow);
    const byType = main.length ? main : matches;
    const minimizable = byType.filter((win) => win.minimizable !== false);
    const preferred = minimizable.length ? minimizable : byType;
    const unclaimed = preferred.filter((win) => !claimed.has(win));
    const pool = unclaimed.length ? unclaimed : preferred;
    const chosen = pool.find((win) => win === workspace.activeWindow) || pool[pool.length - 1];
    entry.window = chosen;
    entry.settled = isMainWindow(chosen) && !claimed.has(chosen);
    claimed.add(chosen);
}

function watchWindow(win) {
    if (stopped || !isManageableWindow(win) || watched.has(win)) return;
    const onCaption = () => checkUnsettled(win, true);
    const onClass = () => {
        releaseChangedClass(win);
        checkUnsettled(win, false);
    };
    win.captionChanged.connect(onCaption);
    win.windowClassChanged.connect(onClass);
    watched.set(win, { onCaption, onClass });
}

// LibreOffice, for one, changes a window's class with the document that it shows.
function releaseChangedClass(win) {
    let released = false;
    for (let i = 0; i < rows.length; ++i) {
        const entry = rows[i];
        if (entry.window === win && win.resourceClass.toLowerCase() !== entry.resourceClassLower) {
            entry.window = undefined;
            released = true;
        }
    }
    if (released) refreshTaskbarState();
}

function unwatchWindow(win) {
    const listeners = watched.get(win);
    if (!listeners) return;
    win.captionChanged.disconnect(listeners.onCaption);
    win.windowClassChanged.disconnect(listeners.onClass);
    watched.delete(win);
}

function forgetWindow(win) {
    unwatchWindow(win);
    hidden.delete(win);
    pinned.delete(win);
    // KWin also reports every closed tooltip and menu. Only a row that loses its window needs another one.
    for (let i = 0; i < rows.length; ++i) {
        if (rows[i].window === win) {
            refreshTaskbarState(win);
            return;
        }
    }
}

function refreshTaskbarState(removed) {
    if (stopped) return;
    const windows = workspace.stackingOrder.filter((win) => win !== removed && !win.deleted);
    const liveWindows = new Set(windows);
    const claimed = new Set();
    const unsettled = [];
    for (let i = 0; i < choosing.length; ++i) {
        const entry = choosing[i];
        if (!liveWindows.has(entry.window)) entry.window = undefined;
        entry.settled = Boolean(entry.window && isMainWindow(entry.window) && !claimed.has(entry.window));
        if (entry.window) claimed.add(entry.window);
        if (!entry.settled) unsettled.push(entry);
    }
    for (let i = 0; i < unsettled.length; ++i) {
        findWindow(unsettled[i], windows, claimed);
    }

    const managed = new Set();
    const taskbarWindows = new Set();
    for (let i = 0; i < rows.length; ++i) {
        const entry = rows[i];
        const win = entry.window;
        if (!win) continue;
        managed.add(win);
        keepOnAllWorkspaces(win);
        if (entry.shortcut) taskbarWindows.add(win);
    }

    // Qt 6.8 skips the next Set element when the current one is deleted.
    for (const win of Array.from(hidden)) {
        if (!taskbarWindows.has(win)) {
            if (liveWindows.has(win)) win.skipTaskbar = false;
            hidden.delete(win);
        }
    }
    taskbarWindows.forEach(hideFromTaskbar);
    for (const win of Array.from(pinned.keys())) {
        if (!managed.has(win)) restoreWorkspaces(win);
    }
}

function keepOnAllWorkspaces(win) {
    // Empty lists mean all desktops / all activities in KWin.
    const desktops = win.desktops;
    if (desktops && desktops.length) {
        rememberWorkspaces(win, "desktops", desktops);
        win.desktops = [];
    }
    const activities = win.activities;
    if (activities && activities.length) {
        rememberWorkspaces(win, "activities", activities);
        win.activities = [];
    }
}

function rememberWorkspaces(win, kind, value) {
    if (!pinned.has(win)) pinned.set(win, {});
    const original = pinned.get(win);
    if (!original[kind]) original[kind] = Array.from(value);
}

function restoreWorkspaces(win) {
    const original = pinned.get(win);
    pinned.delete(win);
    if (win.deleted) return;
    // The window in use stays in front of the user, also while an update reloads the script.
    // An empty list would keep a window whose own desktops are gone on all of them.
    const active = win === workspace.activeWindow;
    if (original.desktops) {
        const left = original.desktops.filter((desktop) => workspace.desktops.includes(desktop));
        win.desktops = active || !left.length ? [workspace.currentDesktop] : left;
    }
    if (original.activities) {
        const left = original.activities.filter((activity) => workspace.activities.includes(activity));
        win.activities = active || !left.length ? [workspace.currentActivity] : left;
    }
}

function hideFromTaskbar(win) {
    if (!win.skipTaskbar) {
        hidden.add(win);
        win.skipTaskbar = true;
    }
}

function checkUnsettled(win, captionChanged) {
    if (stopped || !isManageableWindow(win)) return;
    let winClassLower;
    let winCaptionLower;
    for (let i = 0; i < rows.length; ++i) {
        const entry = rows[i];
        if (entry.settled || entry.window === win || (captionChanged && !entry.captionLower)) continue;
        if (winClassLower === undefined) winClassLower = win.resourceClass.toLowerCase();
        if (winClassLower !== entry.resourceClassLower) continue;
        if (captionChanged) {
            if (winCaptionLower === undefined) winCaptionLower = win.caption.toLowerCase();
            if (!winCaptionLower.includes(entry.captionLower)) continue;
        }
        refreshTaskbarState();
        return;
    }
}

function windowAdded(win) {
    watchWindow(win);
    checkUnsettled(win, false);
}

// Whether win is owner, or a dialog of it at any depth.
function belongsTo(win, owner) {
    while (win && win !== owner) win = win.transientFor;
    return Boolean(win);
}

// KWin minimises a window's dialogs with it, except modal ones. They come back with the window.
function minimizeWithDialogs(win, modals) {
    win.minimized = true;
    for (let i = 0; i < modals.length; ++i) {
        if (belongsTo(modals[i], win)) modals[i].minimized = true;
    }
}

function toggleWindow(id) {
    if (stopped) return;
    const entry = entries[id];
    if (!entry) return;

    // Add, remove, class and caption signals keep selections current. Retry
    // missing targets and handle deletions pending their removal signal.
    if (!entry.window) {
        refreshTaskbarState();
    } else {
        for (let i = 0; i < rows.length; ++i) {
            const row = rows[i];
            const win = row.window;
            if (!win) continue;
            if (win.deleted) {
                refreshTaskbarState();
                break;
            }
            keepOnAllWorkspaces(win);
            if (row.shortcut) hideFromTaskbar(win);
        }
    }
    const target = entry.window;
    if (!target) return;

    // Activate before minimising others when switching. When hiding, minimise
    // the focused window last so KWin returns focus outside the managed list.
    const focused = belongsTo(workspace.activeWindow, target);
    const modals = workspace.stackingOrder.filter((win) => win.modal && !win.deleted);
    if (!focused) {
        target.minimized = false;
        workspace.activeWindow = target;
    }
    for (let i = 0; i < rows.length; ++i) {
        const win = rows[i].window;
        if (!win || win === target) continue;
        // Minimising the window that a dialog belongs to would hide the dialog too.
        if (focused || !belongsTo(target, win)) minimizeWithDialogs(win, modals);
    }
    if (focused) minimizeWithDialogs(target, modals);
}

function applyConfig() {
    if (stopped) return;
    readEntries();

    for (const id in registered) {
        if (!entries[id]) {
            log(`Kwake: dropping shortcut ${id}`);
            // Cancels a registration that still waits for the old handler.
            pending[id] = (pending[id] || 0) + 1;
            delete registered[id];
            // Before the rows below register: up to Plasma 6.6, kglobalaccel drops a key that another shortcut holds.
            unregisterShortcut(id);
            afterHandlerGone(id, () => {});
        }
    }

    for (let i = 0; i < rows.length; ++i) {
        const entry = rows[i];
        const id = entry.id;
        const shortcut = entry.shortcut;
        const label = `Toggle ${entry.name}`;
        const prev = registered[id];
        if (prev && prev.shortcut === shortcut && prev.name === entry.name) continue;

        if (prev === undefined && !handlers[id] && !pending[id]) {
            handlers[id] = registerShortcut(id, label, shortcut, () => toggleWindow(id));
            registered[id] = { shortcut, name: entry.name };
            continue;
        }

        const gen = (pending[id] = (pending[id] || 0) + 1);
        registered[id] = { shortcut, name: entry.name };
        afterHandlerGone(id, () => {
            if (stopped || pending[id] !== gen) return;
            handlers[id] = registerShortcut(id, label, shortcut, () => toggleWindow(id));
        });
    }

    refreshTaskbarState();
    log(`Kwake: ${rows.length} applications configured`);
}

function stop() {
    if (stopped) return;
    stopped = true;
    if (!started) return;
    started = false;
    // KWin shares the QML engine, so these signal callbacks outlive the root object.
    options.configChanged.disconnect(applyConfig);
    workspace.windowAdded.disconnect(windowAdded);
    workspace.windowRemoved.disconnect(forgetWindow);
    for (const win of Array.from(watched.keys())) {
        unwatchWindow(win);
    }
    for (const win of hidden) {
        if (win && !win.deleted) win.skipTaskbar = false;
    }
    hidden = new Set();
    Array.from(pinned.keys()).forEach(restoreWorkspaces);
    entries = Object.create(null);
    rows = [];
    choosing = [];
    registered = Object.create(null);
    handlers = Object.create(null);
    pending = Object.create(null);
    dying = Object.create(null);
}

function start(host) {
    stopped = false;
    Entries = host.entries;
    workspace = host.workspace;
    options = host.options;
    readConfig = host.readConfig;
    registerShortcut = host.registerShortcut;
    destroyShortcut = host.destroyShortcut;
    callDBus = host.callDBus;
    log = host.logMessage;

    callDBus(KGA_SERVICE, "/component/kwin", "org.kde.kglobalaccel.Component", "shortcutNames", begin);
}

// Runs once kglobalaccel has listed its shortcuts, or without a list if it cannot.
function begin(names) {
    if (stopped) return;
    started = true;

    // Before any row registers: up to Plasma 6.6, kglobalaccel drops a key that another shortcut holds.
    readEntries();
    // names is a QML sequence, for which Array.isArray is false.
    Array.from(names || []).forEach((name) => {
        if (name.startsWith(Entries.SHORTCUT_PREFIX) && !entries[name]) {
            log(`Kwake: dropping orphaned shortcut ${name}`);
            unregisterShortcut(name);
        }
    });
    applyConfig();
    workspace.stackingOrder.forEach(watchWindow);
    // KWin doesn't reload a script on reconfigure, but configChanged fires and readConfig then returns the saved
    // values, so settings apply on save.
    options.configChanged.connect(applyConfig);
    workspace.windowAdded.connect(windowAdded);
    workspace.windowRemoved.connect(forgetWindow);
}
