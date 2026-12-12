import 'dart:async';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_sqlite/molecule_sqlite.dart';
import 'package:sqlite3/common.dart' show SqliteException;

void main() {
  late Directory directory;
  late SqlDatabaseProvider provider;
  const migrations = <SqlMigration>[
    (
      version: 2,
      name: 'payload',
      statements: ['alter table notes add column payload blob'],
    ),
    (
      version: 1,
      name: 'notes',
      statements: [
        'create table notes(id integer primary key, title text unique)',
      ],
    ),
  ];
  setUp(() async {
    directory = await Directory.systemTemp.createTemp('molecule-sql-');
    setProvider(sqlDatabaseBond, SQLiteProvider(directory: directory.uri));
    provider = getProvider(sqlDatabaseBond);
  });
  tearDown(() async {
    await provider.destroy('user');
    await directory.delete(recursive: true);
    reset();
  });

  test('SQLite migrations, typed values, batch rollback and reopen persist on disk', () async {
    final db = await provider.open('user', migrations: migrations);
    final info = await db.info();
    expect(info.backend, 'native');
    expect(info.schemaVersion, 2);
    expect(info.engine, startsWith('SQLite 3.'));
    expect(info.persistent, isTrue);
    expect(info.supersededBackends, isEmpty);
    final inserted = await db.exec(
      'insert into notes(title,payload) values(:title,:payload)',
      {
        ':title': "one's",
        ':payload': Uint8List.fromList([0, 255]),
      },
    );
    expect(inserted, (changes: 1, lastInsertRowId: 1));
    expect(
      await db.execMany('insert into notes(title) values(?)', [
        ['a'],
        ['b'],
      ]),
      (changes: 2, lastInsertRowId: 3),
    );
    await expectLater(
      db.execMany('insert into notes(title) values(?)', [
        ['c'],
        ['a'],
      ]),
      throwsA(
        isA<LocalDbError>()
            .having((e) => e.code, 'code', 'sql')
            .having((e) => e.cause, 'cause', isA<SqliteException>()),
      ),
    );
    await db.close();
    expect(directory.listSync(), isNotEmpty);
    final reopened = await provider.open('user', migrations: migrations);
    expect(
      await reopened.query(
        'select title,payload from notes where id>=? order by id',
        [1],
      ),
      [
        {
          'title': "one's",
          'payload': [0, 255],
        },
        {'title': 'a', 'payload': null},
        {'title': 'b', 'payload': null},
      ],
    );
    await expectLater(
      reopened.query('select ?', [9007199254740992]),
      throwsA(isA<LocalDbError>().having((e) => e.code, 'code', 'invalid')),
    );
    await expectLater(
      reopened.query('select ?', [true]),
      throwsA(isA<LocalDbError>().having((e) => e.code, 'code', 'invalid')),
    );
    await reopened.close();
  });

  test('transactions serialize handles, roll back failures and invalidate escaped executors', () async {
    final db = await provider.open('user', migrations: migrations);
    final other = await provider.open('user');
    final release = Completer<void>();
    final started = Completer<void>();
    late SqlExecutor escaped;
    final task = db.transaction((tx) async {
      escaped = tx;
      await tx.exec("insert into notes(title) values('pending')");
      started.complete();
      await release.future;
      throw StateError('cancel');
    });
    await started.future;
    final query = other.query('select * from notes');
    release.complete();
    await expectLater(task, throwsStateError);
    expect(await query, isEmpty);
    await expectLater(
      escaped.query('select 1'),
      throwsA(isA<LocalDbError>().having((e) => e.code, 'code', 'closed')),
    );
    final event = expectLater(other.destroyed, emits(null));
    await db.destroy();
    await event;
    await expectLater(
      other.query('select 1'),
      throwsA(isA<LocalDbError>().having((e) => e.code, 'code', 'closed')),
    );
    expect(directory.listSync(), isEmpty);
    final fresh = await provider.open('user');
    expect((await fresh.info()).schemaVersion, 0);
    await fresh.close();
  });

  test(
    'failed migrations leave both schema and user version unchanged',
    () async {
      // A failing first migration rolls back its own statements and leaves version 0.
      await expectLater(
        provider.open(
          'user',
          migrations: const [
            (
              version: 1,
              name: 'bad-initial',
              statements: [
                'create table ghost(id integer)',
                'select * from missing',
              ],
            ),
          ],
        ),
        throwsA(
          isA<LocalDbError>()
              .having((e) => e.code, 'code', 'sql')
              .having((e) => e.message, 'message', contains('bad-initial')),
        ),
      );
      final clean = await provider.open('user');
      expect((await clean.info()).schemaVersion, 0);
      expect(
        await clean.query("select name from sqlite_master where name='ghost'"),
        isEmpty,
      );
      await clean.close();

      // Each version checkpoints in its own transaction: v1 & v2 stay committed
      // when v3 fails, while v3 leaves its own schema and version unchanged.
      await expectLater(
        provider.open(
          'user',
          migrations: [
            ...migrations,
            (
              version: 3,
              name: 'bad-v3',
              statements: [
                'create table ghost_v3(id integer)',
                'select * from missing',
              ],
            ),
          ],
        ),
        throwsA(
          isA<LocalDbError>()
              .having((e) => e.code, 'code', 'sql')
              .having((e) => e.message, 'message', contains('bad-v3')),
        ),
      );
      final db = await provider.open('user');
      expect((await db.info()).schemaVersion, 2);
      expect(
        await db.query("select name from sqlite_master where name='notes'"),
        hasLength(1),
      );
      expect(
        await db.query("select name from sqlite_master where name='ghost_v3'"),
        isEmpty,
      );
      await db.close();
    },
  );
  test(
    'older builds reject newer schemas without mutating persisted data',
    () async {
      final db = await provider.open('user', migrations: migrations);
      await db.exec("insert into notes(title) values('safe')");
      await db.close();
      await expectLater(
        provider.open('user', migrations: [migrations.last]),
        throwsA(
          isA<LocalDbError>().having((e) => e.code, 'code', 'schema-too-new'),
        ),
      );
      final current = await provider.open('user');
      final info = await current.info();
      expect(info.schemaVersion, 2);
      expect(info.role, 'owner');
      expect(info.attempts.single.ok, isTrue);
      expect(
        (await current.query('select title from notes')).single['title'],
        'safe',
      );
      final event = expectLater(
        current.events,
        emits((type: 'destroyed', role: null)),
      );
      await current.destroy();
      await event;
    },
  );
  test('incremental migrations checkpoint each step, reject duplicates and roll back failed versions', () async {
    final db = await provider.open('user');
    await expectLater(
      runMigrations(db, [migrations.first, migrations.first]),
      throwsA(isA<LocalDbError>().having((e) => e.code, 'code', 'invalid')),
    );
    await expectLater(
      runMigrations(db, [
        ...migrations,
        (
          version: 4,
          name: 'broken',
          statements: ['create table scratch(id integer)', 'bad syntax'],
        ),
      ]),
      throwsA(
        isA<LocalDbError>()
            .having((e) => e.code, 'code', 'sql')
            .having((e) => e.message, 'name', contains('broken')),
      ),
    );
    expect((await db.info()).schemaVersion, 2);
    expect(
      await db.query("select name from sqlite_master where name='scratch'"),
      isEmpty,
    );
    final result = await runMigrations(db, [
      ...migrations,
      (
        version: 4,
        name: 'fixed',
        statements: ['create table scratch(id integer)'],
      ),
    ]);
    expect(result.from, 2);
    expect(result.to, 4);
    expect(result.applied, [4]);
    await db.close();
  });
  test(
    'SQLite wire errors preserve extended result codes without bound values',
    () {
      final e = SqliteException(
        extendedResultCode: 269,
        message: 'full',
        parametersToStatement: ['private'],
      );
      final result = toLocalDbError(e);
      expect(result.code, 'quota-exceeded');
      expect(isQuotaError(e), isTrue);
      expect(isQuotaError(result), isTrue);
      expect(isQuotaError(StateError('QuotaExceededError: disk full')), isTrue);
      expect(isQuotaError(StateError('other')), isFalse);
      expect(describeError(e), 'full');
      expect(describeError(e), isNot(contains('private')));
      expect(result.toJson().toString(), isNot(contains('private')));
      final wire = toWire(e);
      expect(wire['code'], 'quota-exceeded');
      expect(fromWire(wire).sqliteCode, 269);
      expect(LocalDbError.fromJson(result.toJson()).sqliteCode, 269);
      expect(toLocalDbError(result), same(result));
    },
  );

  test('top-level local database bond helpers open, destroy, estimate and report unavailable when unbonded', () async {
    reset();
    expect(hasLocalDatabaseProvider(), isFalse);
    expect(
      getLocalDatabaseProvider,
      throwsA(isA<LocalDbError>().having((e) => e.code, 'code', 'unavailable')),
    );

    setLocalDatabaseProvider(SQLiteProvider(directory: directory.uri));
    expect(hasLocalDatabaseProvider(), isTrue);
    expect(getLocalDatabaseProvider(), isA<SQLiteProvider>());

    final estimate = await estimateLocalStorage();
    expect(estimate.supported, isFalse);
    final persistence = await requestLocalPersistence();
    expect(persistence, (supported: false, persisted: false));

    final db = await openLocalDatabase('user', migrations: migrations);
    final seen = <DatabaseEvent>[];
    final unsubscribe = db.subscribe(seen.add);
    await db.exec("insert into notes(title) values('bonded')");
    expect(
      (await db.query('select title from notes')).single['title'],
      'bonded',
    );
    await destroyLocalDatabase('user');
    await Future<void>.delayed(Duration.zero);
    expect(seen, [(type: 'destroyed', role: null)]);
    unsubscribe();
  });
}
