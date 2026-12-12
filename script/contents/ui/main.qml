import QtQml

// KWin loads this file from a fixed path, and its QML engine keeps every
// JavaScript file it has loaded, and usually the QML files, by URL until KWin
// restarts. So a reinstalled Kwake would keep running the old code. This file only creates Kwake.qml under a URL that
// is new on every load, and stage-script.sh puts the JavaScript that Kwake.qml
// imports in a directory named after its content.
//
// Keep this file's behaviour: a running KWin can keep an old copy of it until
// it restarts, and that copy must load the new Kwake.qml.
QtObject {
    id: root

    property QtObject kwake

    Component.onCompleted: {
        const component = Qt.createComponent(Qt.resolvedUrl("Kwake.qml") + "?" + Date.now())
        kwake = component.createObject(root)
        if (!kwake)
            console.warn("Kwake failed to load:", component.errorString())
    }
}
