#include <KConfigGroup>
#include <KGlobalAccel>
#include <KGlobalShortcutInfo>
#include <KPluginFactory>
#include <KQuickConfigModule>
#include <KSharedConfig>

#include <QDBusArgument>
#include <QDBusConnection>
#include <QDBusMetaType>
#include <QDBusMessage>
#include <QDBusPendingCallWatcher>
#include <QDBusPendingReply>
#include <QHash>
#include <QJSEngine>
#include <QJSValue>
#include <QKeySequence>

#include <limits>
#include <utility>

using namespace Qt::StringLiterals;

namespace
{
constexpr auto kConfigFile = "kwinrc"_L1;
constexpr auto kConfigGroup = "Script-kwake"_L1;
constexpr auto kConfigKey = "Entries"_L1;

// KGlobalAccel's D-Bus form of a QKeySequence, (ai): its four key
// combinations, padded with 0.
struct DBusKeys {
    QList<int> combinations;
};

QDBusArgument &operator<<(QDBusArgument &argument, const DBusKeys &keys)
{
    argument.beginStructure();
    argument << keys.combinations;
    argument.endStructure();
    return argument;
}

const QDBusArgument &operator>>(const QDBusArgument &argument, DBusKeys &keys)
{
    argument.beginStructure();
    argument >> keys.combinations;
    argument.endStructure();
    return argument;
}

QList<DBusKeys> toDBusKeys(const QString &shortcut)
{
    const QKeySequence sequence = QKeySequence::fromString(shortcut, QKeySequence::PortableText);
    if (sequence.isEmpty()) {
        return {};
    }
    DBusKeys keys;
    for (int i = 0; i < 4; ++i) {
        keys.combinations.append(i < sequence.count() ? sequence[i].toCombined() : 0);
    }
    return {keys};
}
}

Q_DECLARE_METATYPE(DBusKeys)

class KwakeKCM : public KQuickConfigModule
{
    Q_OBJECT
    Q_PROPERTY(QString entries READ entries WRITE setEntries NOTIFY entriesChanged)
    // Empty, or the part of the last save that failed: "config" or "shortcuts".
    Q_PROPERTY(QString saveError READ saveError NOTIFY saveErrorChanged)
    Q_PROPERTY(bool detecting READ detecting NOTIFY detectingChanged)

public:
    KwakeKCM(QObject *parent, const KPluginMetaData &data)
        : KQuickConfigModule(parent, data)
    {
        setButtons(Apply | Default);
        qDBusRegisterMetaType<DBusKeys>();
        qDBusRegisterMetaType<QList<DBusKeys>>();
    }

    QString entries() const
    {
        return m_entries;
    }

    QString saveError() const
    {
        return m_saveError;
    }

    bool detecting() const
    {
        return m_detecting;
    }

    void setEntries(const QString &entries)
    {
        if (m_entries != entries) {
            m_entries = entries;
            Q_EMIT entriesChanged();
        }
        setNeedsSave(m_entries != m_saved || !m_saveError.isEmpty());
        setRepresentsDefaults(m_entries.isEmpty());
    }

    void load() override
    {
        auto config = KSharedConfig::openConfig(kConfigFile);
        // System Settings already holds a cached KSharedConfig for kwinrc, so
        // reparse to pick up changes made outside this process.
        config->reparseConfiguration();
        m_saved = config->group(kConfigGroup).readEntry(kConfigKey, QString());
        setSaveError(QString());
        setEntries(m_saved);
    }

    void save() override
    {
        auto config = KSharedConfig::openConfig(kConfigFile);
        config->group(kConfigGroup).writeEntry(kConfigKey, m_entries);
        config->sync();
        // KConfig skips a locked key without an error, so check the file itself.
        config->reparseConfiguration();
        if (config->group(kConfigGroup).readEntry(kConfigKey, QString()) != m_entries) {
            failSave(u"config"_s);
            return;
        }

        // KGlobalAccel keeps the keys it saved for a shortcut over the keys the
        // script registers with, so set the edited keys there. An unregister
        // would be lost if the user reverts before KWin rereads kwinrc: the
        // script then sees no change and never registers again.
        const QHash<QString, QString> before = shortcutsById(m_saved);
        const QHash<QString, QString> after = shortcutsById(m_entries);
        // Up to Plasma 6.6, KGlobalAccel drops a key that another shortcut still
        // holds, for good. Take the keys from every row that gives its key up
        // before any row, also a new one the script registers, asks for them.
        QList<std::pair<QString, QString>> updates;
        for (auto it = before.cbegin(); it != before.cend(); ++it) {
            if (!after.contains(it.key()) || after.value(it.key()) != it.value()) {
                updates.append({it.key(), QString()});
            }
        }
        for (auto it = after.cbegin(); it != after.cend(); ++it) {
            if (!before.contains(it.key()) || before.value(it.key()) != it.value()) {
                updates.append({it.key(), it.value()});
            }
        }
        for (const auto &[id, shortcut] : std::as_const(updates)) {
            if (!setShortcutKeys(id, shortcut)) {
                failSave(u"shortcuts"_s);
                return;
            }
        }

        m_saved = m_entries;
        setNeedsSave(false);
        setSaveError(QString());

        QDBusConnection::sessionBus().send(
            QDBusMessage::createMethodCall(u"org.kde.KWin"_s, u"/KWin"_s, u"org.kde.KWin"_s, u"reconfigure"_s));
    }

