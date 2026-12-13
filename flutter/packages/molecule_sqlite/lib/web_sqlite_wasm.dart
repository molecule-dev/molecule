import 'dart:async';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:math';
import 'dart:typed_data';

import 'src/contracts.dart';
import 'src/coordinator.dart';
import 'src/fallback.dart';
import 'src/migrations.dart';
import 'src/names.dart';
import 'src/web.dart' as web_storage;

export 'src/contracts.dart';
export 'src/coordinator.dart';
export 'src/fallback.dart';
export 'src/migrations.dart';
export 'src/names.dart';

@JS('Number')
external double _jsNumber(JSAny? value);

@JS('BroadcastChannel')
extension type _JsBroadcastChannel._(JSObject _) implements JSObject {
  external factory _JsBroadcastChannel(JSString name);
  external void postMessage(JSAny? message);
  external void close();
  external set onmessage(JSFunction? handler);
}

JSAny? _toJsValue(Object? value) {
  if (value == null) return null;
  if (value is bool) return value.toJS;
  if (value is num) return value.toJS;
  if (value is String) return value.toJS;
  if (value is Uint8List) return value.toJS;
  if (value is List) {
    final array = JSArray<JSAny?>();
    for (final item in value) {
      array.callMethod<JSAny?>('push'.toJS, _toJsValue(item));
    }
    return array;
  }
  if (value is Map) {
    final obj = JSObject();
    for (final entry in value.entries) {
      obj[entry.key.toString()] = _toJsValue(entry.value);
    }
    return obj;
  }
  return value.toString().toJS;
}

Object? _fromJsValue(JSAny? value) {
  if (value == null || value.isUndefinedOrNull) return null;
  if (value.typeofEquals('boolean')) return (value as JSBoolean).toDart;
  if (value.typeofEquals('number')) {
    final numVal = (value as JSNumber).toDartDouble;
    final intVal = numVal.truncate();
    return numVal == intVal ? intVal : numVal;
  }
  if (value.typeofEquals('bigint')) {
    return _jsNumber(value).truncate();
  }
  if (value.typeofEquals('string')) return (value as JSString).toDart;
  if (value.isA<JSUint8Array>()) {
    return Uint8List.fromList((value as JSUint8Array).toDart);
  }
  if (value.isA<JSArrayBuffer>()) {
    return Uint8List.fromList((value as JSArrayBuffer).toDart.asUint8List());
  }
  if (value.isA<JSArray>()) {
    final arr = value as JSArray;
    final len = arr.length;
    return <Object?>[
      for (var i = 0; i < len; i++) _fromJsValue(arr.getProperty(i.toJS)),
    ];
  }
  if (value.isA<JSObject>()) {
    final obj = value as JSObject;
    final keys = (globalContext['Object'] as JSObject).callMethod<JSArray>(
      'keys'.toJS,
      obj,
    );
    final len = keys.length;
    final out = <String, Object?>{};
    for (var i = 0; i < len; i++) {
      final k = (keys.getProperty(i.toJS) as JSString).toDart;
      out[k] = _fromJsValue(obj[k]);
    }
    return out;
  }
  return value.dartify();
}

int? _sqliteResultCode(Object error) {
  if (error is JSObject) {
    final code = error['resultCode'];
    if (code != null &&
        !code.isUndefinedOrNull &&
        code.typeofEquals('number')) {
      return (code as JSNumber).toDartInt;
    }
  }
  return null;
}

Future<JSObject?> _opfsRoot() async {
  final nav = globalContext['navigator'];
  if (nav == null || nav.isUndefinedOrNull) return null;
  final storage = (nav as JSObject)['storage'];
  if (storage == null || storage.isUndefinedOrNull) return null;
  final storageObj = storage as JSObject;
  if (!storageObj.has('getDirectory')) return null;
  return await storageObj
      .callMethod<JSPromise<JSObject>>('getDirectory'.toJS)
      .toDart;
}

