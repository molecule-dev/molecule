import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:sqlite3/common.dart';

import 'connection.dart';
import 'contracts.dart';
import 'migrations.dart';
import 'native.dart' if (dart.library.js_interop) 'web.dart' as platform;

/// Use one provider for a logical application. Every handle for a given name
/// shares a connection and queue, including migrations and close operations.
class SQLiteProvider implements SqlDatabaseProvider {
  SQLiteProvider({this.directory, this.wasmUri});
  final Uri? directory, wasmUri;
  final _slots = <String, _Slot>{};

  _Slot _slot(String name) {
    final bytes = utf8.encode(name);
    if (bytes.isEmpty || bytes.length > 100) {
      throw LocalDbError(
        'invalid',
        'Invalid local database name: expected 1..100 UTF-8 bytes.',
      );
    }
    final filename =
        'molecule-${bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join()}.sqlite';
    return _slots.putIfAbsent(name, () => _Slot(filename));
  }

  @override
  Future<SqlDatabase> open(
    String name, {
    List<SqlMigration> migrations = const [],
  }) {
    final slot = _slot(name);
    return slot.enqueue(() async {
      final timer = Stopwatch()..start();
      final Connection connection;
      try {
        connection = slot.connection ??= await platform.connect(
          slot.filename,
          directory,
          wasmUri,
        );
      } catch (error) {
        throw toLocalDbError(error);
      }
      try {
        final db = connection.db;
        db.execute('pragma foreign_keys=on');
        final steps = orderMigrations(migrations);
        checkSchema(db.userVersion, steps);
        for (final step in steps) {
          if (step.version <= db.userVersion) continue;
          try {
            await slot.atomic((_) async {
              for (final statement in step.statements) {
                db.execute(statement);
              }
              db.userVersion = step.version;
            });
          } catch (error) {
            final normalized = toLocalDbError(error);
            throw LocalDbError(
              normalized.code,
              'Migration ${step.version} "${step.name}" failed: ${normalized.message}',
              sqliteCode: normalized.sqliteCode,
              cause: error,
            );
          }
        }
        final handle = _Handle(this, name, slot, timer.elapsedMilliseconds);
        slot.handles.add(handle);
        return handle;
      } catch (error) {
        if (slot.handles.isEmpty) await slot.close();
        throw toLocalDbError(error);
      }
    });
  }

  @override
  Future<void> destroy(String name) {
    final slot = _slot(name);
    return slot.enqueue(() async {
      await slot.close();
      for (final handle in slot.handles) {
        handle._emitDestroyed();
      }
      slot.handles.clear();
      try {
        await platform.remove(slot.filename, directory);
      } catch (error) {
        throw toLocalDbError(error);
      }
    });
  }

  @override
  Future<LocalStorageEstimate> estimate() => platform.estimate();

  @override
  Future<LocalPersistenceResult> requestPersistence() =>
      platform.requestPersistence();
}

class _Slot {
  _Slot(this.filename);
  final String filename;
  final handles = <_Handle>{};
  Connection? connection;
  Future<void> _tail = Future.value();
  Future<T> enqueue<T>(Future<T> Function() task) {
    if (Zone.current[this] == true) {
      throw const LocalDbError(
        'invalid',
        'Use the transaction executor inside a transaction',
      );
    }
    final next = _tail.then((_) => task());
    // An error belongs to the submitting caller and cannot cancel other work.
    _tail = next.then<void>((_) {}, onError: (Object _, StackTrace _) {});
    return next;
  }

  Future<T> atomic<T>(Future<T> Function(SqlExecutor tx) task) async {
    final current = connection!;
    final db = current.db;
    final tx = _Executor(db);
    try {
      db.execute('begin immediate');
    } catch (error) {
      throw toLocalDbError(error);
    }
    try {
      final result = await runZoned(() => task(tx), zoneValues: {this: true});
      try {
        db.execute('commit');
        await current.flush?.call();
      } catch (error) {
        throw toLocalDbError(error);
      }
      return result;
    } catch (_) {
      if (!db.autocommit) {
        try {
          db.execute('rollback');
        } catch (_) {
          // Original failure takes precedence over rollback cleanup.
        }
      }
      rethrow;
    } finally {
      tx.closed = true;
    }
  }

  Future<void> close() async {
    final current = connection;
    connection = null;
    await current?.close();
  }
}

class _Handle implements SqlDatabase {
  _Handle(this._owner, this.name, this._slot, this._elapsed);
  final int _elapsed;
  final SQLiteProvider _owner;
  @override
  final String name;
  final _Slot _slot;
  final _destroyed = StreamController<void>.broadcast();
  final _events = StreamController<DatabaseEvent>.broadcast();

  void _emitDestroyed() {
    if (!_events.isClosed) {
      _events.add((type: 'destroyed', role: null));
      unawaited(_events.close());
    }
    if (!_destroyed.isClosed) {
      _destroyed.add(null);
      unawaited(_destroyed.close());
    }
  }

