import assert from "node:assert";
import fs from "node:fs";
import vm from "node:vm";
import * as Entries from "../script/contents/code/entries.mjs";

let current = "start";
const scenario = (name) => { current = name; };
process.on("exit", (code) => { if (code) console.error(`main.js self-check failed in: ${current}`); });

let config = "";
let nextId = 0;
let holdDestroyed = null;
const messages = [];
const signal = () => {
    const callbacks = [];
    return {
        connect(f) { callbacks.push(f); },
        disconnect(f) { const index = callbacks.indexOf(f); assert.ok(index >= 0); callbacks.splice(index, 1); },
        emit(...args) { callbacks.slice().forEach(f => f(...args)); },
    };
};
const configSignal = signal();
const addedSignal = signal();
const removedSignal = signal();
const configChanged = () => configSignal.emit();
const windowAdded = win => addedSignal.emit(win);
const windowRemoved = win => removedSignal.emit(win);
const shortcuts = {};
const win = (resourceClass, caption = "") => ({ resourceClass, caption, internalId: String(nextId++), normalWindow: true, dialog: false, minimizable: true, minimized: false, skipTaskbar: false, desktops: [], activities: [], captionChanged: signal(), windowClassChanged: signal() });
const term = win("com.mitchellh.ghostty");
const chat = win("vesktop");
const panel = Object.assign(win("plasmashell"), { skipTaskbar: true });
let stackingList = [panel, term, chat];
const workspace = {
    get stackingOrder() { return stackingList; },
    set stackingOrder(list) { stackingList = list; },
    activeWindow: null,
    desktops: ["desktop 1", "desktop 2"],
    currentDesktop: "desktop 1",
    activities: ["activity 1", "activity 2"],
    currentActivity: "activity 1",
    windowAdded: addedSignal,
    windowRemoved: removedSignal,
};

const runtime = vm.createContext({});
vm.runInContext(fs.readFileSync(new URL("../script/contents/code/main.js", import.meta.url), "utf8"), runtime);
runtime.start({
    entries: Entries,
    workspace,
    logMessage: message => messages.push(message),
    readConfig: () => config,
    registerShortcut: (id, label, keys, callback) => {
        const handler = { id, label, keys, callback };
        shortcuts[id] = handler;
        return handler;
    },
    destroyShortcut: (_handler, done) => { if (holdDestroyed) holdDestroyed.push(done); else done(); },
    callDBus: (...args) => {
        const callback = typeof args[args.length - 1] === "function" ? args.pop() : null;
        if (callback) callback();
    },
    options: { configChanged: configSignal },
});
const reload = (text) => { config = text; configChanged(); };

reload("Term | com.mitchellh.ghostty |  | Ctrl+`\nChat | vesktop |  | Alt+1");
assert.deepStrictEqual(Object.keys(shortcuts).sort(), ["kwake_Chat", "kwake_Term"]);
assert.ok(term.skipTaskbar && chat.skipTaskbar);

scenario("Toggling raises the target and minimises the other managed window.");
shortcuts.kwake_Term.callback();
assert.strictEqual(workspace.activeWindow, term);
assert.ok(chat.minimized && !term.minimized);
scenario("Toggling the focused target minimises it and every other managed window, so KWin cannot hand focus to one of them.");
chat.minimized = false;
shortcuts.kwake_Term.callback();
assert.ok(term.minimized && chat.minimized);
assert.strictEqual(workspace.activeWindow, term);

scenario("Managed windows are kept on all virtual desktops and all activities.");
term.desktops = ["desktop 2"];
term.activities = ["activity 2"];
workspace.activeWindow = null;
shortcuts.kwake_Term.callback();
assert.deepStrictEqual([...term.desktops], []);
assert.deepStrictEqual([...term.activities], []);
assert.deepStrictEqual(chat.desktops, []);
assert.deepStrictEqual(chat.activities, []);

