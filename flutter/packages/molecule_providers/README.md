# Molecule Flutter providers

Import `package:molecule_core/molecule_core.dart` for the registry and
`package:molecule_providers/molecule_providers.dart` for these bonds. Configure
the registry before creating any stores or routers.

```dart
bond(stateBond, const ValueNotifierStateProvider());
bond(themeBond, const MaterialThemeProvider());
bond(storageBond, PreferencesStorage());
bond(routingBond, const GoRouterProvider());
bond(queryBond, QueryCache());
bond(formsBond, const ReactiveFormsProvider());
bond(realtimeBond, const SocketIoProvider());
bond(notificationCenterBond, const InboxProvider());
bond(documentDatabaseBond, const DocumentDatabaseProvider());
bond(localBlobStoreBond, const DocumentBlobStoreProvider());

final counter = getProvider(stateBond).createStore(0);
counter.update((value) => value + 1);
counter.dispose();
```

A registry replacement affects subsequent lookups. Stores and routers that
already exist keep their original providers. Dispose them when their owners
leave the widget tree. `RiverpodStateProvider` creates an isolated container
for each store. `GlassThemeProvider` selects the translucent theme tokens.

## Credentials and preferences

Use `SecureTokenStore()` for native authentication. Browser sessions use
the API's HTTP-only cookie. Neither credential mechanism depends on the
preference bond. `SecureStorage()` can replace `PreferencesStorage()` for
settings. Configure the platform requirements of flutter_secure_storage on
each targeted OS.

## Data and diagnostics

The document database uses application support files on native platforms
and IndexedDB in a browser. The blob store copies bytes before writing and
buffers streamed input in memory. Use the separate `molecule_sqlite` package
for SQL migrations and transactions.

Telemetry accepts a destination callback. Analytics starts disabled.
Enable it only after consent. Credential redaction is a safeguard, and event
names, properties, and log messages should exclude confidential data.