Future<JSObject?> _opfsDirectory(String path, {required bool create}) async {
  var dir = await _opfsRoot();
  if (dir == null) {
    throw const LocalDbError(
      'unavailable',
      'NotSupportedError: This browser has no Origin Private File System.',
    );
  }
  final segments = path.split('/').where((s) => s.isNotEmpty);
  final opts = JSObject()..['create'] = create.toJS;
  for (final segment in segments) {
    try {
      dir = await dir!
          .callMethod<JSPromise<JSObject>>(
            'getDirectoryHandle'.toJS,
            segment.toJS,
            opts,
          )
          .toDart;
    } catch (error) {
      if (!create && error.toString().contains('NotFoundError')) return null;
      rethrow;
    }
  }
  return dir;
}

Future<void> _opfsRemoveTree(String path) async {
  final segments = path.split('/').where((s) => s.isNotEmpty).toList();
  if (segments.isEmpty) return;
  final last = segments.removeLast();
  final parent = await _opfsDirectory(segments.join('/'), create: false);
  if (parent == null) return;
  final opts = JSObject()..['recursive'] = true.toJS;
  try {
    await parent
        .callMethod<JSPromise<JSAny?>>('removeEntry'.toJS, last.toJS, opts)
        .toDart;
  } catch (error) {
    if (error.toString().contains('NotFoundError')) return;
    rethrow;
  }
}

Future<void> _opfsRemoveEmptyAccountDir(DatabaseNames names) async {
  final root = await _opfsDirectory(names.opfsRoot, create: false);
  if (root == null) return;
  try {
    await root
        .callMethod<JSPromise<JSAny?>>('removeEntry'.toJS, names.key.toJS)
        .toDart;
  } catch (_) {
    // Keep account directory if sibling blobs/ or other files remain.
  }
}

Future<Uint8List?> _opfsReadFile(String dirPath, String fileName) async {
  final dir = await _opfsDirectory(dirPath, create: true);
  if (dir == null) return null;
  final noCreate = JSObject()..['create'] = false.toJS;
  try {
    final handle = await dir
        .callMethod<JSPromise<JSObject>>(
          'getFileHandle'.toJS,
          fileName.toJS,
          noCreate,
        )
        .toDart;
    final file = await handle
        .callMethod<JSPromise<JSObject>>('getFile'.toJS)
        .toDart;
    final buffer = await file
        .callMethod<JSPromise<JSArrayBuffer>>('arrayBuffer'.toJS)
        .toDart;
    final bytes = buffer.toDart.asUint8List();
    return bytes.isEmpty ? null : Uint8List.fromList(bytes);
  } catch (error) {
    if (error.toString().contains('NotFoundError')) return null;
    rethrow;
  }
}

Future<void> _opfsWriteFile(
  String dirPath,
  String fileName,
  Uint8List bytes,
) async {
  final dir = await _opfsDirectory(dirPath, create: true);
  if (dir == null) {
    throw const LocalDbError('unavailable', 'OPFS directory unavailable.');
  }
  final createOpts = JSObject()..['create'] = true.toJS;
  final handle = await dir
      .callMethod<JSPromise<JSObject>>(
        'getFileHandle'.toJS,
        fileName.toJS,
        createOpts,
      )
      .toDart;
  final writable = await handle
      .callMethod<JSPromise<JSObject>>('createWritable'.toJS)
      .toDart;
  try {
    await writable
        .callMethod<JSPromise<JSAny?>>('write'.toJS, bytes.toJS)
        .toDart;
    await writable.callMethod<JSPromise<JSAny?>>('close'.toJS).toDart;
  } catch (_) {
    try {
      await writable.callMethod<JSPromise<JSAny?>>('abort'.toJS).toDart;
    } catch (_) {}
    rethrow;
  }
}

JSObject? _idbFactory() {
  final idb = globalContext['indexedDB'];
  if (idb == null || idb.isUndefinedOrNull) return null;
  return idb as JSObject;
}

Future<bool> _hasIndexedDb(String dbName) async {
  final idb = _idbFactory();
  if (idb == null || !idb.has('databases')) return false;
  try {
    final list = await idb
        .callMethod<JSPromise<JSArray>>('databases'.toJS)
        .toDart;
    final len = list.length;
    for (var i = 0; i < len; i++) {
      final entry = list.getProperty(i.toJS);
      if (entry != null && !entry.isUndefinedOrNull) {
        final name = (entry as JSObject)['name'];
        if (name != null &&
            !name.isUndefinedOrNull &&
            (name as JSString).toDart == dbName) {
          return true;
        }
      }
    }
    return false;
  } catch (_) {
    return false;
  }
}

