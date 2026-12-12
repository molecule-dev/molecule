import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_sqlite/molecule_sqlite.dart';
import 'package:sqlite3/sqlite3.dart' as native_sqlite;

final class _DiskBackedEngine implements SqlBackendEngine {
  _DiskBackedEngine({
    required this.db,
    required this.backend,
    required this.persistent,
    this.failWrites = false,
    this.onDestroy,
  });

  final native_sqlite.Database db;
  @override
  final String backend;
  @override
  final bool persistent;
  final bool failWrites;
  final Future<void> Function()? onDestroy;

  bool _closed = false;

  @override
  String get engine => 'sqlite3 ${native_sqlite.sqlite3.version.libVersion}';

  @override
  bool get fts5 =>
      db
          .select("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS f")
          .single['f'] ==
      1;

  @override
  int get schemaVersion => db.userVersion;

  @override
  set schemaVersion(int version) => db.userVersion = version;

  native_sqlite.StatementParameters _params(Object? params) => switch (params) {
    null => const native_sqlite.StatementParameters([]),
    List<Object?> list => native_sqlite.StatementParameters(list),
    Map<String, Object?> map => native_sqlite.StatementParameters.named(map),
    _ => throw const LocalDbError('invalid', 'Unsupported params'),
  };

  @override
  Future<SqlRunResult> exec(String sql, [Object? params]) async {
    if (_closed) throw const LocalDbError('closed', 'Closed');
    if (failWrites &&
        RegExp(
          r'^\s*(CREATE|INSERT|UPDATE|DELETE)',
          caseSensitive: false,
        ).hasMatch(sql)) {
      throw const LocalDbError('quota-exceeded', 'QuotaExceededError: full');
    }
    try {
      if (params == null) {
        db.execute(sql);
      } else {
        final stmt = db.prepare(sql);
        try {
          stmt.executeWith(_params(params));
        } finally {
          stmt.close();
        }
      }
      return (changes: db.updatedRows, lastInsertRowId: db.lastInsertRowId);
    } catch (error) {
      throw toLocalDbError(error);
    }
  }

  @override
  Future<SqlRunResult> execMany(
    String sql,
    List<List<Object?>> parameterSets,
  ) async {
    if (_closed) throw const LocalDbError('closed', 'Closed');
    final stmt = db.prepare(sql);
    var changes = 0;
    try {
      for (final set in parameterSets) {
        stmt.executeWith(_params(set));
        changes += db.updatedRows;
      }
      return (changes: changes, lastInsertRowId: db.lastInsertRowId);
    } catch (error) {
      throw toLocalDbError(error);
    } finally {
      stmt.close();
    }
  }

  @override
  Future<List<SqlRow>> query(String sql, [Object? params]) async {
    if (_closed) throw const LocalDbError('closed', 'Closed');
    final stmt = db.prepare(sql);
    try {
      return [
        for (final row in stmt.selectWith(_params(params)))
          Map<String, Object?>.of(row),
      ];
    } catch (error) {
      throw toLocalDbError(error);
    } finally {
      stmt.close();
    }
  }

  @override
  Future<void> flush() async {}

  @override
  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    db.close();
  }

  @override
  Future<void> destroy() async {
    await close();
    await onDestroy?.call();
  }
}

