const KGA_SERVICE = "org.kde.kglobalaccel";
let Entries;
let workspace;
let options;
let readConfig;
let registerShortcut;
let destroyShortcut;
let callDBus;
let log;

let stopped = false;
let entries = Object.create(null);
let rows = [];
let registered = Object.create(null);
let handlers = Object.create(null);
let pending = Object.create(null);
let dying = Object.create(null);
// Windows this script took off the taskbar. Only these get skipTaskbar back: Plasma panels and docks set it themselves.
let hidden = new Set();
let watched = new Map();

function readEntries() {
    const byId = Object.create(null);
    rows = Entries.parseEntries(readConfig("Entries", "").toString()).entries;
    for (const entry of rows) {
        entry.resourceClassLower = entry.resourceClass.toLowerCase();
        entry.captionLower = entry.caption.toLowerCase();
        const old = entries[entry.id];
        if (old && old.resourceClass === entry.resourceClass && old.caption === entry.caption) {
            entry.window = old.window;
        }
        byId[entry.id] = entry;
    }
    return byId;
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

function findWindow(entry, windows, claimed) {
    const matches = windows.filter((win) => {
        if (win.resourceClass.toLowerCase() !== entry.resourceClassLower) return false;
        if (!win.normalWindow && !win.dialog) return false;
        return !entry.captionLower || win.caption.toLowerCase().includes(entry.captionLower);
    });
    if (!matches.length) {
        entry.window = undefined;
        return undefined;
    }
    const normal = matches.filter((win) => win.normalWindow);
    const byType = normal.length ? normal : matches;
    const minimizable = byType.filter((win) => win.minimizable !== false);
    const preferred = minimizable.length ? minimizable : byType;
    const unclaimed = claimed
        ? preferred.filter((win) => !claimed.has(win))
        : preferred;
    const pool = unclaimed.length ? unclaimed : preferred;
    const target = pool.find((win) => win === workspace.activeWindow) || pool[pool.length - 1];
    if (target) {
        entry.window = target;
        if (claimed) claimed.add(target);
    } else {
        entry.window = undefined;
    }
}

function watchWindow(win) {
    if (stopped || !isManageableWindow(win) || watched.has(win)) return;
    const onCaption = () => windowCaptionChanged(win);
    const onClass = () => windowClassChanged(win);
    win.captionChanged.connect(onCaption);
    win.windowClassChanged.connect(onClass);
    watched.set(win, { onCaption, onClass });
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
    refreshTaskbarState(win);
}

function refreshTaskbarState(removed) {
    if (stopped) return;
    const windows = workspace.stackingOrder.filter((win) => win !== removed && !win.deleted);
    const liveWindows = new Set(windows);
    const claimed = new Set();
    const unmatched = [];
    for (const entry of rows) {
        const retained = entry.window;
        if (retained && liveWindows.has(retained)) {
            claimed.add(retained);
        } else {
            unmatched.push(entry);
        }
    }
    unmatched.sort((a, b) => (b.captionLower ? 1 : 0) - (a.captionLower ? 1 : 0));
    for (const entry of unmatched) {
        findWindow(entry, windows, claimed);
    }

    const taskbarWindows = new Set();
    for (const entry of rows) {
        const win = entry.window;
        if (!win) continue;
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
}

function keepOnAllWorkspaces(win) {
    // Empty lists mean all desktops / all activities in KWin.
    if (win.desktops && win.desktops.length) win.desktops = [];
    if (win.activities && win.activities.length) win.activities = [];
}

function hideFromTaskbar(win) {
    if (!win.skipTaskbar) {
        hidden.add(win);
        win.skipTaskbar = true;
    }
}

function windowCaptionChanged(win) {
    if (stopped || !isManageableWindow(win)) return;
    let winClassLower = null;
    let winCaptionLower = null;
    for (const entry of rows) {
        if (entry.window) continue;
        if (!entry.captionLower) continue;
        if (winClassLower === null) winClassLower = win.resourceClass.toLowerCase();
        if (winClassLower !== entry.resourceClassLower) continue;
        if (winCaptionLower === null) winCaptionLower = win.caption.toLowerCase();
        if (winCaptionLower.includes(entry.captionLower)) {
            refreshTaskbarState();
            return;
        }
    }
}

function windowClassChanged(win) {
    if (stopped || !isManageableWindow(win)) return;
    let winClassLower = null;
    for (const entry of rows) {
        if (entry.window) continue;
        if (winClassLower === null) winClassLower = win.resourceClass.toLowerCase();
        if (entry.resourceClassLower === winClassLower) {
            refreshTaskbarState();
            return;
        }
    }
}

function windowAdded(win) {
    if (stopped || !isManageableWindow(win)) return;
    watchWindow(win);
    let winClassLower = null;
    for (const entry of rows) {
        if (entry.window) continue;
        if (winClassLower === null) winClassLower = win.resourceClass.toLowerCase();
        if (entry.resourceClassLower === winClassLower) {
            refreshTaskbarState();
            return;
        }
    }
}

function toggleWindow(id) {
    if (stopped) return;
    const entry = entries[id];
    if (!entry) return;

    // Add, remove, class and caption signals keep selections current. Retry
    // missing targets and handle deletions pending their removal signal.
    if (!entry.window || rows.some((row) => row.window && row.window.deleted)) {
        refreshTaskbarState();
    } else {
        for (const row of rows) {
            if (!row.window) continue;
            keepOnAllWorkspaces(row.window);
            if (row.shortcut) hideFromTaskbar(row.window);
        }
    }
    const managed = [];
    for (const row of rows) {
        if (row.window) managed.push(row.window);
    }
    const target = entry.window;
    if (!target) return;

    if (workspace.activeWindow === target) {
        // Minimise other managed windows first so KWin gives focus to the most
        // recently used window outside the list when target minimises.
        managed.forEach((win) => {
            if (win !== target) win.minimized = true;
        });
        target.minimized = true;
    } else {
        // Activate target before minimising other managed windows so KWin does
        // not bounce focus through an unrelated background window in between.
        target.minimized = false;
        workspace.activeWindow = target;
        managed.forEach((win) => {
            if (win !== target) win.minimized = true;
        });
    }
}

function applyConfig() {
    if (stopped) return;
    entries = readEntries();

    for (const id in registered) {
        if (!entries[id]) {
            log(`Kwake: dropping shortcut ${id}`);
            const gen = (pending[id] = (pending[id] || 0) + 1);
            delete registered[id];
            afterHandlerGone(id, () => {
                if (!stopped && pending[id] === gen) {
                    unregisterShortcut(id);
                }
            });
        }
    }

    for (const entry of rows) {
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
    entries = Object.create(null);
    rows = [];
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

    applyConfig();
    workspace.stackingOrder.forEach(watchWindow);
    // KWin doesn't reload a script on reconfigure, but configChanged fires and readConfig then returns the saved
    // values, so settings apply on save.
    options.configChanged.connect(applyConfig);
    workspace.windowAdded.connect(windowAdded);
    workspace.windowRemoved.connect(forgetWindow);

    callDBus(
        KGA_SERVICE,
        "/component/kwin",
        "org.kde.kglobalaccel.Component",
        "shortcutNames",
        (names) => {
            if (stopped || !Array.isArray(names)) return;
            names.forEach((name) => {
                if (name.startsWith(Entries.SHORTCUT_PREFIX) && !entries[name]) {
                    log(`Kwake: dropping orphaned shortcut ${name}`);
                    unregisterShortcut(name);
                }
            });
        }
    );
}