Future<void> _deleteIndexedDb(String dbName) async {
  final idb = _idbFactory();
  if (idb == null) return;
  final completer = Completer<void>();
  final JSObject req;
  try {
    req = idb.callMethod<JSObject>('deleteDatabase'.toJS, dbName.toJS);
  } catch (_) {
    return;
  }
  req['onsuccess'] = ((JSAny? _) {
    if (!completer.isCompleted) completer.complete();
  }).toJS;
  req['onerror'] = ((JSAny? _) {
    if (!completer.isCompleted) {
      completer.completeError(
        req['error'] ??
            const LocalDbError('unknown', 'IndexedDB database delete failed.'),
      );
    }
  }).toJS;
  req['onblocked'] = ((JSAny? _) {
    if (!completer.isCompleted) completer.complete();
  }).toJS;
  await completer.future;
}

Future<JSObject> _openIdb(String dbName) async {
  final idb = _idbFactory();
  if (idb == null) {
    throw const LocalDbError(
      'unavailable',
      'NotSupportedError: IndexedDB is unavailable.',
    );
  }
  final completer = Completer<JSObject>();
  final req = idb.callMethod<JSObject>('open'.toJS, dbName.toJS, 1.toJS);
  req['onupgradeneeded'] = ((JSAny? _) {
    final db = req['result'] as JSObject;
    final names = db['objectStoreNames'] as JSObject;
    final exists = names
        .callMethod<JSBoolean>('contains'.toJS, 'files'.toJS)
        .toDart;
    if (!exists) {
      db.callMethod<JSObject>('createObjectStore'.toJS, 'files'.toJS);
    }
  }).toJS;
  req['onsuccess'] = ((JSAny? _) {
    if (!completer.isCompleted) completer.complete(req['result'] as JSObject);
  }).toJS;
  req['onerror'] = ((JSAny? _) {
    if (!completer.isCompleted) {
      completer.completeError(
        req['error'] ??
            const LocalDbError('unavailable', 'IndexedDB open failed.'),
      );
    }
  }).toJS;
  return completer.future;
}

Future<Uint8List?> _idbReadBytes(JSObject idbDb) async {
  final completer = Completer<Uint8List?>();
  final tx = idbDb.callMethod<JSObject>(
    'transaction'.toJS,
    'files'.toJS,
    'readonly'.toJS,
  );
  final store = tx.callMethod<JSObject>('objectStore'.toJS, 'files'.toJS);
  final req = store.callMethod<JSObject>('get'.toJS, 'database'.toJS);
  req['onsuccess'] = ((JSAny? _) {
    final res = req['result'];
    if (res == null || res.isUndefinedOrNull) {
      if (!completer.isCompleted) completer.complete(null);
    } else if (res.isA<JSUint8Array>()) {
      final bytes = (res as JSUint8Array).toDart;
      if (!completer.isCompleted) {
        completer.complete(bytes.isEmpty ? null : Uint8List.fromList(bytes));
      }
    } else if (res.isA<JSArrayBuffer>()) {
      final bytes = (res as JSArrayBuffer).toDart.asUint8List();
      if (!completer.isCompleted) {
        completer.complete(bytes.isEmpty ? null : Uint8List.fromList(bytes));
      }
    } else {
      if (!completer.isCompleted) completer.complete(null);
    }
  }).toJS;
  req['onerror'] = ((JSAny? _) {
    if (!completer.isCompleted) {
      completer.completeError(
        req['error'] ?? const LocalDbError('unknown', 'IndexedDB read failed.'),
      );
    }
  }).toJS;
  return completer.future;
}

