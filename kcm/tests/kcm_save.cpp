#include <KPluginMetaData>
#include <KQuickConfigModule>
#include <KQuickConfigModuleLoader>
#include <QGuiApplication>
#include <QQmlEngine>

#include <cstdio>

int main(int argc, char **argv)
{
    QGuiApplication app(argc, argv);
    const QStringList args = app.arguments();
    const bool askOwner = args.size() == 4 && args.at(2) == QLatin1String("--owner");
    if (args.size() != 3 && !askOwner) {
        std::fputs("usage: kcm_save <plugin .so> <Entries>\n       kcm_save <plugin .so> --owner <shortcut>\n", stderr);
        return 2;
    }
    const auto result = KQuickConfigModuleLoader::loadModule(KPluginMetaData(args.at(1)), nullptr, {}, std::make_shared<QQmlEngine>());
    if (!result.plugin) {
        std::fprintf(stderr, "cannot load %s: %s\n", qPrintable(args.at(1)), qPrintable(result.errorText));
        return 1;
    }
    if (askOwner) {
        QString owner;
        QMetaObject::invokeMethod(result.plugin, "shortcutOwner", Q_RETURN_ARG(QString, owner), Q_ARG(QString, args.at(3)));
        std::puts(qPrintable(owner));
        return 0;
    }
    result.plugin->load();
    result.plugin->setProperty("entries", args.at(2));
    result.plugin->save();
    if (result.plugin->needsSave()) {
        std::fprintf(stderr, "not saved: %s\n", qPrintable(result.plugin->property("saveError").toString()));
        return 1;
    }
    return 0;
}
