import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:sqlite3/wasm.dart';

import 'connection.dart';
import 'contracts.dart';

Future<Connection> connect(String name, Uri? root, Uri? wasm) async {
  final sqlite = await WasmSqlite3.loadFromUrl(
    wasm ?? Uri.base.resolve('sqlite3.wasm'),
  );
  final fs = await IndexedDbFileSystem.open(
    dbName: name,
    writeAutomatically: false,
  );
  try {
    sqlite.registerVirtualFileSystem(fs, makeDefault: true);
    return Connection(
      sqlite.open('/database'),
      'indexeddb',
      flush: fs.flush,
      release: fs.close,
    );
  } catch (_) {
    await fs.close();
    rethrow;
  }
}

Future<void> remove(String name, Uri? root) =>
    IndexedDbFileSystem.deleteDatabase(name);

JSObject? _storageManager() {
  final navigator = globalContext['navigator'];
  if (navigator == null || navigator.isUndefinedOrNull) return null;
  final storage = (navigator as JSObject)['storage'];
  if (storage == null || storage.isUndefinedOrNull) return null;
  return storage as JSObject;
}

Future<LocalStorageEstimate> estimate() async {
  final storage = _storageManager();
  if (storage == null || !storage.has('estimate')) {
    return (supported: false, usage: null, quota: null, persisted: null);
  }
  try {
    final est = await (storage.callMethod<JSPromise<JSObject>>('estimate'.toJS))
        .toDart;
    bool? persisted;
    if (storage.has('persisted')) {
      final result = await (storage.callMethod<JSPromise<JSBoolean>>(
        'persisted'.toJS,
      )).toDart;
      persisted = result.toDart;
    }
    final usageVal = est['usage'];
    final quotaVal = est['quota'];
    return (
      supported: true,
      usage: usageVal != null && !usageVal.isUndefinedOrNull
          ? (usageVal as JSNumber).toDartInt
          : null,
      quota: quotaVal != null && !quotaVal.isUndefinedOrNull
          ? (quotaVal as JSNumber).toDartInt
          : null,
      persisted: persisted,
    );
  } catch (_) {
    return (supported: false, usage: null, quota: null, persisted: null);
  }
}

Future<LocalPersistenceResult> requestPersistence() async {
  final storage = _storageManager();
  if (storage == null || !storage.has('persist')) {
    return (supported: false, persisted: false);
  }
  try {
    if (storage.has('persisted')) {
      final already = await (storage.callMethod<JSPromise<JSBoolean>>(
        'persisted'.toJS,
      )).toDart;
      if (already.toDart) return (supported: true, persisted: true);
    }
    final granted = await (storage.callMethod<JSPromise<JSBoolean>>(
      'persist'.toJS,
    )).toDart;
    return (supported: true, persisted: granted.toDart);
  } catch (_) {
    return (supported: true, persisted: false);
  }
}
