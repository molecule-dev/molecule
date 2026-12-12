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
      throwsA(isA<SqliteException>()),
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
      throwsRangeError,
    );
    await expectLater(reopened.query('select ?', [true]), throwsArgumentError);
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
    await expectLater(escaped.query('select 1'), throwsStateError);
    final event = expectLater(other.destroyed, emits(null));
    await db.destroy();
    await event;
    await expectLater(other.query('select 1'), throwsStateError);
    expect(directory.listSync(), isEmpty);
    final fresh = await provider.open('user');
    expect((await fresh.info()).schemaVersion, 0);
    await fresh.close();
  });

  test(
    'failed migrations leave both schema and user version unchanged',
    () async {
      await expectLater(
        provider.open(
          'user',
          migrations: [
            ...migrations,
            (version: 3, name: 'bad', statements: ['select * from missing']),
          ],
        ),
        throwsA(isA<SqliteException>()),
      );
      final db = await provider.open('user');
      expect((await db.info()).schemaVersion, 0);
      expect(
        await db.query("select name from sqlite_master where name='notes'"),
        isEmpty,
      );
      await db.close();
    },
  );
}