  @override
  Stream<void> get destroyed => _destroyed.stream;

  @override
  Stream<DatabaseEvent> get events => _events.stream;

  @override
  void Function() subscribe(void Function(DatabaseEvent event) listener) {
    final sub = _events.stream.listen(listener);
    return () => unawaited(sub.cancel());
  }

  Future<T> _run<T>(Future<T> Function(Connection connection) operation) =>
      _slot.enqueue(() async {
        if (!_slot.handles.contains(this)) {
          throw const LocalDbError('closed', 'Database closed');
        }
        return operation(_slot.connection!);
      });

  @override
  Future<SqlRunResult> exec(String sql, [Object? params]) =>
      _run((connection) async {
        final result = await _Executor(connection.db).exec(sql, params);
        try {
          await connection.flush?.call();
        } catch (error) {
          throw toLocalDbError(error);
        }
        return result;
      });
  @override
  Future<SqlRunResult> execMany(
    String sql,
    List<List<Object?>> parameterSets,
  ) => transaction((tx) => tx.execMany(sql, parameterSets));
  @override
  Future<List<SqlRow>> query(String sql, [Object? params]) =>
      _run((connection) => _Executor(connection.db).query(sql, params));
  @override
  Future<T> transaction<T>(Future<T> Function(SqlExecutor tx) run) =>
      _run((_) => _slot.atomic(run));

  @override
  Future<SqlDatabaseInfo> info() => _run((connection) async {
    try {
      final db = connection.db;
      final row = db
          .select(
            "select sqlite_version() as engine, sqlite_compileoption_used('ENABLE_FTS5') as fts5",
          )
          .single;
      return (
        name: name,
        backend: connection.backend,
        persistent: true,
        engine: 'SQLite ${row['engine']}',
        fts5: row['fts5'] == 1,
        schemaVersion: db.userVersion,
        role: 'owner',
        attempts: <DatabaseAttempt>[
          (
            backend: connection.backend,
            ok: true,
            milliseconds: _elapsed,
            error: null,
          ),
        ],
        supersededBackends: const <String>[],
      );
    } catch (error) {
      throw toLocalDbError(error);
    }
  });

  @override
  Future<void> close() => _slot.enqueue(() async {
    if (!_slot.handles.remove(this)) return;
    if (!_destroyed.isClosed) unawaited(_destroyed.close());
    if (!_events.isClosed) unawaited(_events.close());
    if (_slot.handles.isEmpty) await _slot.close();
  });
  @override
  Future<void> destroy() => _owner.destroy(name);
}

class _Executor implements SqlExecutor {
  _Executor(this.db);
  final CommonDatabase db;
  bool closed = false;

  Object? _validate(Object? value) {
    if (value is int && value.abs() > 9007199254740991) {
      throw const LocalDbError(
        'invalid',
        'Unsafe integer outside JavaScript safe integer range.',
      );
    }
    if (value == null || value is String || value is num || value is Uint8List)
      return value;
    throw const LocalDbError('invalid', 'Unsupported SQL parameter');
  }

  StatementParameters _params(Object? params) => switch (params) {
    null => const StatementParameters([]),
    List<Object?> positional => StatementParameters(
      positional.map(_validate).toList(),
    ),
    Map<String, Object?> named => StatementParameters.named(
      named.map((key, value) => MapEntry(key, _validate(value))),
    ),
    _ => throw const LocalDbError(
      'invalid',
      'Expected positional or named SQL parameters',
    ),
  };
  T _withStatement<T>(
    String sql,
    T Function(CommonPreparedStatement stmt) execute,
  ) {
    if (closed) throw const LocalDbError('closed', 'Transaction closed');
    try {
      final statement = db.prepare(sql, checkNoTail: true);
      try {
        return execute(statement);
      } finally {
        statement.close();
      }
    } catch (error) {
      throw toLocalDbError(error);
    }
  }

  @override
  Future<SqlRunResult> exec(String sql, [Object? params]) async {
    if (closed) throw const LocalDbError('closed', 'Transaction closed');
    try {
      if (params == null) {
        db.execute(sql);
      } else {
        _withStatement(sql, (stmt) => stmt.executeWith(_params(params)));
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
  ) async => _withStatement(sql, (statement) {
    var changes = 0;
    for (final params in parameterSets) {
      statement.executeWith(_params(params));
      changes += db.updatedRows;
    }
    return (changes: changes, lastInsertRowId: db.lastInsertRowId);
  });
  @override
  Future<List<SqlRow>> query(String sql, [Object? params]) async =>
      _withStatement(
        sql,
        (statement) => [
          for (final row in statement.selectWith(_params(params)))
            Map<String, Object?>.of(row),
        ],
      );
}
