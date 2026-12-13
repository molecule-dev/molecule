import 'dart:async';
import 'dart:math';

import 'contracts.dart';
import 'fallback.dart';
import 'migrations.dart';
import 'names.dart';

/// Exclusive lock primitive matching the browser Web Locks API (`navigator.locks`).
abstract interface class CoordinationLockManager {
  Future<void> request(String name, Future<void> Function() callback);
}

/// Cross-context message channel matching browser `BroadcastChannel`.
abstract interface class CoordinationChannel {
  void postMessage(Map<String, Object?> message);
  void onMessage(void Function(Map<String, Object?> message) handler);
  void close();
}

typedef ChannelFactory = CoordinationChannel Function(String name);

/// In-memory [CoordinationLockManager] and [ChannelFactory] for deterministic
/// multi-tab coordination testing on VM without browser globals.
final class InMemoryCoordinationHub {
  late final CoordinationLockManager locks = _InMemoryLockManager();
  final Map<String, Set<_InMemoryChannel>> _channels =
      <String, Set<_InMemoryChannel>>{};

  CoordinationChannel openChannel(String name) {
    final set = _channels.putIfAbsent(name, () => <_InMemoryChannel>{});
    late final _InMemoryChannel channel;
    channel = _InMemoryChannel(
      onPost: (message) {
        final peers = set.where((peer) => !identical(peer, channel)).toList();
        for (final peer in peers) {
          scheduleMicrotask(
            () => peer._deliver(Map<String, Object?>.of(message)),
          );
        }
      },
      onClose: () {
        set.remove(channel);
        if (set.isEmpty) _channels.remove(name);
      },
    );
    set.add(channel);
    return channel;
  }
}

final class _InMemoryLockManager implements CoordinationLockManager {
  final Map<String, Future<void>> _tails = <String, Future<void>>{};

  @override
  Future<void> request(String name, Future<void> Function() callback) {
    final previous = _tails[name] ?? Future<void>.value();
    final completer = Completer<void>();
    _tails[name] = completer.future;
    return previous.then((_) async {
      try {
        await callback();
      } finally {
        if (identical(_tails[name], completer.future)) {
          _tails.remove(name);
        }
        completer.complete();
      }
    });
  }
}

final class _InMemoryChannel implements CoordinationChannel {
  _InMemoryChannel({required this.onPost, required this.onClose});

  final void Function(Map<String, Object?> message) onPost;
  final void Function() onClose;
  void Function(Map<String, Object?> message)? _handler;
  bool _closed = false;

  void _deliver(Map<String, Object?> message) {
    if (_closed) return;
    _handler?.call(message);
  }

  @override
  void postMessage(Map<String, Object?> message) {
    if (_closed) return;
    onPost(message);
  }

  @override
  void onMessage(void Function(Map<String, Object?> message) handler) {
    _handler = handler;
  }

  @override
  void close() {
    if (_closed) return;
    _closed = true;
    _handler = null;
    onClose();
  }
}

final class _ActiveTx {
  _ActiveTx(this.id, this.peer, this.end);

  final int id;
  final String peer;
  final void Function() end;
  Future<void> chain = Future<void>.value();
}

/// Serialized single-connection SQL host serving both its owning context and
/// attached follower contexts over RPC envelopes.
final class SqlHost {
  SqlHost({
    required this.name,
    required this.ownerId,
    required this.engine,
    required this.attempts,
    required this.supersededBackends,
  });

  final String name;
  final String ownerId;
  final SqlBackendEngine engine;
  final List<DatabaseAttempt> attempts;
  final List<String> supersededBackends;

  final Map<String, CoordinationChannel> _peers =
      <String, CoordinationChannel>{};
  Future<void> _queue = Future<void>.value();
  _ActiveTx? _activeTx;
  int _txSeq = Random().nextInt(1 << 29) + 1;
  bool _destroyed = false;
  bool _closed = false;

  Future<T> _exclusive<T>(Future<T> Function() fn) {
    final run = _queue.then((_) => fn());
    _queue = run.then<void>((_) {}, onError: (Object _, StackTrace _) {});
    return run;
  }