scenario("A window goes back to its own desktop and activity when its row is removed, or to the current ones if it has focus.");
chat.desktops = ["desktop 2", "removed desktop"];
chat.activities = ["activity 2"];
shortcuts.kwake_Term.callback();
assert.deepStrictEqual([...chat.desktops, ...chat.activities], []);
workspace.activeWindow = term;
reload("");
assert.deepStrictEqual([...chat.desktops, ...chat.activities], ["desktop 2", "activity 2"]);
assert.deepStrictEqual([...term.desktops, ...term.activities], ["desktop 1", "activity 1"]);
chat.desktops = [];
chat.activities = [];
reload("Term | com.mitchellh.ghostty |  | Ctrl+`\nChat | vesktop |  | Alt+1");
reload("Term | com.mitchellh.ghostty |  | Ctrl+`");
assert.deepStrictEqual([...chat.desktops, ...chat.activities], []);
reload("Term | com.mitchellh.ghostty |  | Ctrl+`\nChat | vesktop |  | Alt+1");

scenario("Switching from one focused managed window to another never lets KWin hand focus to a third window on the way.");
const bystander = win("unrelated");
stackingList.push(bystander);
const activations = [];
let active = chat;
Object.defineProperty(workspace, "activeWindow", {
    configurable: true,
    get() { return active; },
    set(w) { active = w; activations.push(w); },
});
for (const w of [term, chat]) {
    let minimized = w.minimized;
    Object.defineProperty(w, "minimized", {
        configurable: true,
        get() { return minimized; },
        set(value) {
            minimized = value;
            if (value && active === w) {
                active = stackingList.filter((x) => x !== w && !x.minimized && !x.skipTaskbar).pop() ?? null;
                activations.push(active);
            }
        },
    });
}
term.minimized = true;
chat.minimized = false;
shortcuts.kwake_Term.callback();
assert.deepStrictEqual(activations.map((w) => w.resourceClass), ["com.mitchellh.ghostty"]);
for (const w of [term, chat]) {
    const minimized = w.minimized;
    delete w.minimized;
    w.minimized = minimized;
}
delete workspace.activeWindow;
workspace.activeWindow = term;
stackingList.splice(stackingList.indexOf(bystander), 1);
chat.minimized = true;
shortcuts.kwake_Term.callback();

scenario("Removing an app gives its window back to the taskbar, without touching windows that skip the taskbar on their own.");
reload("Term | com.mitchellh.ghostty |  | Ctrl+`");
assert.ok(!chat.skipTaskbar && term.skipTaskbar && panel.skipTaskbar);

scenario("A shortcut whose application is not running does nothing and logs nothing.");
reload("Gone | no-such-app |  | ");
const before = messages.length;
shortcuts.kwake_Gone.callback();
assert.strictEqual(messages.length, before);

scenario("A row without a window class is ignored: no shortcut, no hidden windows.");
reload("Incomplete | | | Meta+X");
assert.ok(!term.skipTaskbar && !chat.skipTaskbar);
assert.ok(!shortcuts.kwake_Incomplete);
scenario("The class must match in full, not in part.");
reload("Partial | ghostty | | Meta+X");
assert.ok(!term.skipTaskbar);
scenario("A line starting with # is a row like any other, not a comment.");
reload("#Term | com.mitchellh.ghostty | | Meta+X");
assert.ok(term.skipTaskbar);

scenario("Of several matching windows, a row takes the focused one and leaves the others alone, also when another one has focus later.");
const first = win("example", "Document A");
const second = win("example", "Document B");
workspace.stackingOrder.push(first, second);
windowAdded(first);
windowAdded(second);
workspace.activeWindow = first;
reload("Example | EXAMPLE | Document | Meta+E");
assert.ok(first.skipTaskbar && !second.skipTaskbar);
workspace.activeWindow = second;
workspace.stackingOrder = [panel, term, chat, second, first];
shortcuts.kwake_Example.callback();
assert.strictEqual(workspace.activeWindow, first);
assert.ok(!second.minimized && !second.skipTaskbar);

scenario("The row keeps its window when the title stops matching the filter.");
first.caption = "Unrelated title";
first.captionChanged.emit();
configChanged();
shortcuts.kwake_Example.callback();
assert.ok(first.minimized && first.skipTaskbar);
assert.ok(!second.skipTaskbar);

scenario("When its window closes, the row picks the next match, or none.");
workspace.stackingOrder = workspace.stackingOrder.filter(w => w !== first);
windowRemoved(first);
assert.ok(second.skipTaskbar);
workspace.activeWindow = null;
shortcuts.kwake_Example.callback();
assert.strictEqual(workspace.activeWindow, second);
workspace.stackingOrder = workspace.stackingOrder.filter(w => w !== second);
windowRemoved(second);
const emptyMessages = messages.length;
shortcuts.kwake_Example.callback();
assert.strictEqual(messages.length, emptyMessages);