Future<void> _idbWriteBytes(JSObject idbDb, Uint8List bytes) async {
  final completer = Completer<void>();
  final tx = idbDb.callMethod<JSObject>(
    'transaction'.toJS,
    'files'.toJS,
    'readwrite'.toJS,
  );
  final store = tx.callMethod<JSObject>('objectStore'.toJS, 'files'.toJS);
  store.callMethod<JSObject>('put'.toJS, bytes.toJS, 'database'.toJS);
  tx['oncomplete'] = ((JSAny? _) {
    if (!completer.isCompleted) completer.complete();
  }).toJS;
  tx['onerror'] = ((JSAny? _) {
    if (!completer.isCompleted) {
      completer.completeError(
        tx['error'] ?? const LocalDbError('unknown', 'IndexedDB write failed.'),
      );
    }
  }).toJS;
  tx['onabort'] = ((JSAny? _) {
    if (!completer.isCompleted) {
      completer.completeError(
        tx['error'] ??
            const LocalDbError('unknown', 'IndexedDB transaction aborted.'),
      );
    }
  }).toJS;
  await completer.future;
}

bool _canCoordinate() {
  final nav = globalContext['navigator'];
  final hasLocks =
      nav != null && !nav.isUndefinedOrNull && (nav as JSObject).has('locks');
  final hasChannel = globalContext.has('BroadcastChannel');
  return hasLocks && hasChannel;
}

StorageFeatures _readFeatures() {
  final nav = globalContext['navigator'];
  final navObj = nav != null && !nav.isUndefinedOrNull ? nav as JSObject : null;
  final storage = navObj?['storage'];
  final storageObj = storage != null && !storage.isUndefinedOrNull
      ? storage as JSObject
      : null;
  final secure = globalContext['isSecureContext'];
  return StorageFeatures(
    secureContext:
        secure != null &&
        !secure.isUndefinedOrNull &&
        (secure as JSBoolean).toDart,
    workers: globalContext.has('Worker'),
    webAssembly: globalContext.has('WebAssembly'),
    opfsApi: storageObj != null && storageObj.has('getDirectory'),
    indexedDbApi: globalContext.has('indexedDB'),
    webLocks: navObj != null && navObj.has('locks'),
    broadcastChannel: globalContext.has('BroadcastChannel'),
  );
}

final class _BrowserLockManager implements CoordinationLockManager {
  @override
  Future<void> request(String name, Future<void> Function() callback) {
    final nav = globalContext['navigator'] as JSObject;
    final locks = nav['locks'] as JSObject;
    final jsCallback = ((JSAny? _) {
      return callback().toJS;
    }).toJS;
    final promise = locks.callMethod<JSPromise<JSAny?>>(
      'request'.toJS,
      name.toJS,
      jsCallback,
    );
    return promise.toDart.then<void>((_) {});
  }
}

final class _BrowserChannel implements CoordinationChannel {
  _BrowserChannel(String name) : _channel = _JsBroadcastChannel(name.toJS);

  final _JsBroadcastChannel _channel;
  bool _closed = false;

  @override
  void postMessage(Map<String, Object?> message) {
    if (_closed) return;
    _channel.postMessage(_toJsValue(message));
  }

  @override
  void onMessage(void Function(Map<String, Object?> message) handler) {
    _channel.onmessage = ((JSObject event) {
      if (_closed) return;
      final data = _fromJsValue(event['data']);
      if (data is Map) {
        handler(<String, Object?>{
          for (final entry in data.entries) entry.key.toString(): entry.value,
        });
      }
    }).toJS;
  }

  @override
  void close() {
    if (_closed) return;
    _closed = true;
    _channel.onmessage = null;
    _channel.close();
  }
}

final class _SqliteWasmEngine implements SqlBackendEngine {
  _SqliteWasmEngine({
    required this.sqlite3,
    required this.db,
    required this.backend,
    required this.persistent,
    required this.engine,
    required this.fts5,
    this.onFlush,
    this.onClose,
    this.onDestroy,
  });

  final JSObject sqlite3;
  final JSObject db;
  @override
  final String backend;
  @override
  final bool persistent;
  @override
  final String engine;
  @override
  final bool fts5;
  final Future<void> Function(Uint8List bytes)? onFlush;
  final Future<void> Function()? onClose;
  final Future<void> Function()? onDestroy;

  bool _open = true;

