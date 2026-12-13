import 'contracts.dart';
import 'migrations.dart';

/// Ordered web storage backends supported by the SQLite WASM bond.
enum WebDatabaseBackend { opfs, indexeddb, memory }

/// Default fallback order: OPFS -> IndexedDB -> in-memory.
const List<WebDatabaseBackend> defaultWebBackends = <WebDatabaseBackend>[
  WebDatabaseBackend.opfs,
  WebDatabaseBackend.indexeddb,
  WebDatabaseBackend.memory,
];

/// Test-only failure switches used to exercise backend fallback paths cleanly.
final class SqliteWasmSimulate {
  const SqliteWasmSimulate({
    this.opfsBlocked = false,
    this.indexedDbBlocked = false,
  });

  final bool opfsBlocked;
  final bool indexedDbBlocked;
}

/// Browser feature flags captured before probing backends.
final class StorageFeatures {
  const StorageFeatures({
    required this.secureContext,
    required this.workers,
    required this.webAssembly,
    required this.opfsApi,
    required this.indexedDbApi,
    required this.webLocks,
    required this.broadcastChannel,
  });

  final bool secureContext;
  final bool workers;
  final bool webAssembly;
  final bool opfsApi;
  final bool indexedDbApi;
  final bool webLocks;
  final bool broadcastChannel;
}

/// Diagnostic report returned by `SqliteWasmProvider.probe()`.
final class StorageProbe {
  const StorageProbe({
    required this.features,
    this.database,
    this.error,
    required this.estimate,
    required this.summary,
  });

  final StorageFeatures features;
  final SqlDatabaseInfo? database;
  final String? error;
  final LocalStorageEstimate estimate;
  final String summary;
}

/// Formats the single-line summary matching upstream `SqliteWasmDatabaseProvider.probe()`.
String formatProbeSummary({
  SqlDatabaseInfo? database,
  String? error,
  required LocalStorageEstimate estimate,
}) {
  final String databaseLine;
  if (error != null || database == null) {
    databaseLine = 'database: none (${error ?? 'unknown'})';
  } else {
    final failed = database.attempts
        .where((attempt) => !attempt.ok)
        .map(
          (attempt) =>
              '${attempt.backend} failed: ${attempt.error ?? 'unknown'}',
        )
        .join('; ');
    final persistentLabel = database.persistent ? '' : ' (NOT persistent)';
    final ftsLabel = database.fts5 ? 'yes' : 'no';
    final whyLabel = failed.isEmpty ? '' : ' [$failed]';
    databaseLine =
        'database: ${database.backend}$persistentLabel on ${database.engine}, fts5 $ftsLabel$whyLabel';
  }

  final String storageLine;
  if (estimate.supported) {
    final usedKiB = ((estimate.usage ?? 0) / 1024).round();
    final persistedLabel = estimate.persisted == null
        ? 'unknown'
        : estimate.persisted!
        ? 'yes'
        : 'no';
    storageLine = 'storage: $usedKiB KiB used, persisted $persistedLabel';
  } else {
    storageLine = 'storage: not reported';
  }
  return '$databaseLine | $storageLine';
}

/// Underlying SQLite engine opened on one storage backend.
abstract interface class SqlBackendEngine {
  String get backend;
  bool get persistent;
  String get engine;
  bool get fts5;
  int get schemaVersion;
  set schemaVersion(int version);

  Future<SqlRunResult> exec(String sql, [Object? params]);
  Future<SqlRunResult> execMany(String sql, List<List<Object?>> parameterSets);
  Future<List<SqlRow>> query(String sql, [Object? params]);
  Future<void> flush();
  Future<void> close();
  Future<void> destroy();
}

/// Result of backend capability detection and write/read-back proof.
final class BackendSelectionResult {
  const BackendSelectionResult({
    required this.engine,
    required this.attempts,
    required this.supersededBackends,
  });

  final SqlBackendEngine engine;
  final List<DatabaseAttempt> attempts;
  final List<String> supersededBackends;
}