scenario("A new window is picked up once its title matches the filter.");
const replacement = win("example", "Loading");
workspace.stackingOrder.push(replacement);
windowAdded(replacement);
assert.ok(!replacement.skipTaskbar);
replacement.caption = "Document C";
replacement.captionChanged.emit();
assert.ok(replacement.skipTaskbar);

scenario("With no matching window focused, a row takes the topmost match. Changing the row's title filter makes it pick again.");
reload("");
assert.ok(!replacement.skipTaskbar);
const topmost = win("example", "Document D");
workspace.stackingOrder.push(topmost);
windowAdded(topmost);
workspace.activeWindow = chat;
reload("Example | example | Document | Meta+E");
assert.ok(topmost.skipTaskbar && !replacement.skipTaskbar);
reload("Example | example | Document C | Meta+E");
assert.ok(replacement.skipTaskbar && !topmost.skipTaskbar);

scenario("The | key in a shortcut is not a field separator.");
reload("Pipe | vesktop |  | Ctrl+|");
assert.strictEqual(shortcuts.kwake_Pipe.keys, "Ctrl+|");

scenario("Only the first row with a shortcut gets it. The second is registered without one, so its window stays on the taskbar.");
reload("Term | com.mitchellh.ghostty | | Meta+D\nChat | vesktop | | Meta+D");
assert.strictEqual(shortcuts.kwake_Term.keys, "Meta+D");
assert.strictEqual(shortcuts.kwake_Chat.keys, "");
assert.ok(term.skipTaskbar && !chat.skipTaskbar);

scenario("A window that skips the taskbar on its own is never given back to it.");
const alreadyHidden = win("private");
alreadyHidden.skipTaskbar = true;
workspace.stackingOrder.push(alreadyHidden);
windowAdded(alreadyHidden);
reload("Private | private | | Meta+P");
reload("");
assert.ok(alreadyHidden.skipTaskbar && panel.skipTaskbar);

scenario("An unbound row stays on the taskbar but remains toggleable if its action is assigned a shortcut in KDE's global shortcuts editor.");
reload("Unbound | example | Document C | ");
assert.ok(!replacement.skipTaskbar);
workspace.activeWindow = null;
shortcuts.kwake_Unbound.callback();
assert.strictEqual(workspace.activeWindow, replacement);

reload("Unbound | example | Document C | \nBound | example | Document C | Meta+B");
assert.ok(replacement.skipTaskbar);
reload("Unbound | example | Document C | \nBound | example | Document C | ");
assert.ok(!replacement.skipTaskbar);

reload("Private | private | | Meta+P");
reload("Private | private | | ");
assert.ok(alreadyHidden.skipTaskbar);

scenario("Two entries of the same class (generic + caption-filtered, or two generic) claim distinct windows instead of fighting over the same one.");
const browserDocs = win("firefox", "Docs");
const browserMusic = win("firefox", "YouTube Music");
workspace.stackingOrder.push(browserDocs, browserMusic);
windowAdded(browserDocs);
windowAdded(browserMusic);
workspace.activeWindow = browserMusic;
reload("Browser | firefox | | Meta+1\nMusic | firefox | YouTube Music | Meta+2");
assert.ok(browserDocs.skipTaskbar && browserMusic.skipTaskbar);
shortcuts.kwake_Browser.callback();
assert.strictEqual(workspace.activeWindow, browserDocs);
shortcuts.kwake_Music.callback();
assert.strictEqual(workspace.activeWindow, browserMusic);

scenario("A normal window is preferred over a focused transient dialog of the same class.");
const appMain = win("editor", "main.cpp");
const appDialog = Object.assign(win("editor", "Save As"), { normalWindow: false, dialog: true, minimizable: false });
workspace.stackingOrder.push(appMain, appDialog);
windowAdded(appMain);
windowAdded(appDialog);
workspace.activeWindow = appDialog;
reload("Editor | editor | | Meta+3");
assert.ok(appMain.skipTaskbar && !appDialog.skipTaskbar);

