#!/usr/bin/env python3
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time

REPO = Path(__file__).resolve().parents[1]


def stage(source, dest):
    subprocess.run([str(REPO / 'stage-script.sh'), str(source), str(dest)], check=True)


def run_session(root):
    qdbus = shutil.which('qdbus6') or shutil.which('qdbus-qt6') or shutil.which('qdbus') or '/usr/lib/qt6/bin/qdbus'
    processes = []
    log_path = root / 'kwin.log'
    log = log_path.open('w')

    def command(*args):
        return subprocess.check_output(args, text=True, stderr=subprocess.PIPE, timeout=10).strip()

    def bus(path, method, *args):
        return command(qdbus, 'org.kde.KWin', path, method, *args)

    def wait_for(predicate):
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if predicate():
                return
            if processes[0].poll() is not None:
                raise AssertionError('KWin exited')
            time.sleep(.05)
        raise AssertionError('Timed out waiting for KWin')

    counter = 0

    def inspect(setup=''):
        nonlocal counter
        counter += 1
        name = f'inspect-{counter}'
        marker = f'KWAKE_STATE_{counter} '
        script = root / f'{name}.js'
        script.write_text(setup + '\nprint(' + json.dumps(marker) + '+ JSON.stringify(workspace.stackingOrder.map(w => ({caption:w.caption, hidden:w.skipTaskbar, minimized:w.minimized, active:w === workspace.activeWindow, desktops:w.desktops.map(d => d.x11DesktopNumber)}))));')
        script_id = bus('/Scripting', 'org.kde.kwin.Scripting.loadScript', str(script), name)
        bus('/Scripting/Script' + script_id, 'org.kde.kwin.Script.run')
        wait_for(lambda: marker in log_path.read_text())
        line = next(line.split(marker, 1)[1] for line in log_path.read_text().splitlines() if marker in line)
        bus('/Scripting', 'org.kde.kwin.Scripting.unloadScript', name)
        return json.loads(line)

    def enabled(value):
        command('kwriteconfig6', '--file', 'kwinrc', '--group', 'Plugins', '--key', 'kwakeEnabled', str(value).lower())
        bus('/KWin', 'org.kde.KWin.reconfigure')
        wait_for(lambda: bus('/Scripting', 'org.kde.kwin.Scripting.isScriptLoaded', 'kwake') == str(value).lower())

    try:
        command('kwriteconfig6', '--file', 'kwinrc', '--group', 'Plugins', '--key', 'kwakeEnabled', 'false')
        command('kwriteconfig6', '--file', 'kwinrc', '--group', 'Script-kwake', '--key', 'Entries',
                'Managed | org.kde.kdialog | Kwake managed | Meta+F10\nHidden | org.kde.kdialog | Kwake prehidden | Meta+F11')
        command('kwriteconfig6', '--file', 'kwinrc', '--group', 'Desktops', '--key', 'Number', '2')
        processes.append(subprocess.Popen(['kwin_wayland', '--virtual', '--no-lockscreen', '--no-kactivities', '--socket', 'kwake-test'], stdout=log, stderr=log))
        wait_for(lambda: subprocess.run([qdbus, 'org.kde.KWin', '/Scripting'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=2).returncode == 0)
        for title in ('Kwake managed', 'Kwake untouched', 'Kwake prehidden'):
            processes.append(subprocess.Popen(['kdialog', '--title', title, '--msgbox', 'Disposable lifecycle test'],
                env=dict(os.environ, QT_QPA_PLATFORM='wayland', WAYLAND_DISPLAY='kwake-test'), stdout=log, stderr=log))
        wait_for(lambda: len(inspect()) == 3)
        state = inspect('for (const w of workspace.stackingOrder) if (w.caption.includes("Kwake prehidden")) w.skipTaskbar = true;'
                        'for (const w of workspace.stackingOrder) if (w.caption === "Kwake managed") w.desktops = [workspace.desktops[1]];')
        assert sum(w['hidden'] for w in state) == 1, state
        assert next(w['desktops'] for w in state if w['caption'] == 'Kwake managed') == [2], state
        for cycle in range(3):
            enabled(True)
            wait_for(lambda: any(w['hidden'] and 'Kwake managed' in w['caption'] for w in inspect()))
            assert next(w['desktops'] for w in inspect() if w['caption'] == 'Kwake managed') == []
            inspect('for (const w of workspace.stackingOrder) if (w.caption === "Kwake managed") w.minimized = true;')
            command(qdbus, 'org.kde.kglobalaccel', '/component/kwin', 'org.kde.kglobalaccel.Component.invokeShortcut', 'kwake_Managed')
            wait_for(lambda: not next(w['minimized'] for w in inspect() if w['caption'] == 'Kwake managed'))
            inspect('for (const w of workspace.stackingOrder) if (w.caption === "Kwake prehidden") { w.minimized = false; workspace.activeWindow = w; }')
            wait_for(lambda: next(w['active'] for w in inspect() if w['caption'] == 'Kwake prehidden'))
            command(qdbus, 'org.kde.kglobalaccel', '/component/kwin', 'org.kde.kglobalaccel.Component.invokeShortcut', 'kwake_Managed')
            wait_for(lambda: next(w['active'] and not w['minimized'] for w in inspect() if w['caption'] == 'Kwake managed'))
            assert next(w['minimized'] for w in inspect() if w['caption'] == 'Kwake prehidden')
            command(qdbus, 'org.kde.kglobalaccel', '/component/kwin', 'org.kde.kglobalaccel.Component.invokeShortcut', 'kwake_Managed')
            wait_for(lambda: next(w['minimized'] for w in inspect() if w['caption'] == 'Kwake managed'))
            wait_for(lambda: next(w['active'] for w in inspect() if w['caption'] == 'Kwake untouched'))
            if cycle == 2:
                bus('/Scripting', 'org.kde.kwin.Scripting.unloadScript', 'kwake')
                wait_for(lambda: bus('/Scripting', 'org.kde.kwin.Scripting.isScriptLoaded', 'kwake') == 'false')
            else:
                enabled(False)
            state = inspect()
            assert not next(w['hidden'] for w in state if 'Kwake managed' in w['caption']), state
            assert not next(w['hidden'] for w in state if 'Kwake untouched' in w['caption']), state
            assert next(w['hidden'] for w in state if 'Kwake prehidden' in w['caption']), state
            assert next(w['desktops'] for w in state if w['caption'] == 'Kwake managed') == [2], state
            late = subprocess.Popen(['kdialog', '--title', 'Kwake managed late', '--msgbox', 'Disposable lifecycle test'],
                env=dict(os.environ, QT_QPA_PLATFORM='wayland', WAYLAND_DISPLAY='kwake-test'), stdout=log, stderr=log)
            processes.append(late)
            wait_for(lambda: len(inspect()) == 4)
            assert all(not w['hidden'] for w in inspect() if 'prehidden' not in w['caption'])
            late.terminate()
            late.wait(timeout=5)
            processes.remove(late)
            wait_for(lambda: len(inspect()) == 3)
        # Reinstall changed code over the same path and reload it as the installers do. KWin keeps every file it
        # has loaded, so this runs the new code only if main.qml and stage-script.sh give it new URLs.
        enabled(True)
        wait_for(lambda: any(w['hidden'] and 'Kwake managed' in w['caption'] for w in inspect()))
        changed = root / 'changed-script'
        shutil.copytree(REPO / 'script', changed)
        with (changed / 'contents/code/main.js').open('a') as main_js:
            main_js.write('\nconsole.warn("KWAKE_REINSTALLED");\n')
        shutil.rmtree(root / 'data/kwin/scripts/kwake')
        stage(changed, root / 'data/kwin/scripts/kwake')
        bus('/Scripting', 'org.kde.kwin.Scripting.unloadScript', 'kwake')
        wait_for(lambda: bus('/Scripting', 'org.kde.kwin.Scripting.isScriptLoaded', 'kwake') == 'false')
        bus('/Scripting', 'org.kde.kwin.Scripting.start')
        wait_for(lambda: 'KWAKE_REINSTALLED' in log_path.read_text())
        inspect('for (const w of workspace.stackingOrder) if (w.caption === "Kwake managed") w.minimized = true;')
        command(qdbus, 'org.kde.kglobalaccel', '/component/kwin', 'org.kde.kglobalaccel.Component.invokeShortcut', 'kwake_Managed')
        wait_for(lambda: next(w['active'] and not w['minimized'] for w in inspect() if w['caption'] == 'Kwake managed'))
        print('A reinstall at the same path runs the new code after a reload.')
        kcm_build = os.environ.get('KWAKE_KCM_BUILD')
        if kcm_build:
            kcm_build = Path(kcm_build).resolve()
            def binding(name='Managed'):
                reply = command('busctl', '--user', 'call', 'org.kde.kglobalaccel', '/kglobalaccel', 'org.kde.KGlobalAccel',
                                'shortcut', 'as', '4', 'kwin', f'kwake_{name}', 'KWin', f'Toggle {name}')
                return reply.split()[2:]
            def save(entries):
                command(str(kcm_build / 'bin/kcm_save'), str(kcm_build / 'bin/kwin/effects/configs/kwake.so'), entries)
            meta_f8, meta_f9, meta_f10, meta_f12 = (str(0x10000000 | key) for key in (0x01000037, 0x01000038, 0x01000039, 0x0100003b))
            enabled(True)
            wait_for(lambda: binding() == [meta_f10])
            enabled(False)
            save('Managed | org.kde.kdialog | Kwake managed | Meta+F12\nHidden | org.kde.kdialog | Kwake prehidden | Meta+F11')
            enabled(True)
            wait_for(lambda: binding() == [meta_f12])
            print('Settings page: a shortcut saved while Kwake is disabled takes effect.')
            save('Managed | org.kde.kdialog | Kwake managed | Meta+F9\nHidden | org.kde.kdialog | Kwake prehidden | Meta+F11\n'
                 'Other | org.kde.kdialog | Kwake untouched | Meta+F8')
            wait_for(lambda: binding() == [meta_f9])
            print('Settings page: a shortcut saved while Kwake runs takes effect.')
            wait_for(lambda: sum(w['hidden'] for w in inspect()) == 3)
            # Up to Plasma 6.6, kglobalaccel drops a key that another shortcut still holds.
            save('Managed | org.kde.kdialog | Kwake managed | Meta+F8\nOther | org.kde.kdialog | Kwake untouched | Meta+F9')
            wait_for(lambda: (binding(), binding('Other')) == ([meta_f8], [meta_f9]))
            save('Renamed | org.kde.kdialog | Kwake managed | Meta+F8\nOther | org.kde.kdialog | Kwake untouched | Meta+F9')
            wait_for(lambda: (binding(), binding('Renamed')) == ([], [meta_f8]))
            save('Other | org.kde.kdialog | Kwake untouched | Meta+F8')
            wait_for(lambda: (binding('Renamed'), binding('Other')) == ([], [meta_f8]))
            enabled(False)
            save('Offline | org.kde.kdialog | Kwake managed | Meta+F8')
            enabled(True)
            wait_for(lambda: (binding('Other'), binding('Offline')) == ([], [meta_f8]))
            def owner(shortcut):
                return command(str(kcm_build / 'bin/kcm_save'), str(kcm_build / 'bin/kwin/effects/configs/kwake.so'), '--owner', shortcut)
            assert 'KWin' in owner('Alt+F4'), owner('Alt+F4')
            assert [owner('Meta+F8'), owner('')] == ['', ''], owner('Meta+F8')
            print('Settings page: a key that another action has is reported, a key of a Kwake row is not.')
            print('Settings page: a key moves to another row by a swap, a rename and a removal, also while Kwake is disabled.')
            # A key moves by hand while Kwake is disabled.
            enabled(False)
            command('kwriteconfig6', '--file', 'kwinrc', '--group', 'Script-kwake', '--key', 'Entries',
                    'Byhand | org.kde.kdialog | Kwake managed | Meta+F8')
            enabled(True)
            wait_for(lambda: (binding('Offline'), binding('Byhand')) == ([], [meta_f8]))
            save('Byhand | org.kde.kdialog | Kwake managed | Meta+F8\nOther | org.kde.kdialog | Kwake untouched | Meta+F9')
            wait_for(lambda: sum(w['hidden'] for w in inspect()) == 3)
            save('')
            assert command('kreadconfig6', '--file', 'kwinrc', '--group', 'Script-kwake', '--key', 'Entries') == ''
            wait_for(lambda: [w['caption'] for w in inspect() if w['hidden']] == ['Kwake prehidden'])
            print('Removing multiple rows restores every taskbar button Kwake hid.')
            with (root / 'config/kwinrc').open('a') as kwinrc:
                kwinrc.write('\n[Script-kwake]\nEntries[$i]=\n')
            try:
                save('Locked | org.kde.kdialog | Kwake managed | Meta+F8')
                raise AssertionError('a save to a locked kwinrc entry reported success')
            except subprocess.CalledProcessError as error:
                assert 'not saved: config' in error.stderr, error.stderr
            print('Settings page: a save that kwinrc refuses is reported.')
        else:
            print('Skipped the settings page step: set KWAKE_KCM_BUILD to a kcm build directory.')
        output = log_path.read_text()
        assert not any(error in output for error in ('TypeError:', 'ReferenceError:', 'Component failed to load', 'Kwake failed to load')), output
        print('KWin lifecycle passed: shortcuts, disable/re-enable, direct unload, reinstall, and owned taskbar restoration.')
    finally:
        for process in reversed(processes):
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()
        log.close()
        if sys.exc_info()[0]:
            print(log_path.read_text(), file=sys.stderr)


if len(sys.argv) == 2:
    run_session(Path(sys.argv[1]))
else:
    with tempfile.TemporaryDirectory(prefix='kwake-lifecycle-') as directory:
        root = Path(directory)
        for name in ('runtime', 'config', 'data', 'cache'):
            (root / name).mkdir(mode=0o700)
        stage(REPO / 'script', root / 'data/kwin/scripts/kwake')
        env = dict(os.environ, XDG_RUNTIME_DIR=str(root / 'runtime'), XDG_CONFIG_HOME=str(root / 'config'),
                   XDG_DATA_HOME=str(root / 'data'), XDG_CACHE_HOME=str(root / 'cache'),
                   QT_QPA_PLATFORM='offscreen', QT_NO_XDG_DESKTOP_PORTAL='1', QT_ACCESSIBILITY='0',
                   LIBGL_ALWAYS_SOFTWARE='1', QT_FORCE_STDERR_LOGGING='1', QT_LOGGING_RULES='js.debug=true')
        for name in ('DISPLAY', 'WAYLAND_DISPLAY', 'SESSION_MANAGER'):
            env.pop(name, None)
        result = subprocess.run(['dbus-run-session', '--', sys.executable, __file__, str(root)], env=env, capture_output=True, text=True, timeout=90)
        print(result.stdout, end='')
        if result.returncode:
            print(result.stderr, end='', file=sys.stderr)
        sys.exit(result.returncode)