    void defaults() override
    {
        setEntries(QString());
    }

    Q_INVOKABLE QKeySequence toSequence(const QString &text) const
    {
        return QKeySequence::fromString(text, QKeySequence::PortableText);
    }

    Q_INVOKABLE QString toText(const QKeySequence &sequence) const
    {
        return sequence.toString(QKeySequence::PortableText);
    }

    // The action outside Kwake that has the shortcut's key, or empty.
    Q_INVOKABLE QString shortcutOwner(const QString &shortcut) const
    {
        const QKeySequence sequence = toSequence(shortcut);
        if (sequence.isEmpty()) {
            return {};
        }
        for (const auto match : {KGlobalAccel::Equal, KGlobalAccel::Shadows, KGlobalAccel::Shadowed}) {
            const QList<KGlobalShortcutInfo> owners = KGlobalAccel::globalShortcutsByKey(sequence, match);
            for (const KGlobalShortcutInfo &owner : owners) {
                if (owner.componentUniqueName() != "kwin"_L1 || !owner.uniqueName().startsWith("kwake_"_L1)) {
                    return u"%1 (%2)"_s.arg(owner.friendlyName(), owner.componentFriendlyName());
                }
            }
        }
        return {};
    }

    // The same picker KWin Rules uses: KWin takes over the pointer until a
    // window is clicked.
    Q_INVOKABLE void detectWindow(const QString &requestId)
    {
        if (m_detecting) {
            return;
        }
        m_detecting = true;
        Q_EMIT detectingChanged();

        const auto message = QDBusMessage::createMethodCall(u"org.kde.KWin"_s, u"/KWin"_s, u"org.kde.KWin"_s, u"queryWindowInfo"_s);
        // KWin answers once the user has clicked or cancelled. D-Bus reads the
        // largest int as no time limit; the default gives up after 25 seconds
        // and then misses the click.
        constexpr int noTimeout = std::numeric_limits<int>::max();
        auto *watcher = new QDBusPendingCallWatcher(QDBusConnection::sessionBus().asyncCall(message, noTimeout), this);
        connect(watcher, &QDBusPendingCallWatcher::finished, this, [this, requestId](QDBusPendingCallWatcher *call) {
            call->deleteLater();
            m_detecting = false;
            Q_EMIT detectingChanged();
            const QDBusPendingReply<QVariantMap> reply = *call;
            if (reply.isError()) {
                return;
            }
            const QString resourceClass = reply.value().value(u"resourceClass"_s).toString();
            if (!resourceClass.isEmpty()) {
                Q_EMIT windowDetected(requestId, resourceClass);
            }
        });
    }

private:
    void setSaveError(const QString &error)
    {
        if (m_saveError != error) {
            m_saveError = error;
            Q_EMIT saveErrorChanged();
        }
    }

    // m_saved stays as it was, so the next Apply does the whole save again.
    void failSave(const QString &error)
    {
        setSaveError(error);
        setNeedsSave(true);
    }

    bool setShortcutKeys(const QString &id, const QString &shortcut) const
    {
        auto setKeys = QDBusMessage::createMethodCall(u"org.kde.kglobalaccel"_s, u"/kglobalaccel"_s, u"org.kde.KGlobalAccel"_s, u"setForeignShortcutKeys"_s);
        setKeys.setArguments({QStringList{u"kwin"_s, id, QString(), QString()}, QVariant::fromValue(toDBusKeys(shortcut))});
        return QDBusConnection::sessionBus().call(setKeys, QDBus::Block, 2000).type() != QDBusMessage::ErrorMessage;
    }

    QHash<QString, QString> shortcutsById(const QString &entries) const
    {
        const QString parser = u":/kcm/"_s + metaData().pluginId() + u"/entries.mjs"_s;
        QJSEngine js;
        const QJSValue parsed = js.importModule(parser).property(u"parseEntries"_s).call({entries});
        if (parsed.isError() || parsed.isUndefined()) {
            qWarning() << "Kwake: cannot parse entries with" << parser << parsed.toString();
        }
        const QJSValue list = parsed.property(u"entries"_s);
        const int length = list.property(u"length"_s).toInt();
        QHash<QString, QString> shortcuts;
        for (int i = 0; i < length; ++i) {
            const QJSValue entry = list.property(i);
            shortcuts.insert(entry.property(u"id"_s).toString(), entry.property(u"shortcut"_s).toString());
        }
        return shortcuts;
    }

Q_SIGNALS:
    void entriesChanged();
    void saveErrorChanged();
    void detectingChanged();
    void windowDetected(const QString &requestId, const QString &resourceClass);

private:
    QString m_entries;
    QString m_saved;
    QString m_saveError;
    bool m_detecting = false;
};

K_PLUGIN_CLASS_WITH_JSON(KwakeKCM, "metadata.json")

#include "kcm.moc"
