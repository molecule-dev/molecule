import 'package:molecule_core/molecule_core.dart';

import 'migrations.dart';

const sqlDatabaseBond = Bond<SqlDatabaseProvider>('local-database');

typedef SqlRow = Map<String, Object?>;
typedef SqlRunResult = ({int changes, int lastInsertRowId});
typedef SqlMigration = ({int version, String name, List<String> statements});
typedef BackendAttempt = DatabaseAttempt;
typedef LocalStorageEstimate = ({
  bool supported,
  int? usage,
  int? quota,
  bool? persisted,
});
typedef LocalPersistenceResult = ({bool supported, bool persisted});
typedef SqlDatabaseInfo = ({
  String name,
  String backend,
  bool persistent,
  String engine,
  bool fts5,
  int schemaVersion,
  String role,
  List<DatabaseAttempt> attempts,
  List<String> supersededBackends,
});

abstract interface class SqlExecutor {
  /// Supply either positional values or a map with prefixed SQLite parameter names.
  Future<SqlRunResult> exec(String sql, [Object? params]);
  Future<SqlRunResult> execMany(String sql, List<List<Object?>> parameterSets);
  Future<List<SqlRow>> query(String sql, [Object? params]);
}

abstract interface class SqlDatabase implements SqlExecutor {
  String get name;
  Future<T> transaction<T>(Future<T> Function(SqlExecutor tx) run);
  Future<SqlDatabaseInfo> info();
  Stream<void> get destroyed;
  Stream<DatabaseEvent> get events;
  void Function() subscribe(void Function(DatabaseEvent event) listener);
  Future<void> close();
  Future<void> destroy();
}

abstract interface class SqlDatabaseProvider {
  Future<SqlDatabase> open(String name, {List<SqlMigration> migrations});
  Future<void> destroy(String name);
  Future<LocalStorageEstimate> estimate();
  Future<LocalPersistenceResult> requestPersistence();
}

typedef DatabaseAttempt = ({
  String backend,
  bool ok,
  int milliseconds,
  String? error,
});
typedef DatabaseEvent = ({String type, String? role});
typedef MigrationResult = ({int from, int to, List<int> applied});

/// Registers [provider] as the active local database bond.
void setLocalDatabaseProvider(SqlDatabaseProvider provider) =>
    bond(sqlDatabaseBond, provider);

/// Returns the bonded [SqlDatabaseProvider], throwing a `'unavailable'`
/// [LocalDbError] if none has been registered.
SqlDatabaseProvider getLocalDatabaseProvider() {
  final provider = get(sqlDatabaseBond);
  if (provider == null) {
    throw const LocalDbError(
      'unavailable',
      'Local database provider not configured. Call setLocalDatabaseProvider() first.',
    );
  }
  return provider;
}

/// Returns `true` when a [SqlDatabaseProvider] is currently bonded.
bool hasLocalDatabaseProvider() => isBonded(sqlDatabaseBond);

/// Opens (or joins) the named database via the bonded provider.
Future<SqlDatabase> openLocalDatabase(
  String name, {
  List<SqlMigration> migrations = const [],
}) => getLocalDatabaseProvider().open(name, migrations: migrations);

/// Destroys the named database via the bonded provider.
Future<void> destroyLocalDatabase(String name) =>
    getLocalDatabaseProvider().destroy(name);

/// Reports origin-level storage usage and quota estimates via the bonded provider.
Future<LocalStorageEstimate> estimateLocalStorage() =>
    getLocalDatabaseProvider().estimate();

/// Requests persistent storage protection via the bonded provider.
Future<LocalPersistenceResult> requestLocalPersistence() =>
    getLocalDatabaseProvider().requestPersistence();