typedef BackendOpener = Future<SqlBackendEngine> Function(
  WebDatabaseBackend backend,
);
typedef LowerBackendCheck = Future<bool> Function(WebDatabaseBackend backend);
typedef LowerBackendRemover = Future<void> Function(WebDatabaseBackend backend);
typedef WriteProofCallback = Future<void> Function(SqlBackendEngine engine);

/// Default write/read-back proof verifying the backend can persist and read
/// back a SQLite write without throwing quota or read-only errors.
Future<void> defaultWriteReadBackProof(SqlBackendEngine engine) async {
  const marker = 'mol_probe_ok';
  await engine.exec('BEGIN IMMEDIATE');
  try {
    await engine.exec(
      'CREATE TABLE IF NOT EXISTS _molecule_probe (id INTEGER PRIMARY KEY, val TEXT)',
    );
    await engine.exec(
      'INSERT OR REPLACE INTO _molecule_probe (id, val) VALUES (1, ?)',
      <Object?>[marker],
    );
    final rows = await engine.query(
      'SELECT val FROM _molecule_probe WHERE id = 1',
    );
    if (rows.isEmpty || rows.single['val'] != marker) {
      throw const LocalDbError(
        'unavailable',
        'Backend failed write/read-back verification.',
      );
    }
    await engine.exec('DROP TABLE _molecule_probe');
    await engine.exec('COMMIT');
    await engine.flush();
  } catch (error) {
    try {
      await engine.exec('ROLLBACK');
    } catch (_) {
      // Original verification failure takes precedence.
    }
    rethrow;
  }
}

/// Attempts [backends] in order until one opens, passes write/read-back proof,
/// and applies the `supersede` policy for lower-priority remnants.
Future<BackendSelectionResult> selectWebBackend({
  required List<WebDatabaseBackend> backends,
  required BackendOpener openBackend,
  bool supersede = true,
  SqliteWasmSimulate? simulate,
  LowerBackendCheck? hasLowerBackend,
  LowerBackendRemover? removeLowerBackend,
  WriteProofCallback? verifyWrite,
  List<DatabaseAttempt> priorAttempts = const [],
}) async {
  final attempts = <DatabaseAttempt>[...priorAttempts];
  final proof = verifyWrite ?? defaultWriteReadBackProof;

  for (final backend in backends) {
    final timer = Stopwatch()..start();
    SqlBackendEngine? opened;
    try {
      if (backend == WebDatabaseBackend.opfs && simulate?.opfsBlocked == true) {
        throw const LocalDbError(
          'unavailable',
          'SecurityError: OPFS access blocked (simulated)',
        );
      }
      if (backend == WebDatabaseBackend.indexeddb &&
          simulate?.indexedDbBlocked == true) {
        throw const LocalDbError(
          'unavailable',
          'SecurityError: IndexedDB access blocked (simulated)',
        );
      }
      opened = await openBackend(backend);
      await proof(opened);

      final superseded = <String>[];
      if (backend == WebDatabaseBackend.opfs && hasLowerBackend != null) {
        final hasIdb = await hasLowerBackend(WebDatabaseBackend.indexeddb);
        if (hasIdb) {
          if (supersede) {
            await removeLowerBackend?.call(WebDatabaseBackend.indexeddb);
          } else {
            superseded.add(WebDatabaseBackend.indexeddb.name);
          }
        }
      }

      attempts.add((
        backend: backend.name,
        ok: true,
        milliseconds: timer.elapsedMilliseconds,
        error: null,
      ));
      return BackendSelectionResult(
        engine: opened,
        attempts: List<DatabaseAttempt>.unmodifiable(attempts),
        supersededBackends: List<String>.unmodifiable(superseded),
      );
    } catch (error) {
      if (opened != null) {
        try {
          await opened.close();
        } catch (_) {
          // Best-effort cleanup of failed backend handle.
        }
      }
      attempts.add((
        backend: backend.name,
        ok: false,
        milliseconds: timer.elapsedMilliseconds,
        error: describeError(error),
      ));
    }
  }

  final tried = attempts
      .map((a) => '${a.backend}: ${a.error ?? 'failed'}')
      .join('; ');
  throw LocalDbError(
    'unavailable',
    'No local database backend could be opened (${tried.isEmpty ? 'none allowed' : tried}).',
  );
}