  void _need() {
    if (!_open) {
      throw const LocalDbError('closed', 'The local database is closed.');
    }
  }

  int _totalChanges() =>
      db.callMethod<JSNumber>('changes'.toJS, true.toJS).toDartInt;

  int _lastInsertRowId() {
    final capi = sqlite3['capi'] as JSObject;
    final raw = capi.callMethod<JSAny?>('sqlite3_last_insert_rowid'.toJS, db);
    return _jsNumber(raw).truncate();
  }

  Object? _validateParam(Object? value) {
    if (value is int && value.abs() > 9007199254740991) {
      throw const LocalDbError(
        'invalid',
        'Unsafe integer outside JavaScript safe integer range.',
      );
    }
    if (value == null ||
        value is String ||
        value is num ||
        value is Uint8List) {
      return value;
    }
    throw const LocalDbError('invalid', 'Unsupported SQL parameter');
  }

  JSAny? _bindParams(Object? params) {
    if (params == null) return null;
    if (params is List) {
      return _toJsValue([for (final v in params) _validateParam(v)]);
    }
    if (params is Map) {
      return _toJsValue({
        for (final entry in params.entries)
          entry.key.toString(): _validateParam(entry.value),
      });
    }
    throw const LocalDbError(
      'invalid',
      'Expected positional or named SQL parameters',
    );
  }

  @override
  int get schemaVersion {
    _need();
    final cols = JSArray<JSString>();
    final opts = JSObject()
      ..['sql'] = 'PRAGMA user_version'.toJS
      ..['rowMode'] = 'array'.toJS
      ..['columnNames'] = cols
      ..['returnValue'] = 'resultRows'.toJS;
    final rows = _fromJsValue(db.callMethod<JSAny?>('exec'.toJS, opts)) as List;
    if (rows.isEmpty) return 0;
    final firstRow = rows.first as List;
    return firstRow.isEmpty ? 0 : (firstRow.first as num).toInt();
  }

  @override
  set schemaVersion(int version) {
    _need();
    db.callMethod<JSAny?>('exec'.toJS, 'PRAGMA user_version = $version'.toJS);
  }

  @override
  Future<SqlRunResult> exec(String sql, [Object? params]) async {
    _need();
    final before = _totalChanges();
    try {
      if (params == null) {
        db.callMethod<JSAny?>('exec'.toJS, sql.toJS);
      } else {
        final opts = JSObject()
          ..['sql'] = sql.toJS
          ..['bind'] = _bindParams(params);
        db.callMethod<JSAny?>('exec'.toJS, opts);
      }
    } catch (error) {
      throw toLocalDbError(error, sqliteCode: _sqliteResultCode(error));
    }
    return (
      changes: _totalChanges() - before,
      lastInsertRowId: _lastInsertRowId(),
    );
  }

  @override
  Future<SqlRunResult> execMany(
    String sql,
    List<List<Object?>> parameterSets,
  ) async {
    _need();
    final before = _totalChanges();
    try {
      final stmt = db.callMethod<JSObject>('prepare'.toJS, sql.toJS);
      try {
        for (final set in parameterSets) {
          if (set.isNotEmpty) {
            stmt.callMethod<JSAny?>('bind'.toJS, _bindParams(set));
          }
          stmt.callMethod<JSAny?>('stepReset'.toJS);
        }
      } finally {
        stmt.callMethod<JSAny?>('finalize'.toJS);
      }
    } catch (error) {
      throw toLocalDbError(error, sqliteCode: _sqliteResultCode(error));
    }
    return (
      changes: _totalChanges() - before,
      lastInsertRowId: _lastInsertRowId(),
    );
  }