  /// Applies pending declarative migrations, each version in its own atomic
  /// transaction so earlier versions stay checkpointed if a later step fails.
  Future<void> applyMigrations(List<SqlMigration> migrations) async {
    final ordered = orderMigrations(migrations);
    checkSchema(engine.schemaVersion, ordered);
    for (final step in ordered) {
      if (step.version <= engine.schemaVersion) continue;
      try {
        await engine.exec('BEGIN IMMEDIATE');
        try {
          for (final statement in step.statements) {
            await engine.exec(statement);
          }
          await engine.exec('PRAGMA user_version = ${step.version}');
          engine.schemaVersion = step.version;
          await engine.exec('COMMIT');
          await engine.flush();
        } catch (_) {
          try {
            await engine.exec('ROLLBACK');
          } catch (_) {
            // Preserve the migration failure.
          }
          rethrow;
        }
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
  }

  /// Attaches a follower channel so the follower can dispatch RPCs directly to
  /// this host.
  void attachPeer(
    String clientId,
    CoordinationChannel channel, {
    Future<void>? whenGone,
  }) {
    if (_closed || _destroyed) {
      channel.postMessage({'t': 'destroyed'});
      channel.close();
      return;
    }
    _peers[clientId]?.close();
    _peers[clientId] = channel;
    channel.onMessage((message) {
      if (message['t'] != 'req') return;
      final id = (message['id'] as num).toInt();
      unawaited(
        handleRequest(clientId, message).then(
          (result) {
            if (_peers[clientId] != channel) return;
            channel.postMessage({
              't': 'res',
              'id': id,
              'ok': true,
              'result': result,
            });
          },
          onError: (Object error) {
            if (_peers[clientId] != channel) return;
            channel.postMessage({
              't': 'res',
              'id': id,
              'ok': false,
              'error': toWire(error),
            });
          },
        ),
      );
    });
    channel.postMessage({'t': 'attached', 'owner': ownerId});
    if (whenGone != null) {
      unawaited(whenGone.then((_) => peerGone(clientId)));
    }
  }

  /// Rolls back any open transaction held by a departed peer so the queue is
  /// never wedged.
  Future<void> peerGone(String clientId) async {
    _peers.remove(clientId)?.close();
    final active = _activeTx;
    if (active != null && active.peer == clientId) {
      await _rollbackActive(active);
    }
  }

  Future<void> _rollbackActive(_ActiveTx tx) async {
    if (!identical(_activeTx, tx)) return;
    final done = tx.chain.then((_) async {
      if (!identical(_activeTx, tx)) return;
      _activeTx = null;
      try {
        await engine.exec('ROLLBACK');
      } catch (_) {
        // Best-effort rollback on disconnect.
      } finally {
        tx.end();
      }
    });
    tx.chain = done.then<void>((_) {}, onError: (Object _, StackTrace _) {});
    await done;
  }

  /// Handles one RPC request envelope from either the owner or a follower.
  Future<Object?> handleRequest(
    String peerId,
    Map<String, Object?> request,
  ) async {
    if (_destroyed || _closed) {
      throw const LocalDbError('closed', 'The local database is closed.');
    }
    final op = request['op'] as String;
    final txId = (request['tx'] as num?)?.toInt();

    if (op == 'begin') {
      final started = Completer<int>();
      unawaited(
        _exclusive(() async {
          if (_destroyed || _closed) {
            started.completeError(
              const LocalDbError('closed', 'The local database is closed.'),
            );
            return;
          }
          final finished = Completer<void>();
          try {
            await engine.exec('BEGIN IMMEDIATE');
            final id = ++_txSeq;
            _activeTx = _ActiveTx(id, peerId, () {
              if (!finished.isCompleted) finished.complete();
            });
            started.complete(id);
          } catch (error) {
            started.completeError(toLocalDbError(error));
            return;
          }
          await finished.future;
        }),
      );
      return {'tx': await started.future};
    }

    if (txId != null) {
      final active = _activeTx;
      if (active == null || active.id != txId || active.peer != peerId) {
        throw const LocalDbError('closed', 'Transaction closed');
      }
      final completer = Completer<Object?>();
      final next = active.chain.then((_) async {
        try {
          if (!identical(_activeTx, active) || _destroyed || _closed) {
            throw const LocalDbError('closed', 'Transaction closed');
          }
          if (op == 'commit') {
            _activeTx = null;
            try {
              await engine.exec('COMMIT');
              await engine.flush();
              completer.complete(null);
            } catch (error) {
              try {
                await engine.exec('ROLLBACK');
              } catch (_) {}
              completer.completeError(toLocalDbError(error));
            } finally {
              active.end();
            }
            return;
          }
          if (op == 'rollback') {
            _activeTx = null;
            try {
              await engine.exec('ROLLBACK');
            } catch (_) {}
            active.end();
            completer.complete(null);
            return;
          }
          completer.complete(await _executeOp(op, request, inTx: true));
        } catch (error) {
          completer.completeError(toLocalDbError(error));
        }
      });
      active.chain = next.then<void>(
        (_) {},
        onError: (Object _, StackTrace _) {},
      );
      return completer.future;
    }

    return _exclusive(() async {
      if (_destroyed || _closed) {
        throw const LocalDbError('closed', 'The local database is closed.');
      }
      return _executeOp(op, request, inTx: false);
    });
  }

  Future<Object?> _executeOp(
    String op,
    Map<String, Object?> request, {
    required bool inTx,
  }) async {
    switch (op) {
      case 'exec':
        final result = await engine.exec(
          request['sql'] as String,
          request['params'],
        );
        if (!inTx) await engine.flush();
        return {
          'changes': result.changes,
          'lastInsertRowId': result.lastInsertRowId,
        };
      case 'execMany':
        final rawSets = request['sets'] as List<Object?>;
        final sets = <List<Object?>>[
          for (final item in rawSets) List<Object?>.from(item as List),
        ];
        final sql = request['sql'] as String;
        if (inTx) {
          final result = await engine.execMany(sql, sets);
          return {
            'changes': result.changes,
            'lastInsertRowId': result.lastInsertRowId,
          };
        }
        await engine.exec('BEGIN IMMEDIATE');
        try {
          final result = await engine.execMany(sql, sets);
          await engine.exec('COMMIT');
          await engine.flush();
          return {
            'changes': result.changes,
            'lastInsertRowId': result.lastInsertRowId,
          };
        } catch (error) {
          try {
            await engine.exec('ROLLBACK');
          } catch (_) {}
          throw toLocalDbError(error);
        }
      case 'query':
        final rows = await engine.query(
          request['sql'] as String,
          request['params'],
        );
        return {'rows': rows};
      case 'info':
        return {
          'name': name,
          'backend': engine.backend,
          'persistent': engine.persistent,
          'engine': engine.engine,
          'fts5': engine.fts5,
          'schemaVersion': engine.schemaVersion,
          'attempts': [
            for (final attempt in attempts)
              {
                'backend': attempt.backend,
                'ok': attempt.ok,
                'milliseconds': attempt.milliseconds,
                'error': attempt.error,
              },
          ],
          'supersededBackends': supersededBackends,
        };
      case 'destroy':
        _destroyed = true;
        final active = _activeTx;
        if (active != null) {
          _activeTx = null;
          active.end();
        }
        await engine.destroy();
        for (final channel in _peers.values.toList()) {
          channel.postMessage({'t': 'destroyed'});
          channel.close();
        }
        _peers.clear();
        return null;
      default:
        throw LocalDbError('invalid', 'Unsupported database operation: $op');
    }
  }

  /// Shuts down the host cleanly without deleting stored data.
  Future<void> shutdown() async {
    if (_closed) return;
    _closed = true;
    final active = _activeTx;
    if (active != null) {
      _activeTx = null;
      try {
        await engine.exec('ROLLBACK');
      } catch (_) {}
      active.end();
    }
    for (final channel in _peers.values.toList()) {
      channel.close();
    }
    _peers.clear();
    if (!_destroyed) {
      await engine.close();
    }
  }
}

final class _PendingRpc {
  _PendingRpc(this.request, this.completer);

  final Map<String, Object?> request;
  final Completer<Object?> completer;
  String? sentTo;
}

int _clientCounter = 0;

String _nextClientId() {
  final rand = Random().nextInt(0x7fffffff).toRadixString(36);
  return 'c${++_clientCounter}-$rand';
}

/// Multi-tab coordinated [SqlDatabase] handle implementing owner/follower
/// election over [CoordinationLockManager] and [CoordinationChannel].
final class CoordinatedDatabase implements SqlDatabase {
  CoordinatedDatabase._({
    required this.name,
    required this.names,
    required this.backends,
    required this.migrations,
    required this.openBackend,
    required this.supersede,
    this.simulate,
    this.hasLowerBackend,
    this.removeLowerBackend,
    this.verifyWrite,
    this.locks,
    this.channelFactory,
    this.destroyYield = const Duration(milliseconds: 25),
  }) : clientId = _nextClientId();

  /// Opens or joins the coordinated database handle and waits until attached as
  /// either `owner` or `follower`.
  static Future<CoordinatedDatabase> open({
    required String namespace,
    required String name,
    required List<WebDatabaseBackend> backends,
    List<SqlMigration> migrations = const [],
    required BackendOpener openBackend,
    bool supersede = true,
    SqliteWasmSimulate? simulate,
    LowerBackendCheck? hasLowerBackend,
    LowerBackendRemover? removeLowerBackend,
    WriteProofCallback? verifyWrite,
    CoordinationLockManager? locks,
    ChannelFactory? channelFactory,
    Duration destroyYield = const Duration(milliseconds: 25),
  }) async {
    final names = databaseNamesFor(namespace, name);
    // Validate migrations eagerly before acquiring locks or opening engines.
    orderMigrations(migrations);
    final db = CoordinatedDatabase._(
      name: name,
      names: names,
      backends: List<WebDatabaseBackend>.unmodifiable(backends),
      migrations: List<SqlMigration>.unmodifiable(migrations),
      openBackend: openBackend,
      supersede: supersede,
      simulate: simulate,
      hasLowerBackend: hasLowerBackend,
      removeLowerBackend: removeLowerBackend,
      verifyWrite: verifyWrite,
      locks: locks,
      channelFactory: channelFactory,
      destroyYield: destroyYield,
    );
    db._start();
    await db._ready.future;
    return db;
  }

  @override
  final String name;
  final DatabaseNames names;
  final List<WebDatabaseBackend> backends;
  final List<SqlMigration> migrations;
  final BackendOpener openBackend;
  final bool supersede;
  final SqliteWasmSimulate? simulate;
  final LowerBackendCheck? hasLowerBackend;
  final LowerBackendRemover? removeLowerBackend;
  final WriteProofCallback? verifyWrite;
  final CoordinationLockManager? locks;
  final ChannelFactory? channelFactory;
  final Duration destroyYield;
  final String clientId;

  final _ready = Completer<void>();
  final _destroyedController = StreamController<void>.broadcast();
  final _eventsController = StreamController<DatabaseEvent>.broadcast();
  final _listeners = <void Function(DatabaseEvent)>{};
  final _pending = <int, _PendingRpc>{};

  CoordinationChannel? _control;
  CoordinationChannel? _channel;
  SqlHost? _host;
  String? _role;
  String? _ownerId;
  bool _attached = false;
  int _seq = 0;
  LocalDbError? _closedError;
  Completer<void>? _releaseOwner;
  Completer<void>? _releaseClient;

  /// Current coordination role (`'owner'` or `'follower'`).
  String? get role => _role;

  @override
  Stream<void> get destroyed => _destroyedController.stream;

  @override
  Stream<DatabaseEvent> get events => _eventsController.stream;

  @override
  void Function() subscribe(void Function(DatabaseEvent event) listener) {
    _listeners.add(listener);
    return () => _listeners.remove(listener);
  }

  void _emit(DatabaseEvent event) {
    if (!_eventsController.isClosed) {
      _eventsController.add(event);
    }
    for (final listener in _listeners.toList()) {
      listener(event);
    }
  }

  void _start() {
    if (locks == null || channelFactory == null) {
      final allowed = backends.contains(WebDatabaseBackend.memory)
          ? const <WebDatabaseBackend>[WebDatabaseBackend.memory]
          : const <WebDatabaseBackend>[];
      final skipped = <DatabaseAttempt>[
        for (final b in backends)
          if (b != WebDatabaseBackend.memory)
            (
              backend: b.name,
              ok: false,
              milliseconds: 0,
              error: 'Web Locks or BroadcastChannel is missing: tabs could not share one persistent connection.',
            ),
      ];
      unawaited(_own(allowed, skipped));
      return;
    }

    _control = channelFactory!(names.control);
    _channel = channelFactory!(names.channel(clientId));
    _control!.onMessage(_onControl);
    _channel!.onMessage(_onChannelMessage);

    final clientLockHeld = Completer<void>();
    _releaseClient = clientLockHeld;
    unawaited(
      locks!.request(names.clientLock(clientId), () => clientLockHeld.future),
    );

    unawaited(
      locks!.request(names.ownerLock, () async {
        if (_closedError != null) return;
        final ownerHeld = Completer<void>();
        _releaseOwner = ownerHeld;
        await _own(backends, const []);
        if (_role == 'owner' && _closedError == null) {
          await ownerHeld.future;
        }
      }),
    );

    _control!.postMessage({'t': 'who'});
  }

  void _failSentTo(String departedOwner) {
    final ids = _pending.entries
        .where((e) => e.value.sentTo == departedOwner)
        .map((e) => e.key)
        .toList();
    for (final id in ids) {
      final entry = _pending.remove(id);
      entry?.completer.completeError(
        const LocalDbError(
          'owner-changed',
          'The tab holding the local database went away while this statement was in flight.',
        ),
      );
    }
  }

  void _onControl(Map<String, Object?> message) {
    if (_closedError != null) return;
    final type = message['t'] as String?;
    if (type == 'destroyed') {
      _markDestroyed(broadcastOnControl: false);
    } else if (type == 'who') {
      if (_role == 'owner') {
        _control?.postMessage({'t': 'owner', 'id': clientId});
      }
    } else if (type == 'join') {
      if (_role == 'owner' && message['to'] == clientId) {
        final peerId = message['client'] as String;
        final peerChannel = channelFactory!(names.channel(peerId));
        final gone = locks!.request(names.clientLock(peerId), () async {});
        _host?.attachPeer(peerId, peerChannel, whenGone: gone);
      }
    } else if (type == 'owner') {
      final announced = message['id'] as String;
      if (announced != _ownerId && _role != 'owner') {
        final previous = _ownerId;
        _ownerId = announced;
        _attached = false;
        if (previous != null) _failSentTo(previous);
        _control?.postMessage({
          't': 'join',
          'to': announced,
          'client': clientId,
        });
      }
    }
  }

  void _onChannelMessage(Map<String, Object?> message) {
    final type = message['t'] as String?;
    if (type == 'res') {
      final id = (message['id'] as num).toInt();
      final entry = _pending.remove(id);
      if (entry == null) return;
      if (message['ok'] == true) {
        entry.completer.complete(message['result']);
      } else {
        entry.completer.completeError(
          fromWire(Map<String, Object?>.from(message['error'] as Map)),
        );
      }
    } else if (type == 'attached') {
      if (message['owner'] != _ownerId || _role == 'owner') return;
      final first = _role == null;
      _attached = true;
      _role = 'follower';
      if (!_ready.isCompleted) _ready.complete();
      if (!first) _emit((type: 'owner-changed', role: 'follower'));
      _flush();
    } else if (type == 'destroyed') {
      _markDestroyed(broadcastOnControl: _role == 'owner');
    }
  }

  Future<void> _own(
    List<WebDatabaseBackend> candidates,
    List<DatabaseAttempt> priorAttempts,
  ) async {
    final previousOwner = _ownerId;
    try {
      final selected = await selectWebBackend(
        backends: candidates,
        openBackend: openBackend,
        supersede: supersede,
        simulate: simulate,
        hasLowerBackend: hasLowerBackend,
        removeLowerBackend: removeLowerBackend,
        verifyWrite: verifyWrite,
        priorAttempts: priorAttempts,
      );
      if (_closedError != null) {
        await selected.engine.close();
        return;
      }
      final host = SqlHost(
        name: name,
        ownerId: clientId,
        engine: selected.engine,
        attempts: selected.attempts,
        supersededBackends: selected.supersededBackends,
      );
      await host.applyMigrations(migrations);
      if (_closedError != null) {
        await host.shutdown();
        return;
      }
      _host = host;
      if (previousOwner != null && previousOwner != clientId) {
        _failSentTo(previousOwner);
      }
      final first = _role == null;
      _role = 'owner';
      _ownerId = clientId;
      _attached = true;
      _control?.postMessage({'t': 'owner', 'id': clientId});
      if (!_ready.isCompleted) _ready.complete();
      if (!first) _emit((type: 'owner-changed', role: 'owner'));
      _flush();
    } catch (error) {
      final dbError = toLocalDbError(error);
      await _teardown(dbError, shutdownHost: true, deferOwnerRelease: false);
    }
  }

  void _flush() {
    if (!_attached || _ownerId == null || _closedError != null) return;
    for (final entry in _pending.values.toList()) {
      if (entry.sentTo != null) continue;
      entry.sentTo = _ownerId;
      if (_role == 'owner') {
        final id = (entry.request['id'] as num).toInt();
        unawaited(
          _host!
              .handleRequest(clientId, entry.request)
              .then(
                (result) {
                  final pending = _pending.remove(id);
                  pending?.completer.complete(result);
                },
                onError: (Object error) {
                  final pending = _pending.remove(id);
                  pending?.completer.completeError(toLocalDbError(error));
                },
              ),
        );
      } else {
        _channel?.postMessage(entry.request);
      }
    }
  }

  Future<Object?> _send(Map<String, Object?> op) {
    if (_closedError != null) return Future<Object?>.error(_closedError!);
    final id = ++_seq;
    final request = <String, Object?>{'t': 'req', 'id': id, ...op};
    final completer = Completer<Object?>();
    _pending[id] = _PendingRpc(request, completer);
    _flush();
    return completer.future;
  }

  void _markDestroyed({required bool broadcastOnControl}) {
    if (_closedError != null) return;
    if (broadcastOnControl) {
      try {
        _control?.postMessage({'t': 'destroyed', 'owner': clientId});
      } catch (_) {}
    }
    unawaited(
      _teardown(
        const LocalDbError('closed', 'The local database was destroyed.'),
        shutdownHost: false,
        deferOwnerRelease: broadcastOnControl,
      ),
    );
    _emit((type: 'destroyed', role: null));
    if (!_destroyedController.isClosed) {
      _destroyedController.add(null);
      unawaited(_destroyedController.close());
    }
    if (!_eventsController.isClosed) {
      unawaited(_eventsController.close());
    }
    _listeners.clear();
  }

  Future<void> _teardown(
    LocalDbError reason, {
    required bool shutdownHost,
    required bool deferOwnerRelease,
  }) async {
    if (_closedError != null) return;
    _closedError = reason;
    if (!_ready.isCompleted) _ready.completeError(reason);
    for (final entry in _pending.values.toList()) {
      if (!entry.completer.isCompleted) {
        entry.completer.completeError(reason);
      }
    }
    _pending.clear();
    final host = _host;
    _host = null;
    if (host != null && shutdownHost) {
      await host.shutdown();
    }
    _control?.close();
    _channel?.close();
    if (deferOwnerRelease && _releaseOwner != null) {
      final unlock = _releaseOwner!;
      _releaseOwner = null;
      Future<void>.delayed(destroyYield, () {
        if (!unlock.isCompleted) unlock.complete();
        if (_releaseClient != null && !_releaseClient!.isCompleted) {
          _releaseClient!.complete();
        }
      });
    } else {
      if (_releaseOwner != null && !_releaseOwner!.isCompleted) {
        _releaseOwner!.complete();
      }
      if (_releaseClient != null && !_releaseClient!.isCompleted) {
        _releaseClient!.complete();
      }
    }
  }

  SqlExecutor _executor({int? tx}) => _CoordinatedExecutor(this, tx);

  @override
  Future<SqlRunResult> exec(String sql, [Object? params]) =>
      _executor().exec(sql, params);

  @override
  Future<SqlRunResult> execMany(
    String sql,
    List<List<Object?>> parameterSets,
  ) => _executor().execMany(sql, parameterSets);

  @override
  Future<List<SqlRow>> query(String sql, [Object? params]) =>
      _executor().query(sql, params);

  @override
  Future<T> transaction<T>(Future<T> Function(SqlExecutor tx) run) async {
    final begun = await _send({'op': 'begin'}) as Map<Object?, Object?>;
    final txId = (begun['tx'] as num).toInt();
    final exec = _CoordinatedExecutor(this, txId);
    final T value;
    try {
      value = await run(exec);
    } catch (_) {
      exec.closed = true;
      try {
        await _send({'op': 'rollback', 'tx': txId});
      } catch (_) {}
      rethrow;
    }
    exec.closed = true;
    await _send({'op': 'commit', 'tx': txId});
    return value;
  }

  @override
  Future<SqlDatabaseInfo> info() async {
    final raw = await _send({'op': 'info'}) as Map<Object?, Object?>;
    final rawAttempts = raw['attempts'] as List<Object?>? ?? const [];
    final rawSuperseded =
        raw['supersededBackends'] as List<Object?>? ?? const [];
    return (
      name: raw['name'] as String,
      backend: raw['backend'] as String,
      persistent: raw['persistent'] as bool,
      engine: raw['engine'] as String,
      fts5: raw['fts5'] as bool,
      schemaVersion: (raw['schemaVersion'] as num).toInt(),
      role: _role == 'owner' ? 'owner' : 'follower',
      attempts: <DatabaseAttempt>[
        for (final entry in rawAttempts)
          if (entry is Map)
            (
              backend: entry['backend'] as String,
              ok: entry['ok'] as bool,
              milliseconds: (entry['milliseconds'] as num).toInt(),
              error: entry['error'] as String?,
            ),
      ],
      supersededBackends: <String>[
        for (final item in rawSuperseded) item.toString(),
      ],
    );
  }

  @override
  Future<void> close() async {
    await _teardown(
      const LocalDbError('closed', 'The local database handle is closed.'),
      shutdownHost: true,
      deferOwnerRelease: false,
    );
    if (!_destroyedController.isClosed) unawaited(_destroyedController.close());
    if (!_eventsController.isClosed) unawaited(_eventsController.close());
    _listeners.clear();
  }

  @override
  Future<void> destroy() async {
    await _send({'op': 'destroy'});
    _markDestroyed(broadcastOnControl: _role == 'owner');
  }
}

final class _CoordinatedExecutor implements SqlExecutor {
  _CoordinatedExecutor(this._db, this._tx);

  final CoordinatedDatabase _db;
  final int? _tx;
  bool closed = false;

  void _check() {
    if (closed) throw const LocalDbError('closed', 'Transaction closed');
  }

  @override
  Future<SqlRunResult> exec(String sql, [Object? params]) async {
    _check();
    final res = await _db._send({
      'op': 'exec',
      'sql': sql,
      if (params != null) 'params': params,
      if (_tx != null) 'tx': _tx,
    }) as Map<Object?, Object?>;
    return (
      changes: (res['changes'] as num).toInt(),
      lastInsertRowId: (res['lastInsertRowId'] as num).toInt(),
    );
  }

  @override
  Future<SqlRunResult> execMany(
    String sql,
    List<List<Object?>> parameterSets,
  ) async {
    _check();
    final res = await _db._send({
      'op': 'execMany',
      'sql': sql,
      'sets': parameterSets,
      if (_tx != null) 'tx': _tx,
    }) as Map<Object?, Object?>;
    return (
      changes: (res['changes'] as num).toInt(),
      lastInsertRowId: (res['lastInsertRowId'] as num).toInt(),
    );
  }

  @override
  Future<List<SqlRow>> query(String sql, [Object? params]) async {
    _check();
    final res = await _db._send({
      'op': 'query',
      'sql': sql,
      if (params != null) 'params': params,
      if (_tx != null) 'tx': _tx,
    }) as Map<Object?, Object?>;
    final rawRows = res['rows'] as List<Object?>? ?? const [];
    return <SqlRow>[
      for (final row in rawRows)
        <String, Object?>{
          for (final entry in (row as Map).entries)
            entry.key.toString(): entry.value,
        },
    ];
  }
}