void main() {
  test('validateNamespace, storageKey and databaseNamesFor derive deterministic case-safe identifiers', () {
    expect(validateNamespace('  my_app-1  '), 'my_app-1');
    expect(
      () => validateNamespace(''),
      throwsA(isA<LocalDbError>().having((e) => e.code, 'code', 'invalid')),
    );
    expect(
      () => validateNamespace('UpperCase'),
      throwsA(isA<LocalDbError>().having((e) => e.code, 'code', 'invalid')),
    );
    expect(
      () => validateNamespace('bad/slash'),
      throwsA(isA<LocalDbError>().having((e) => e.code, 'code', 'invalid')),
    );

    expect(storageKey('user-123'), 'user-123');
    expect(storageKey('User-123'), startsWith('x-'));
    expect(storageKey('x-literal'), startsWith('x-'));
    expect(storageKey('café'), startsWith('x-'));
    expect(storageKey('User-123'), isNot(storageKey('user-123')));
    expect(
      () => storageKey(''),
      throwsA(isA<LocalDbError>().having((e) => e.code, 'code', 'invalid')),
    );
    expect(
      () => storageKey('a' * 101),
      throwsA(isA<LocalDbError>().having((e) => e.code, 'code', 'invalid')),
    );

    final names = databaseNamesFor('myapp', 'user-1');
    expect(names.key, 'user-1');
    expect(names.opfsRoot, 'myapp');
    expect(names.opfsSqliteDir, '/myapp/user-1/sqlite');
    expect(names.opfsVfs, 'sahpool-myapp-user-1');
    expect(names.idbSqlite, 'myapp:user-1:sqlite');
    expect(names.ownerLock, 'myapp:user-1:owner');
    expect(names.clientLock('tab1'), 'myapp:user-1:client:tab1');
    expect(names.control, 'myapp:user-1:control');
    expect(names.channel('tab1'), 'myapp:user-1:client:tab1');
  });

  test('selectWebBackend walks opfs -> indexeddb -> memory with write proof, simulate switches and supersede policy', () async {
    // Simulate OPFS blocked -> falls back to indexeddb cleanly.
    final idbResult = await selectWebBackend(
      backends: defaultWebBackends,
      simulate: const SqliteWasmSimulate(opfsBlocked: true),
      openBackend: (backend) async => _DiskBackedEngine(
        db: native_sqlite.sqlite3.openInMemory(),
        backend: backend.name,
        persistent: backend != WebDatabaseBackend.memory,
      ),
    );
    addTearDown(idbResult.engine.close);
    expect(idbResult.engine.backend, 'indexeddb');
    expect(idbResult.engine.persistent, isTrue);
    expect(idbResult.attempts.map((a) => (a.backend, a.ok)), [
      ('opfs', false),
      ('indexeddb', true),
    ]);

    // Write/read-back proof failure on OPFS and IndexedDB falls back to memory.
    final memResult = await selectWebBackend(
      backends: defaultWebBackends,
      openBackend: (backend) async => _DiskBackedEngine(
        db: native_sqlite.sqlite3.openInMemory(),
        backend: backend.name,
        persistent: backend != WebDatabaseBackend.memory,
        failWrites: backend != WebDatabaseBackend.memory,
      ),
    );
    addTearDown(memResult.engine.close);
    expect(memResult.engine.backend, 'memory');
    expect(memResult.engine.persistent, isFalse);
    expect(memResult.attempts.map((a) => (a.backend, a.ok)), [
      ('opfs', false),
      ('indexeddb', false),
      ('memory', true),
    ]);

    // Supersede policy: false retains lower backend and reports it; true deletes it.
    var staleIdbExists = true;
    final kept = await selectWebBackend(
      backends: defaultWebBackends,
      supersede: false,
      hasLowerBackend: (b) async =>
          b == WebDatabaseBackend.indexeddb && staleIdbExists,
      removeLowerBackend: (b) async {
        if (b == WebDatabaseBackend.indexeddb) staleIdbExists = false;
      },
      openBackend: (backend) async => _DiskBackedEngine(
        db: native_sqlite.sqlite3.openInMemory(),
        backend: backend.name,
        persistent: true,
      ),
    );
    addTearDown(kept.engine.close);
    expect(kept.supersededBackends, ['indexeddb']);
    expect(staleIdbExists, isTrue);

    final cleaned = await selectWebBackend(
      backends: defaultWebBackends,
      supersede: true,
      hasLowerBackend: (b) async =>
          b == WebDatabaseBackend.indexeddb && staleIdbExists,
      removeLowerBackend: (b) async {
        if (b == WebDatabaseBackend.indexeddb) staleIdbExists = false;
      },
      openBackend: (backend) async => _DiskBackedEngine(
        db: native_sqlite.sqlite3.openInMemory(),
        backend: backend.name,
        persistent: true,
      ),
    );
    addTearDown(cleaned.engine.close);
    expect(cleaned.supersededBackends, isEmpty);
    expect(staleIdbExists, isFalse);

    // All backends blocked throws unavailable.
    await expectLater(
      selectWebBackend(
        backends: const [WebDatabaseBackend.opfs, WebDatabaseBackend.indexeddb],
        simulate: const SqliteWasmSimulate(
          opfsBlocked: true,
          indexedDbBlocked: true,
        ),
        openBackend: (backend) async => _DiskBackedEngine(
          db: native_sqlite.sqlite3.openInMemory(),
          backend: backend.name,
          persistent: true,
        ),
      ),
      throwsA(isA<LocalDbError>().having((e) => e.code, 'code', 'unavailable')),
    );

    // Probe summary formatting.
    final summary = formatProbeSummary(
      database: (
        name: 'probe',
        backend: 'memory',
        persistent: false,
        engine: 'sqlite-wasm 3.55.0 (memory)',
        fts5: true,
        schemaVersion: 0,
        role: 'owner',
        attempts: memResult.attempts,
        supersededBackends: const [],
      ),
      estimate: (supported: true, usage: 4096, quota: 102400, persisted: false),
    );
    expect(
      summary,
      contains(
        'database: memory (NOT persistent) on sqlite-wasm 3.55.0 (memory), fts5 yes [opfs failed:',
      ),
    );
    expect(summary, contains('| storage: 4 KiB used, persisted no'));
  });

  test('CoordinatedDatabase elects owner and follower tabs, forwards RPCs and transactions, promotes on failover and broadcasts destroy', () async {
    final dir = await Directory.systemTemp.createTemp('molecule-coord-');
    addTearDown(() => dir.delete(recursive: true));
    final dbFile = File.fromUri(dir.uri.resolve('shared.sqlite'));
    final hub = InMemoryCoordinationHub();

    const migrations = <SqlMigration>[
      (
        version: 1,
        name: 'init',
        statements: [
          'CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT, raw BLOB)',
        ],
      ),
    ];

    Future<SqlBackendEngine> openFileBackend(
      WebDatabaseBackend backend,
    ) async => _DiskBackedEngine(
      db: native_sqlite.sqlite3.open(dbFile.path),
      backend: backend.name,
      persistent: true,
      onDestroy: () async {
        if (await dbFile.exists()) await dbFile.delete();
      },
    );

    final tab1 = await CoordinatedDatabase.open(
      namespace: 'app',
      name: 'shared',
      backends: const [WebDatabaseBackend.opfs],
      migrations: migrations,
      openBackend: openFileBackend,
      locks: hub.locks,
      channelFactory: hub.openChannel,
      destroyYield: const Duration(milliseconds: 5),
    );
    final tab2 = await CoordinatedDatabase.open(
      namespace: 'app',
      name: 'shared',
      backends: const [WebDatabaseBackend.opfs],
      migrations: migrations,
      openBackend: openFileBackend,
      locks: hub.locks,
      channelFactory: hub.openChannel,
      destroyYield: const Duration(milliseconds: 5),
    );

    expect((await tab1.info()).role, 'owner');
    expect((await tab2.info()).role, 'follower');

    // Follower writes & queries (including BLOBs) through the owner's single connection.
    await tab2.exec('INSERT INTO items(label, raw) VALUES (?, ?)', <Object?>[
      'from-follower',
      Uint8List.fromList([7, 8, 9]),
    ]);
    final rows = await tab1.query('SELECT label, raw FROM items');
    expect(rows, [
      {
        'label': 'from-follower',
        'raw': [7, 8, 9],
      },
    ]);

    // Owner transaction blocks follower query until commit.
    final txEntered = Completer<void>();
    final txRelease = Completer<void>();
    final ownerTx = tab1.transaction((tx) async {
      await tx.exec("INSERT INTO items(label) VALUES ('in-tx')");
      txEntered.complete();
      await txRelease.future;
    });
    await txEntered.future;
    final followerQuery = tab2.query('SELECT label FROM items ORDER BY id');
    txRelease.complete();
    await ownerTx;
    expect((await followerQuery).map((r) => r['label']), [
      'from-follower',
      'in-tx',
    ]);

    // Closing owner promotes follower to owner and emits owner-changed.
    final tab2Events = <DatabaseEvent>[];
    final unsub = tab2.subscribe(tab2Events.add);
    final promoted = tab2.events.firstWhere(
      (event) => event.type == 'owner-changed',
    );
    await tab1.close();
    expect(await promoted, (type: 'owner-changed', role: 'owner'));
    expect(tab2Events, contains((type: 'owner-changed', role: 'owner')));
    expect((await tab2.info()).role, 'owner');

    // Open a third tab (now follower to tab2) and destroy from tab2.
    final tab3 = await CoordinatedDatabase.open(
      namespace: 'app',
      name: 'shared',
      backends: const [WebDatabaseBackend.opfs],
      migrations: migrations,
      openBackend: openFileBackend,
      locks: hub.locks,
      channelFactory: hub.openChannel,
      destroyYield: const Duration(milliseconds: 5),
    );
    expect((await tab3.info()).role, 'follower');
    final tab3Destroyed = tab3.events.firstWhere(
      (event) => event.type == 'destroyed',
    );
    await tab2.destroy();
    expect(await tab3Destroyed, (type: 'destroyed', role: null));
    expect(await dbFile.exists(), isFalse);
    await expectLater(
      tab3.query('SELECT 1'),
      throwsA(isA<LocalDbError>().having((e) => e.code, 'code', 'closed')),
    );
    unsub();

    // Missing locks/channels skips persistent backends and falls back to memory.
    final uncoordinated = await CoordinatedDatabase.open(
      namespace: 'app',
      name: 'mem-only',
      backends: defaultWebBackends,
      openBackend: (backend) async => _DiskBackedEngine(
        db: native_sqlite.sqlite3.openInMemory(),
        backend: backend.name,
        persistent: backend != WebDatabaseBackend.memory,
      ),
    );
    addTearDown(uncoordinated.close);
    final memInfo = await uncoordinated.info();
    expect(memInfo.backend, 'memory');
    expect(memInfo.persistent, isFalse);
    expect(memInfo.attempts.where((a) => !a.ok).length, 2);
  });
}
