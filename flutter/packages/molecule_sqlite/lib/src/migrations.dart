import 'package:sqlite3/common.dart';

import 'contracts.dart';

class LocalDbError implements Exception {
  const LocalDbError(this.code, this.message, {this.sqliteCode, this.cause});
  final String code, message;
  final int? sqliteCode;
  final Object? cause;
  factory LocalDbError.fromJson(Map<String, Object?> data) => LocalDbError(
    data['code'] as String,
    data['message'] as String,
    sqliteCode: (data['sqliteCode'] as num?)?.toInt(),
  );
  Map<String, Object> toJson() => {
    'code': code,
    'message': message,
    'sqliteCode': ?sqliteCode,
  };
  @override
  String toString() => 'LocalDbError($code): $message';
}

final _quotaPattern = RegExp(
  r'QuotaExceededError|NS_ERROR_DOM_QUOTA_REACHED',
  caseSensitive: false,
);

/// Formats any thrown error cleanly without leaking SQL bound parameters.
String describeError(Object? error) {
  if (error is LocalDbError) return error.message;
  if (error is SqliteException) return error.message;
  return error.toString();
}

/// Returns `true` when [error] represents storage quota exhaustion.
bool isQuotaError(Object? error) {
  if (error is LocalDbError) return error.code == 'quota-exceeded';
  if (error is SqliteException && (error.extendedResultCode & 255) == 13) {
    return true;
  }
  return _quotaPattern.hasMatch(describeError(error));
}

/// Serializes any error into a plain wire map safe for channel/worker transport.
Map<String, Object> toWire(Object error) => toLocalDbError(error).toJson();

/// Reconstructs a [LocalDbError] from a serialized wire map.
LocalDbError fromWire(Map<String, Object?> wire) => LocalDbError.fromJson(wire);

LocalDbError toLocalDbError(Object error, {int? sqliteCode}) {
  if (error is LocalDbError) return error;
  final code =
      sqliteCode ??
      (error is SqliteException ? error.extendedResultCode : null);
  // Driver exception strings can include bound values. Keep them out of wire errors.
  final message = describeError(error);
  final quota =
      (code != null && code & 255 == 13) || _quotaPattern.hasMatch(message);
  return LocalDbError(
    quota
        ? 'quota-exceeded'
        : code != null
        ? 'sql'
        : error is ArgumentError
        ? 'invalid'
        : error is StateError &&
              RegExp(
                r'closed|destroyed',
                caseSensitive: false,
              ).hasMatch(message)
        ? 'closed'
        : error is StateError && message.contains('transaction executor')
        ? 'invalid'
        : 'unknown',
    message,
    sqliteCode: code,
    cause: error,
  );
}

List<SqlMigration> orderMigrations(Iterable<SqlMigration> migrations) {
  final ordered = migrations.toList()
    ..sort((a, b) => a.version.compareTo(b.version));
  int previous = 0;
  for (final step in ordered) {
    if (step.version <= previous || step.version > 0x7fffffff)
      throw LocalDbError(
        'invalid',
        'Invalid or repeated migration version ${step.version} (${step.name})',
      );
    previous = step.version;
  }
  return ordered;
}

void checkSchema(int current, List<SqlMigration> ordered) {
  if (ordered.isNotEmpty && current > ordered.last.version)
    throw LocalDbError(
      'schema-too-new',
      'Schema $current exceeds supported version ${ordered.last.version}',
    );
}

/// Migrate an existing handle, committing each version independently.
Future<MigrationResult> runMigrations(
  SqlDatabase db,
  Iterable<SqlMigration> migrations,
) async {
  final ordered = orderMigrations(migrations);
  final from = (await db.info()).schemaVersion;
  checkSchema(from, ordered);
  final applied = <int>[];
  for (final step in ordered) {
    if (step.version <= from) continue;
    try {
      final changed = await db.transaction((tx) async {
        final current =
            (await tx.query('pragma user_version')).single['user_version']
                as int;
        checkSchema(current, ordered);
        if (step.version <= current) return false;
        for (final statement in step.statements) {
          await tx.exec(statement);
        }
        await tx.exec('pragma user_version = ${step.version}');
        return true;
      });
      if (changed) applied.add(step.version);
    } catch (e) {
      final error = toLocalDbError(e);
      throw LocalDbError(
        error.code,
        'Migration ${step.version} "${step.name}" failed: ${error.message}',
        sqliteCode: error.sqliteCode,
        cause: e,
      );
    }
  }
  return (from: from, to: (await db.info()).schemaVersion, applied: applied);
}
