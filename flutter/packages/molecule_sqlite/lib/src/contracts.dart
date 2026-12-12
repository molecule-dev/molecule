import 'package:molecule_core/molecule_core.dart';

const sqlDatabaseBond = Bond<SqlDatabaseProvider>('local-database');

typedef SqlRow = Map<String, Object?>;
typedef SqlRunResult = ({int changes, int lastInsertRowId});
typedef SqlMigration = ({int version, String name, List<String> statements});
typedef SqlDatabaseInfo = ({
  String name,
  String backend,
  bool persistent,
  String engine,
  bool fts5,
  int schemaVersion,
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
  Future<void> close();
  Future<void> destroy();
}

abstract interface class SqlDatabaseProvider {
  Future<SqlDatabase> open(String name, {List<SqlMigration> migrations});
  Future<void> destroy(String name);
}
