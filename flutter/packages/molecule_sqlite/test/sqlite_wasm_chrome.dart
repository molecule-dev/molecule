import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_sqlite/web_sqlite_wasm.dart';

void main() {
  const origin = String.fromEnvironment('SQLITE_WASM_ORIGIN');
  final moduleUri = Uri.parse('$origin/index.mjs');
  final wasmUri = Uri.parse('$origin/sqlite3.wasm');

  const migrations = <SqlMigration>[
    (
      version: 1,
      name: 'notes_and_fts',
      statements: [
        'CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL, payload BLOB)',
        'CREATE VIRTUAL TABLE notes_fts USING fts5(title)',
      ],
    ),
  ];

  test('SqliteWasmProvider probes OPFS, persists SQLite WASM + FTS5 queries across reopen, and reports storage estimate in Chrome', () async {
    final provider = createSqliteWasmProvider(
      namespace: 'chrome_opfs_test',
      moduleUri: moduleUri,
      wasmUri: wasmUri,
    );
    addTearDown(() => provider.destroy('user-1'));

    final probe = await provider.probe();
    expect(probe.error, isNull);
    expect(probe.database, isNotNull);
    expect(probe.database!.backend, 'opfs');
    expect(probe.database!.persistent, isTrue);
    expect(probe.database!.fts5, isTrue);
    expect(probe.features.webAssembly, isTrue);
    expect(probe.features.opfsApi, isTrue);
    expect(probe.features.webLocks, isTrue);
    expect(probe.features.broadcastChannel, isTrue);
    expect(probe.estimate.supported, isTrue);
    expect(probe.summary, contains('database: opfs on sqlite-wasm'));
    expect(probe.summary, contains('fts5 yes'));

    final est = await provider.estimate();
    expect(est.supported, isTrue);
    final persistence = await provider.requestPersistence();
    expect(persistence.supported, isTrue);

    final db = await provider.open('user-1', migrations: migrations);
    final info = await db.info();
    expect(info.backend, 'opfs');
    expect(info.schemaVersion, 1);
    expect(info.fts5, isTrue);

    final inserted = await db.exec(
      'INSERT INTO notes(title, payload) VALUES (?, ?)',
      <Object?>[
        'offline café',
        Uint8List.fromList([1, 2, 255]),
      ],
    );
    expect(inserted.changes, 1);
    await db.exec("INSERT INTO notes_fts(title) VALUES ('offline café')");
    await db.close();

    final reopened = await provider.open('user-1', migrations: migrations);
    final rows = await reopened.query('SELECT title, payload FROM notes');
    expect(rows, [
      {
        'title': 'offline café',
        'payload': [1, 2, 255],
      },
    ]);
    final hits = await reopened.query(
      "SELECT title FROM notes_fts WHERE notes_fts MATCH 'offline'",
    );
    expect(hits, [
      {'title': 'offline café'},
    ]);
    await reopened.destroy();
  });

  test('SqliteWasmProvider falls back through IndexedDB and memory under simulate switches and honors supersede true/false in Chrome', () async {
    const ns = 'chrome_fallback_test';
    const dbName = 'acct-fallback';

    // Step 1: OPFS blocked -> falls back to IndexedDB and persists across reopen.
    final idbProvider = SqliteWasmProvider(
      namespace: ns,
      simulate: const SqliteWasmSimulate(opfsBlocked: true),
      moduleUri: moduleUri,
      wasmUri: wasmUri,
    );
    addTearDown(() => idbProvider.destroy(dbName));

    final idbDb = await idbProvider.open(dbName, migrations: migrations);
    final idbInfo = await idbDb.info();
    expect(idbInfo.backend, 'indexeddb');
    expect(idbInfo.persistent, isTrue);
    expect(idbInfo.attempts.map((a) => (a.backend, a.ok)), [
      ('opfs', false),
      ('indexeddb', true),
    ]);
    await idbDb.exec('INSERT INTO notes(title) VALUES (?)', <Object?>[
      'saved-in-idb',
    ]);
    await idbDb.close();

    final idbReopened = await idbProvider.open(dbName, migrations: migrations);
    expect(
      (await idbReopened.query('SELECT title FROM notes')).single['title'],
      'saved-in-idb',
    );
    await idbReopened.close();

    // Step 2: Re-open on OPFS with supersede: false -> keeps IDB copy and reports it.
    final keepProvider = SqliteWasmProvider(
      namespace: ns,
      supersede: false,
      moduleUri: moduleUri,
      wasmUri: wasmUri,
    );
    final keptDb = await keepProvider.open(dbName, migrations: migrations);
    final keptInfo = await keptDb.info();
    expect(keptInfo.backend, 'opfs');
    expect(keptInfo.supersededBackends, ['indexeddb']);
    await keptDb.close();

    // Step 3: Re-open on OPFS with supersede: true -> removes stale IDB copy.
    final cleanProvider = SqliteWasmProvider(
      namespace: ns,
      supersede: true,
      moduleUri: moduleUri,
      wasmUri: wasmUri,
    );
    final cleanDb = await cleanProvider.open(dbName, migrations: migrations);
    expect((await cleanDb.info()).supersededBackends, isEmpty);
    await cleanDb.close();

    // Confirm supersede: false now reports no stale IDB copy remaining.
    final recheck = await keepProvider.open(dbName, migrations: migrations);
    expect((await recheck.info()).supersededBackends, isEmpty);
    await recheck.destroy();

    // Step 4: Both OPFS and IndexedDB blocked -> falls back to non-persistent memory.
    final memProvider = SqliteWasmProvider(
      namespace: ns,
      simulate: const SqliteWasmSimulate(
        opfsBlocked: true,
        indexedDbBlocked: true,
      ),
      moduleUri: moduleUri,
      wasmUri: wasmUri,
    );
    final memDb = await memProvider.open('mem-only', migrations: migrations);
    final memInfo = await memDb.info();
    expect(memInfo.backend, 'memory');
    expect(memInfo.persistent, isFalse);
    expect(memInfo.attempts.map((a) => (a.backend, a.ok)), [
      ('opfs', false),
      ('indexeddb', false),
      ('memory', true),
    ]);
    await memDb.exec("INSERT INTO notes(title) VALUES ('ephemeral')");
    expect(
      (await memDb.query('SELECT title FROM notes')).single['title'],
      'ephemeral',
    );
    await memDb.close();
  });

  test('SqliteWasmProvider coordinates owner and follower handles over browser Web Locks and BroadcastChannel in Chrome', () async {
    final provider = SqliteWasmProvider(
      namespace: 'chrome_coord_test',
      moduleUri: moduleUri,
      wasmUri: wasmUri,
    );
    addTearDown(() => provider.destroy('multi-tab'));

    final owner = await provider.open('multi-tab', migrations: migrations);
    final follower = await provider.open('multi-tab', migrations: migrations);

    expect((await owner.info()).role, 'owner');
    expect((await follower.info()).role, 'follower');

    // Follower writes & reads through BroadcastChannel to owner.
    await follower.exec(
      'INSERT INTO notes(title, payload) VALUES (?, ?)',
      <Object?>[
        'via-channel',
        Uint8List.fromList([42, 99]),
      ],
    );
    expect(await owner.query('SELECT title, payload FROM notes'), [
      {
        'title': 'via-channel',
        'payload': [42, 99],
      },
    ]);

    // Closing owner promotes follower via real navigator.locks and emits owner-changed.
    final promoted = follower.events.firstWhere(
      (e) => e.type == 'owner-changed',
    );
    await owner.close();
    expect(await promoted, (type: 'owner-changed', role: 'owner'));
    expect((await follower.info()).role, 'owner');

    // Re-attach a third handle and verify destroy broadcasts to follower.
    final third = await provider.open('multi-tab', migrations: migrations);
    expect((await third.info()).role, 'follower');
    final thirdDestroyed = third.events.firstWhere(
      (e) => e.type == 'destroyed',
    );
    await follower.destroy();
    expect(await thirdDestroyed, (type: 'destroyed', role: null));
  });
}