  @override
  Future<List<SqlRow>> query(String sql, [Object? params]) async {
    _need();
    final cols = JSArray<JSString>();
    final opts = JSObject()
      ..['sql'] = sql.toJS
      ..['rowMode'] = 'array'.toJS
      ..['columnNames'] = cols
      ..['returnValue'] = 'resultRows'.toJS;
    if (params != null) {
      opts['bind'] = _bindParams(params);
    }
    try {
      final rawRows =
          _fromJsValue(db.callMethod<JSAny?>('exec'.toJS, opts)) as List;
      final colLen = cols.length;
      final columnNames = <String>[
        for (var i = 0; i < colLen; i++)
          (cols.getProperty(i.toJS) as JSString).toDart,
      ];
      return <SqlRow>[
        for (final row in rawRows)
          <String, Object?>{
            for (var i = 0; i < columnNames.length; i++)
              columnNames[i]: (row as List)[i],
          },
      ];
    } catch (error) {
      throw toLocalDbError(error, sqliteCode: _sqliteResultCode(error));
    }
  }

  Uint8List _exportBytes() {
    final capi = sqlite3['capi'] as JSObject;
    final exported = capi.callMethod<JSUint8Array>(
      'sqlite3_js_db_export'.toJS,
      db,
    );
    return Uint8List.fromList(exported.toDart);
  }

  @override
  Future<void> flush() async {
    if (!_open || onFlush == null) return;
    try {
      await onFlush!(_exportBytes());
    } catch (error) {
      throw toLocalDbError(error, sqliteCode: _sqliteResultCode(error));
    }
  }

  @override
  Future<void> close() async {
    if (!_open) return;
    try {
      await flush();
    } finally {
      _open = false;
      db.callMethod<JSAny?>('close'.toJS);
      await onClose?.call();
    }
  }

  @override
  Future<void> destroy() async {
    if (_open) {
      _open = false;
      db.callMethod<JSAny?>('close'.toJS);
    }
    await onClose?.call();
    await onDestroy?.call();
  }
}

/// Browser SQLite WebAssembly provider implementing `@molecule/app-local-database`
/// and `@molecule/app-local-database-sqlite-wasm` parity:
/// ordered `opfs` -> `indexeddb` -> `memory` fallback with write/read-back
/// proof, `supersede` cleanup policy, multi-tab Web Locks + BroadcastChannel
/// coordination, `probe()`, `estimate()`, and `requestPersistence()`.
class SqliteWasmProvider implements SqlDatabaseProvider {
  SqliteWasmProvider({
    String namespace = 'molecule',
    List<WebDatabaseBackend> backends = defaultWebBackends,
    this.supersede = true,
    this.simulate,
    this.moduleUri,
    this.wasmUri,
    this.enableCoordination = true,
  }) : namespace = validateNamespace(namespace),
       backends = List<WebDatabaseBackend>.unmodifiable(backends);

  final String namespace;
  final List<WebDatabaseBackend> backends;
  final bool supersede;
  final SqliteWasmSimulate? simulate;
  final Uri? moduleUri;
  final Uri? wasmUri;
  final bool enableCoordination;

  Future<JSObject>? _sqlite3Future;

  Future<JSObject> _loadSqlite3() {
    return _sqlite3Future ??= _initSqlite3().catchError((Object error) {
      _sqlite3Future = null;
      throw error;
    });
  }

  Future<JSObject> _initSqlite3() async {
    JSFunction? initFn;
    final globalInit = globalContext['sqlite3InitModule'];
    if (globalInit != null && !globalInit.isUndefinedOrNull) {
      initFn = globalInit as JSFunction;
    } else if (moduleUri != null) {
      final mod = await importModule(moduleUri.toString().toJS).toDart;
      final defaultExport = mod['default'];
      if (defaultExport != null && !defaultExport.isUndefinedOrNull) {
        initFn = defaultExport as JSFunction;
      }
    }
    if (initFn == null) {
      throw const LocalDbError(
        'unavailable',
        'SQLite WASM module is not loaded. Provide moduleUri or load sqlite3InitModule.',
      );
    }

    final apiConfig = JSObject()
      ..['warn'] = ((JSAny? _) {}).toJS
      ..['log'] = ((JSAny? _) {}).toJS
      ..['error'] = ((JSAny? _) {}).toJS;
    globalContext['sqlite3ApiConfig'] = apiConfig;

    final options = JSObject()
      ..['print'] = ((JSAny? _) {}).toJS
      ..['printErr'] = ((JSAny? _) {}).toJS
      ..['locateFile'] = ((JSString file) {
        if (wasmUri != null) return wasmUri.toString().toJS;
        if (moduleUri != null)
          return moduleUri!.resolve(file.toDart).toString().toJS;
        return file;
      }).toJS;

    final promise = initFn.callAsFunction(null, options) as JSPromise<JSObject>;
    return promise.toDart;
  }