scenario("Two rows share a window only until the general row can have one of its own.");
const music = win("player2", "Music");
workspace.stackingOrder.push(music);
windowAdded(music);
reload("Any | player2 | | Meta+1\nMusic | player2 | Music | Meta+2");
shortcuts.kwake_Any.callback();
assert.strictEqual(workspace.activeWindow, music);
const podcast = win("player2", "Podcast");
workspace.stackingOrder.push(podcast);
windowAdded(podcast);
assert.ok(podcast.skipTaskbar && music.skipTaskbar);
shortcuts.kwake_Any.callback();
assert.strictEqual(workspace.activeWindow, podcast);
shortcuts.kwake_Music.callback();
assert.strictEqual(workspace.activeWindow, music);

scenario("A row moves from a dialog that opened first to the main window, and stays there when another dialog opens.");
reload("Chooser | chooser | | Meta+1");
const login = Object.assign(win("chooser", "Login"), { normalWindow: false, dialog: true });
workspace.stackingOrder.push(login);
windowAdded(login);
assert.ok(login.skipTaskbar);
const chooserMain = win("chooser", "Main");
workspace.stackingOrder.push(chooserMain);
windowAdded(chooserMain);
assert.ok(chooserMain.skipTaskbar && !login.skipTaskbar);
const about = Object.assign(win("chooser", "About"), { normalWindow: false, dialog: true });
workspace.stackingOrder.push(about);
windowAdded(about);
workspace.activeWindow = null;
shortcuts.kwake_Chooser.callback();
assert.strictEqual(workspace.activeWindow, chooserMain);
assert.ok(!about.skipTaskbar);

scenario("A class change can select a window. A shortcut repairs its taskbar and workspace state.");
const starting = win("launcher");
workspace.stackingOrder.push(starting);
windowAdded(starting);
reload("Player | player | | Meta+P");
starting.resourceClass = "Player";
starting.windowClassChanged.emit();
assert.ok(starting.skipTaskbar);
starting.skipTaskbar = false;
starting.desktops = ["desktop 2"];
shortcuts.kwake_Player.callback();
assert.strictEqual(workspace.activeWindow, starting);
assert.ok(starting.skipTaskbar && !starting.desktops.length);

scenario("A shortcut between deletion and the removal signal picks the next live match.");
const successor = win("player");
workspace.stackingOrder.push(successor);
windowAdded(successor);
assert.ok(!successor.skipTaskbar);
starting.deleted = true;
shortcuts.kwake_Player.callback();
assert.strictEqual(workspace.activeWindow, successor);
assert.ok(successor.skipTaskbar);
windowRemoved(starting);
workspace.stackingOrder = workspace.stackingOrder.filter(w => w !== starting);

scenario("A missing target is retried even before KWin delivers the add signal.");
reload("Late | late | | Meta+L");
const late = win("late");
workspace.stackingOrder.push(late);
shortcuts.kwake_Late.callback();
assert.strictEqual(workspace.activeWindow, late);
assert.ok(late.skipTaskbar);
windowAdded(late);

scenario("Closing a window that no row has does not look through the open windows again.");
const popup = win("tooltip");
windowAdded(popup);
const openWindows = stackingList;
let lookups = 0;
Object.defineProperty(workspace, "stackingOrder", { configurable: true, get() { ++lookups; return openWindows; }, set(list) { stackingList = list; } });
windowRemoved(popup);
assert.strictEqual(lookups, 0);
Object.defineProperty(workspace, "stackingOrder", { configurable: true, get() { return stackingList; }, set(list) { stackingList = list; } });

scenario("A dialog of the application is no main window, also on Wayland, where KWin calls it a normal window.");
const studio = win("studio", "Project");
const studioDialog = Object.assign(win("studio", "Preferences"), { transient: true, transientFor: studio });
workspace.stackingOrder.push(studio, studioDialog);
windowAdded(studio);
windowAdded(studioDialog);
workspace.activeWindow = studioDialog;
reload("Studio | studio | | Meta+S");
assert.ok(studio.skipTaskbar && !studioDialog.skipTaskbar);

