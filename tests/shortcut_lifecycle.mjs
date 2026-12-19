import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { parseEntries } from "../script/contents/code/entries.mjs";

const root = path.resolve(process.argv[2] ?? new URL("..", import.meta.url).pathname);
const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
const mainJs = read("script/contents/code/main.js");
// Older trees keep these functions in main.qml.
const mainQml = fs.existsSync(path.join(root, "script/contents/ui/Kwake.qml"))
    ? read("script/contents/ui/Kwake.qml")
    : read("script/contents/ui/main.qml");
const kcmCpp = read("kcm/src/kcm.cpp");
const entriesPath = path.join(root, "script/contents/code/entries.mjs");
const Entries = fs.existsSync(entriesPath) ? await import(entriesPath) : undefined;

// How KwakeKCM::save() hands an edited shortcut to kglobalaccel. Older trees
// unregister it instead of setting its keys.
const kcmWrite = [
    { pattern: /sessionBus\(\)\.call\(setKeys, QDBus::Block/, op: "setKeys", blocks: true },
    { pattern: /sessionBus\(\)\.call\(unregister, QDBus::Block/, op: "unregister", blocks: true },
    { pattern: /sessionBus\(\)\.send\(unregister\)/, op: "unregister", blocks: false },
].find((write) => write.pattern.test(kcmCpp));
if (!kcmWrite) {
    throw new Error("kcm.cpp no longer writes to kglobalaccel in a way this model knows; update kcmStep() here");
}

// Whether save() first takes the keys away from every row that loses them.
const kcmReleases = /updates\.append\(\{it\.key\(\), QString\(\)\}\)/.test(kcmCpp);

function qmlFunction(name) {
    const start = mainQml.indexOf(`function ${name}(`);
    if (start < 0) return "";
    let depth = 0;
    for (let i = mainQml.indexOf("{", start); i < mainQml.length; ++i) {
        if (mainQml[i] === "{") depth++;
        if (mainQml[i] === "}" && --depth === 0) return mainQml.slice(start, i + 1);
    }
    throw new Error(`unbalanced braces in the QML host ${name}()`);
}
const hostSource = ["registerShortcut", "destroyShortcut", "callDBus"].map(qmlFunction).join("\n");

const signal = () => {
    const callbacks = [];
    return {
        connect(f) { callbacks.push(f); },
        disconnect(f) { const i = callbacks.indexOf(f); if (i >= 0) callbacks.splice(i, 1); },
        emit(...args) { callbacks.slice().forEach((f) => f(...args)); },
    };
};

function run(scenario, choices) {
    const trace = [];
    // The bus daemon delivers to each destination in the order it received
    // the messages, so each destination reads one queue. KWin's own posted
    // events form another queue that it interleaves with D-Bus freely.
    const kwinPosted = [];
    const kwinBus = [];
    const daemonBus = [];
    const daemon = new Map(scenario.saved);
    const handlers = [];
    let configFile = scenario.initial;
    let kwinConfig = configFile;
    const kcm = { save: 0, writes: null, waiting: false };

    const post = (label, fn) => kwinPosted.push({ label, fn });
    const Qt = { callLater: (fn) => post("Qt.callLater callback", fn) };
    const shortcutComponent = {
        createObject(_parent, props) {
            const handler = {
                id: props.name, keys: props.sequence, alive: true,
                activated: signal(),
                Component: { destruction: signal() },
                destroy() {
                    post(`deferred delete of handler ${handler.id} (${handler.keys})`, () => {
                        handler.Component.destruction.emit();
                        handler.alive = false;
                        daemonBus.push({ op: "setInactive", id: handler.id, from: "kwin" });
                    });
                },
            };
            handlers.push(handler);
            daemonBus.push({ op: "register", id: handler.id, keys: handler.keys, from: "kwin" });
            return handler;
        },
    };
    const dbusComponent = {
        createObject(_parent, props) {
            const call = { finished: signal(), failed: signal(), destroy() {} };
            call.call = () => daemonBus.push({
                op: props.method, id: props.arguments[1], from: "kwin", reply: (value) => call.finished.emit([value]),
            });
            return call;
        },
    };
    const qml = new Function("root", "shortcutComponent", "dbusComponent", "Qt",
        `${hostSource}\nreturn { registerShortcut, destroyShortcut: typeof destroyShortcut === "function" ? destroyShortcut : undefined, callDBus };`);
    const script = vm.runInNewContext(`${mainJs}\n({ start, stop });`, {});
    const options = { configChanged: signal() };
    const host = Object.assign({}, qml(null, shortcutComponent, dbusComponent, Qt), {
        entries: Entries,
        workspace: { stackingOrder: [], activeWindow: null, windowAdded: signal(), windowRemoved: signal() },
        options,
        readConfig: (_key, fallback) => kwinConfig || fallback,
        logMessage: () => {},
    });
    script.start(host);

    // Up to Plasma 6.6, kglobalaccel leaves out a key that another shortcut
    // holds, also an inactive one, and saves the shortcut without it.
    const freeKeys = (id, keys) => [...daemon].some(([other, b]) => other !== id && b.keys === keys) ? "" : keys;

    const daemonStep = (message) => {
        const binding = daemon.get(message.id);
        if (message.op === "register") {
            // A saved binding wins over the keys an action registers with.
            daemon.set(message.id, { keys: binding ? binding.keys : freeKeys(message.id, message.keys), active: true });
        } else if (message.op === "setInactive") {
            if (binding) daemon.set(message.id, { keys: binding.keys, active: false });
        } else if (message.op === "setKeys") {
            // setForeignShortcutKeys changes only a shortcut kglobalaccel has.
            if (binding) daemon.set(message.id, { keys: freeKeys(message.id, message.keys), active: binding.active });
        } else if (message.op === "unregister") {
            daemon.delete(message.id);
        } else if (message.op === "shortcutNames") {
            // QML passes a D-Bus string list as a sequence object, which Array.isArray rejects.
            const ids = [...daemon.keys()];
            const names = Object.assign(Object.create(Array.prototype), ids, { length: ids.length });
            kwinBus.push({ label: "shortcutNames reply", fn: () => message.reply(names) });
            return;
        }
        if (!message.reply) return;
        if (message.from === "kcm") message.reply();
        else kwinBus.push({ label: `${message.op}(${message.id}) reply`, fn: () => message.reply(true) });
    };

    const actions = () => {
        const enabled = [];
        if (kwinPosted.length) enabled.push("kwin posted");
        if (kwinBus.length) enabled.push("kwin bus");
        if (daemonBus.length) enabled.push("daemon");
        if (!kcm.waiting && kcm.save < scenario.saves.length) enabled.push("kcm");
        return enabled;
    };

    const kcmStep = () => {
        if (kcm.writes === null) {
            const shortcuts = (text) => new Map(parseEntries(text).entries.map((e) => [e.id, e.shortcut]));
            const before = shortcuts(configFile);
            const after = shortcuts(scenario.saves[kcm.save]);
            configFile = scenario.saves[kcm.save];
            const edited = kcmWrite.op === "setKeys"
                ? [...after].filter(([id, keys]) => before.get(id) !== keys)
                : [...before].filter(([id, keys]) => after.get(id) !== keys);
            const released = kcmReleases ? [...before].filter(([id, keys]) => after.get(id) !== keys) : [];
            kcm.writes = [
                ...released.map(([id]) => ({ op: kcmWrite.op, id, keys: "" })),
                ...edited.map(([id, keys]) => ({ op: kcmWrite.op, id, keys: kcmWrite.op === "setKeys" ? keys : undefined })),
            ];
            if (scenario.byHand) kcm.writes = [];
            trace.push(`  KCM writes kwinrc: ${JSON.stringify(configFile)}`);
        }
        if (kcmWrite.blocks && kcm.writes.length) {
            const write = kcm.writes.shift();
            kcm.waiting = true;
            daemonBus.push(Object.assign({ from: "kcm", reply: () => { kcm.waiting = false; } }, write));
            trace.push(`  KCM calls ${write.op}(${write.id}, ${write.keys}) and waits`);
            return;
        }
        for (const write of kcm.writes) {
            daemonBus.push(Object.assign({ from: "kcm" }, write));
            trace.push(`  KCM sends ${write.op}(${write.id})`);
        }
        kwinBus.push({ label: "reconfigure from the KCM", fn: () => { kwinConfig = configFile; options.configChanged.emit(); } });
        trace.push("  KCM sends reconfigure");
        kcm.save++;
        kcm.writes = null;
    };

    const kwinTasks = [];
    for (const choice of choices) {
        if (choice === "kcm") {
            kcmStep();
        } else if (choice === "daemon") {
            const message = daemonBus.shift();
            trace.push(`  kglobalaccel handles ${message.op}(${message.id ?? ""}${message.keys ? ", " + message.keys : ""}) from ${message.from}`);
            daemonStep(message);
        } else {
            const task = (choice === "kwin posted" ? kwinPosted : kwinBus).shift();
            kwinTasks.push(task.label);
            trace.push(`  KWin runs ${task.label}`);
            task.fn();
        }
    }

    const describe = (m) => `${m.from}:${m.op}:${m.id ?? ""}:${m.keys ?? ""}`;
    const key = JSON.stringify([
        kwinTasks, [...daemon], kcm, configFile,
        kwinPosted.map((t) => t.label), kwinBus.map((t) => t.label), daemonBus.map(describe),
    ]);
    return { enabled: actions(), key, trace, daemon, handlers, kwinConfig };
}

function violations(state, scenario) {
    const found = [];
    const final = parseEntries(scenario.saves[scenario.saves.length - 1] ?? scenario.initial).entries;
    for (const entry of final) {
        const binding = state.daemon.get(entry.id);
        if (!binding) found.push(`${entry.id} has no binding in kglobalaccel`);
        else if (binding.keys !== entry.shortcut) found.push(`${entry.id} is bound to ${binding.keys}, not ${entry.shortcut}`);
        else if (!binding.active) found.push(`${entry.id} is bound to ${binding.keys} but inactive, so the key does nothing`);
        const live = state.handlers.filter((h) => h.alive && h.id === entry.id).length;
        if (live !== 1) found.push(`${entry.id} has ${live} live handlers, so one key press toggles ${live} times`);
    }
    const ids = new Set(final.map((e) => e.id));
    for (const id of state.daemon.keys()) {
        if (!ids.has(id)) found.push(`${id} is still bound after its row was removed`);
    }
    for (const handler of state.handlers) {
        if (handler.alive && !ids.has(handler.id)) found.push(`handler ${handler.id} outlives its row`);
    }
    return found;
}

function explore(scenario) {
    const seen = new Set();
    const found = new Map();
    let finals = 0;
    const queue = [[]];
    while (queue.length) {
        const choices = queue.shift();
        const state = run(scenario, choices);
        if (seen.has(state.key)) continue;
        seen.add(state.key);
        if (!state.enabled.length) {
            finals++;
            for (const violation of violations(state, scenario)) {
                if (!found.has(violation)) found.set(violation, state.trace);
            }
            continue;
        }
        for (const action of state.enabled) queue.push([...choices, action]);
    }
    return { states: seen.size, finals, found };
}

const SCENARIOS = [
    {
        name: "change one shortcut and remove a row",
        saved: [["kwake_A", { keys: "Meta+1", active: false }], ["kwake_B", { keys: "Meta+2", active: false }]],
        initial: "A | a | | Meta+1\nB | b | | Meta+2",
        saves: ["A | a | | Meta+3"],
    },
    {
        name: "add a row",
        saved: [["kwake_A", { keys: "Meta+1", active: false }]],
        initial: "A | a | | Meta+1",
        saves: ["A | a | | Meta+1\nB | b | | Meta+2"],
    },
    {
        name: "two saves in a row",
        saved: [["kwake_A", { keys: "Meta+1", active: false }]],
        initial: "A | a | | Meta+1",
        saves: ["A | a | | Meta+2", "A | a | | Meta+3"],
    },
    {
        name: "remove a row and add it back",
        saved: [["kwake_A", { keys: "Meta+1", active: false }]],
        initial: "A | a | | Meta+1",
        saves: ["", "A | a | | Meta+1"],
    },
    {
        name: "change a shortcut and change it back",
        saved: [["kwake_A", { keys: "Meta+1", active: false }]],
        initial: "A | a | | Meta+1",
        saves: ["A | a | | Meta+2", "A | a | | Meta+1"],
    },
    {
        name: "rename a row",
        saved: [["kwake_A", { keys: "Meta+1", active: false }]],
        initial: "A | a | | Meta+1",
        saves: ["B | a | | Meta+1"],
    },
    {
        name: "rename a row and rename it back",
        saved: [["kwake_A", { keys: "Meta+1", active: false }]],
        initial: "A | a | | Meta+1",
        saves: ["B | a | | Meta+1", "A | a | | Meta+1"],
    },
    {
        name: "rename a row in kwinrc, without the settings page",
        saved: [["kwake_A", { keys: "Meta+1", active: false }]],
        initial: "A | a | | Meta+1",
        saves: ["B | a | | Meta+1"],
        byHand: true,
    },
    {
        name: "rename a row in kwinrc while Kwake is disabled",
        saved: [["kwake_A", { keys: "Meta+1", active: false }]],
        initial: "B | a | | Meta+1",
        saves: [],
    },
    {
        name: "swap the shortcuts of two rows",
        saved: [["kwake_A", { keys: "Meta+1", active: false }], ["kwake_B", { keys: "Meta+2", active: false }]],
        initial: "A | a | | Meta+1\nB | b | | Meta+2",
        saves: ["A | a | | Meta+2\nB | b | | Meta+1"],
    },
    {
        name: "give a row the key that another row gives up",
        saved: [["kwake_A", { keys: "Meta+1", active: false }], ["kwake_B", { keys: "Meta+2", active: false }]],
        initial: "A | a | | Meta+1\nB | b | | Meta+2",
        saves: ["A | a | | Meta+2\nB | b | | Meta+3"],
    },
    {
        name: "remove a row and give its key to another",
        saved: [["kwake_A", { keys: "Meta+1", active: false }], ["kwake_B", { keys: "Meta+2", active: false }]],
        initial: "A | a | | Meta+1\nB | b | | Meta+2",
        saves: ["B | b | | Meta+1"],
    },
];

const KNOWN = {};

let failed = false;
for (const scenario of SCENARIOS) {
    const { states, finals, found } = explore(scenario);
    const known = KNOWN[scenario.name] ?? [];
    for (const [violation, trace] of found) {
        if (known.includes(violation)) {
            console.log(`known ${scenario.name}: ${violation}`);
            continue;
        }
        failed = true;
        console.log(`FAIL ${scenario.name}: ${violation}`);
        console.log(`  starting from ${JSON.stringify(scenario.initial)}, after start():`);
        console.log(trace.join("\n"));
    }
    for (const violation of known) {
        if (found.has(violation)) continue;
        failed = true;
        console.log(`FAIL ${scenario.name}: known violation no longer happens, delete it from KNOWN: ${violation}`);
    }
    if (!found.size) console.log(`ok   ${scenario.name}: ${states} states, ${finals} end states`);
}
if (failed) process.exit(1);