  JSObject _openDbWithBytes(JSObject sqlite3, Uint8List? existingBytes) {
    final oo1 = sqlite3['oo1'] as JSObject;
    final dbCtor = oo1['DB'] as JSFunction;
    final db = dbCtor.callAsConstructor<JSObject>(':memory:'.toJS);
    if (existingBytes != null && existingBytes.isNotEmpty) {
      final wasm = sqlite3['wasm'] as JSObject;
      final capi = sqlite3['capi'] as JSObject;
      final ptr = wasm.callMethod<JSAny?>(
        'allocFromTypedArray'.toJS,
        existingBytes.toJS,
      );
      final freeOnClose =
          (capi['SQLITE_DESERIALIZE_FREEONCLOSE'] as JSNumber).toDartInt;
      final resizeable =
          (capi['SQLITE_DESERIALIZE_RESIZEABLE'] as JSNumber).toDartInt;
      final rc = capi.callMethodVarArgs<JSNumber>(
        'sqlite3_deserialize'.toJS,
        <JSAny?>[
          db['pointer'],
          'main'.toJS,
          ptr,
          existingBytes.length.toJS,
          existingBytes.length.toJS,
          (freeOnClose | resizeable).toJS,
        ],
      ).toDartInt;
      if (rc != 0) {
        db.callMethod<JSAny?>('close'.toJS);
        throw LocalDbError(
          'sql',
          'Failed to restore persisted SQLite image (code $rc).',
          sqliteCode: rc,
        );
      }
    }
    db.callMethod<JSAny?>(
      'exec'.toJS,
      'PRAGMA temp_store = MEMORY; PRAGMA foreign_keys = ON;'.toJS,
    );
    return db;
  }

  (String version, bool fts5) _readEngineInfo(JSObject sqlite3, JSObject db) {
    final versionObj = sqlite3['version'] as JSObject?;
    final version = versionObj != null && !versionObj.isUndefinedOrNull
        ? (versionObj['libVersion'] as JSString).toDart
        : '3';
    final cols = JSArray<JSString>();
    final opts = JSObject()
      ..['sql'] = "SELECT sqlite_compileoption_used('ENABLE_FTS5')".toJS
      ..['rowMode'] = 'array'.toJS
      ..['columnNames'] = cols
      ..['returnValue'] = 'resultRows'.toJS;
    final rows = _fromJsValue(db.callMethod<JSAny?>('exec'.toJS, opts)) as List;
    final fts5 =
        rows.isNotEmpty &&
        (rows.first as List).isNotEmpty &&
        (rows.first as List).first == 1;
    return (version, fts5);
  }

  Future<SqlBackendEngine> _openBackend(
    DatabaseNames names,
    WebDatabaseBackend backend,
  ) async {
    final sqlite3 = await _loadSqlite3();
    switch (backend) {
      case WebDatabaseBackend.opfs:
        final existing = await _opfsReadFile(
          names.opfsSqliteDir,
          'database.sqlite',
        );
        final db = _openDbWithBytes(sqlite3, existing);
        final (version, fts5) = _readEngineInfo(sqlite3, db);
        return _SqliteWasmEngine(
          sqlite3: sqlite3,
          db: db,
          backend: 'opfs',
          persistent: true,
          engine: 'sqlite-wasm $version (opfs)',
          fts5: fts5,
          onFlush: (bytes) =>
              _opfsWriteFile(names.opfsSqliteDir, 'database.sqlite', bytes),
          onDestroy: () async {
            await _opfsRemoveTree(names.opfsSqliteDir);
            await _opfsRemoveEmptyAccountDir(names);
          },
        );
      case WebDatabaseBackend.indexeddb:
        final idbDb = await _openIdb(names.idbSqlite);
        try {
          final existing = await _idbReadBytes(idbDb);
          final db = _openDbWithBytes(sqlite3, existing);
          final (version, fts5) = _readEngineInfo(sqlite3, db);
          return _SqliteWasmEngine(
            sqlite3: sqlite3,
            db: db,
            backend: 'indexeddb',
            persistent: true,
            engine: 'sqlite-wasm $version (indexeddb)',
            fts5: fts5,
            onFlush: (bytes) => _idbWriteBytes(idbDb, bytes),
            onClose: () async {
              idbDb.callMethod<JSAny?>('close'.toJS);
            },
            onDestroy: () => _deleteIndexedDb(names.idbSqlite),
          );
        } catch (_) {
          idbDb.callMethod<JSAny?>('close'.toJS);
          rethrow;
        }
      case WebDatabaseBackend.memory:
        final db = _openDbWithBytes(sqlite3, null);
        final (version, fts5) = _readEngineInfo(sqlite3, db);
        return _SqliteWasmEngine(
          sqlite3: sqlite3,
          db: db,
          backend: 'memory',
          persistent: false,
          engine: 'sqlite-wasm $version (memory)',
          fts5: fts5,
        );
    }
  }