scenario("A shortcut hides an application whose dialog has focus, with its modal dialogs, which KWin leaves on screen.");
const about2 = Object.assign(win("studio", "Really?"), { transient: true, transientFor: studioDialog, modal: true });
studioDialog.modal = true;
workspace.stackingOrder.push(about2);
windowAdded(about2);
workspace.activeWindow = about2;
shortcuts.kwake_Studio.callback();
assert.ok(studio.minimized && studioDialog.minimized && about2.minimized);
scenario("Switching to another application also hides modal dialogs, but not those of applications without a row.");
const foreignDialog = Object.assign(win("unmanaged"), { transient: true, transientFor: win("unmanaged"), modal: true });
workspace.stackingOrder.push(foreignDialog);
reload("Studio | studio | | Meta+S\nChat | vesktop | | Meta+C");
[studio, studioDialog, about2].forEach((w) => { w.minimized = false; });
shortcuts.kwake_Chat.callback();
assert.strictEqual(workspace.activeWindow, chat);
assert.ok(studio.minimized && studioDialog.minimized && about2.minimized);
assert.ok(!chat.minimized && !foreignDialog.minimized);
scenario("Switching to a row's dialog leaves the window it belongs to alone, since KWin would hide the dialog with it.");
reload("Studio | studio | Project | Meta+S\nPreferences | studio | Preferences | Meta+C");
[studio, studioDialog, about2].forEach((w) => { w.minimized = false; });
workspace.activeWindow = studio;
shortcuts.kwake_Preferences.callback();
assert.strictEqual(workspace.activeWindow, studioDialog);
assert.ok(!studio.minimized && !studioDialog.minimized && !about2.minimized);
workspace.stackingOrder = workspace.stackingOrder.filter((w) => ![studio, studioDialog, about2, foreignDialog].includes(w));

scenario("A window whose own desktop and activity were removed goes to the current ones instead of staying on all.");
const homeless = win("homeless");
homeless.desktops = ["removed desktop"];
homeless.activities = ["removed activity"];
workspace.stackingOrder.push(homeless);
windowAdded(homeless);
workspace.activeWindow = null;
reload("Homeless | homeless | | Meta+H");
assert.deepStrictEqual([...homeless.desktops, ...homeless.activities], []);
reload("");
assert.deepStrictEqual([...homeless.desktops, ...homeless.activities], ["desktop 1", "activity 1"]);

scenario("A row gives its window up when the window's class changes to another one.");
const office = win("office-writer");
workspace.stackingOrder.push(office);
windowAdded(office);
reload("Writer | office-writer | | Meta+W\nCalc | office-calc | | Meta+C");
assert.ok(office.skipTaskbar);
office.resourceClass = "office-calc";
office.windowClassChanged.emit();
const letter = win("office-writer");
workspace.stackingOrder.push(letter);
windowAdded(letter);
shortcuts.kwake_Writer.callback();
assert.strictEqual(workspace.activeWindow, letter);
shortcuts.kwake_Calc.callback();
assert.strictEqual(workspace.activeWindow, office);

scenario("Closing a window disconnects its listeners immediately, and stop() disconnects watched windows even if they are no longer in workspace.stackingOrder.");
const orphanWin = win("orphan", "temp");
workspace.stackingOrder.push(orphanWin);
windowAdded(orphanWin);
workspace.stackingOrder = workspace.stackingOrder.filter(w => w !== orphanWin);

scenario("Stopping gives back the windows Kwake hid and disconnects every signal.");
reload("Term | com.mitchellh.ghostty | | Meta+T\nPrivate | private | | Meta+P");
assert.ok(term.skipTaskbar && alreadyHidden.skipTaskbar);
term.desktops = ["desktop 2"];
workspace.activeWindow = null;
configChanged();
assert.deepStrictEqual([...term.desktops], []);
holdDestroyed = [];
reload("Term | com.mitchellh.ghostty | | Meta+T");
term.desktops = ["desktop 2"];
configChanged();
assert.strictEqual(holdDestroyed.length, 1);
runtime.stop();
holdDestroyed.forEach((done) => done());
assert.deepStrictEqual([...term.desktops], ["desktop 1"]);
assert.ok(!term.skipTaskbar && alreadyHidden.skipTaskbar && panel.skipTaskbar);
configChanged();
term.captionChanged.emit();
orphanWin.captionChanged.emit();
windowAdded(win("com.mitchellh.ghostty"));
assert.ok(!term.skipTaskbar);

console.log("main.js self-check passed");