  @override
  Future<SqlDatabase> open(
    String name, {
    List<SqlMigration> migrations = const [],
  }) {
    final names = databaseNamesFor(namespace, name);
    final coordinate = enableCoordination && _canCoordinate();
    return CoordinatedDatabase.open(
      namespace: namespace,
      name: name,
      backends: backends,
      migrations: migrations,
      supersede: supersede,
      simulate: simulate,
      openBackend: (backend) => _openBackend(names, backend),
      hasLowerBackend: (backend) async =>
          backend == WebDatabaseBackend.indexeddb
          ? _hasIndexedDb(names.idbSqlite)
          : false,
      removeLowerBackend: (backend) async {
        if (backend == WebDatabaseBackend.indexeddb) {
          await _deleteIndexedDb(names.idbSqlite);
        }
      },
      locks: coordinate ? _BrowserLockManager() : null,
      channelFactory: coordinate ? (name) => _BrowserChannel(name) : null,
    );
  }

  @override
  Future<void> destroy(String name) async {
    final names = databaseNamesFor(namespace, name);
    try {
      final db = await open(name);
      await db.destroy();
    } catch (_) {
      // Best-effort live destroy before direct backend cleanup.
    }
    await Future.wait([
      _opfsRemoveTree(names.opfsSqliteDir).catchError((Object _) {}),
      _deleteIndexedDb(names.idbSqlite).catchError((Object _) {}),
    ]);
    await _opfsRemoveEmptyAccountDir(names).catchError((Object _) {});
  }

  @override
  Future<LocalStorageEstimate> estimate() => web_storage.estimate();

  @override
  Future<LocalPersistenceResult> requestPersistence() =>
      web_storage.requestPersistence();

  /// Opens a throwaway database using the production detection path, reports
  /// the selected backend and every attempt, removes it, and formats a summary.
  Future<StorageProbe> probe() async {
    final probeName = 'probe-${Random().nextInt(0x7fffffff).toRadixString(36)}';
    SqlDatabaseInfo? info;
    String? error;
    try {
      final db = await open(probeName);
      info = await db.info();
      await db.close();
    } catch (e) {
      error = describeError(e);
    }
    try {
      await destroy(probeName);
    } catch (_) {}
    final est = await estimate();
    return StorageProbe(
      features: _readFeatures(),
      database: info,
      error: error,
      estimate: est,
      summary: formatProbeSummary(database: info, error: error, estimate: est),
    );
  }
}

/// Convenience factory matching upstream `@molecule/app-local-database-sqlite-wasm`
/// `createProvider()`.
SqliteWasmProvider createSqliteWasmProvider({
  String namespace = 'molecule',
  List<WebDatabaseBackend> backends = defaultWebBackends,
  bool supersede = true,
  SqliteWasmSimulate? simulate,
  Uri? moduleUri,
  Uri? wasmUri,
}) => SqliteWasmProvider(
  namespace: namespace,
  backends: backends,
  supersede: supersede,
  simulate: simulate,
  moduleUri: moduleUri,
  wasmUri: wasmUri,
);
