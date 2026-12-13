import 'dart:async';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:web/web.dart' as web;

import 'src/blob_names.dart';
import 'src/local.dart';

const String _partSuffix = '.part';
const String _idbBlobsStore = 'blobs';
const String _idbSizesStore = 'sizes';

Future<JSObject?> _opfsDirectory(String path, {required bool create}) async {
  final nav = globalContext['navigator'];
  if (nav == null || !nav.isA<JSObject>()) {
    throw const LocalBlobError('unavailable', 'Navigator is unavailable.');
  }
  final storage = (nav as JSObject)['storage'];
  if (storage == null || !storage.isA<JSObject>()) {
    throw const LocalBlobError(
      'unavailable',
      'Browser StorageManager is unavailable.',
    );
  }
  final storageObj = storage as JSObject;
  if (!storageObj.has('getDirectory')) {
    throw const LocalBlobError(
      'unavailable',
      'Origin Private File System is not supported.',
    );
  }
  var dir = await storageObj
      .callMethod<JSPromise<JSObject>>('getDirectory'.toJS)
      .toDart;
  for (final part in path.split('/').where((s) => s.isNotEmpty)) {
    try {
      dir = await dir
          .callMethod<JSPromise<JSObject>>(
            'getDirectoryHandle'.toJS,
            part.toJS,
            {'create': create}.jsify()!,
          )
          .toDart;
    } catch (error) {
      if (!create && _isNotFound(error)) return null;
      rethrow;
    }
  }
  return dir;
}

Future<void> _opfsRemoveTree(String path) async {
  final parts = path.split('/').where((s) => s.isNotEmpty).toList();
  if (parts.isEmpty) return;
  final last = parts.removeLast();
  final parent = await _opfsDirectory(parts.join('/'), create: false);
  if (parent == null) return;
  try {
    await parent
        .callMethod<JSPromise<JSAny?>>(
          'removeEntry'.toJS,
          last.toJS,
          {'recursive': true}.jsify()!,
        )
        .toDart;
  } catch (error) {
    if (!_isNotFound(error)) rethrow;
  }
}

bool _isNotFound(Object error) {
  if (error is web.DOMException && error.name == 'NotFoundError') return true;
  return error.toString().contains('NotFoundError');
}

String _partName(String file) {
  final rand = math.Random.secure().nextInt(0xffffffff).toRadixString(16);
  return '$file.$rand$_partSuffix';
}

Future<void> _writeOpfsFile(
  JSObject fileHandle,
  Stream<List<int>> chunks,
) async {
  final writable = await fileHandle
      .callMethod<JSPromise<JSObject>>('createWritable'.toJS)
      .toDart;
  var closed = false;
  try {
    await for (final chunk in chunks) {
      final bytes = chunk is Uint8List ? chunk : Uint8List.fromList(chunk);
      await writable
          .callMethod<JSPromise<JSAny?>>('write'.toJS, bytes.toJS)
          .toDart;
    }
    await writable.callMethod<JSPromise<JSAny?>>('close'.toJS).toDart;
    closed = true;
  } catch (_) {
    if (!closed) {
      try {
        await writable.callMethod<JSPromise<JSAny?>>('abort'.toJS).toDart;
      } catch (_) {}
    }
    rethrow;
  }
}

Future<Uint8List> _readOpfsFile(JSObject fileHandle) async {
  final file = await fileHandle
      .callMethod<JSPromise<web.File>>('getFile'.toJS)
      .toDart;
  final buf = await file.arrayBuffer().toDart;
  return Uint8List.fromList(buf.toDart.asUint8List());
}

Future<BlobStorageDriver> _openOpfsDriver(BlobStoreNames names) async {
  final root = await _opfsDirectory(names.opfsBlobDir, create: true);
  if (root == null) {
    throw const LocalBlobError(
      'unavailable',
      'Could not create OPFS blob directory.',
    );
  }
  // Real write + read-back verification probe (catches private-mode blocks).
  final probe = await root
      .callMethod<JSPromise<JSObject>>(
        'getFileHandle'.toJS,
        '.probe'.toJS,
        {'create': true}.jsify()!,
      )
      .toDart;
  try {
    await _writeOpfsFile(probe, Stream.value(const [1, 2, 3]));
    final readBack = await _readOpfsFile(probe);
    if (readBack.length != 3 ||
        readBack[0] != 1 ||
        readBack[1] != 2 ||
        readBack[2] != 3) {
      throw const LocalBlobError(
        'unavailable',
        'OPFS write probe read back unexpected bytes.',
      );
    }
  } finally {
    try {
      await root
          .callMethod<JSPromise<JSAny?>>('removeEntry'.toJS, '.probe'.toJS)
          .toDart;
    } catch (_) {}
  }

  return _OpfsWebDriver(root, names);
}

final class _OpfsWebDriver implements BlobStorageDriver {
  const _OpfsWebDriver(this._root, this._names);

  final JSObject _root;
  final BlobStoreNames _names;

  @override
  WebBlobBackendKind get kind => WebBlobBackendKind.opfs;

  Future<({JSObject directory, String file})?> _locate(
    String key, {
    required bool create,
  }) async {
    final path = blobPath(key);
    try {
      final dir = await _root
          .callMethod<JSPromise<JSObject>>(
            'getDirectoryHandle'.toJS,
            path.shard.toJS,
            {'create': create}.jsify()!,
          )
          .toDart;
      return (directory: dir, file: path.file);
    } catch (error) {
      if (!create && _isNotFound(error)) return null;
      rethrow;
    }
  }

  Future<JSObject?> _find(String key) async {
    final loc = await _locate(key, create: false);
    if (loc == null) return null;
    try {
      return await loc.directory
          .callMethod<JSPromise<JSObject>>('getFileHandle'.toJS, loc.file.toJS)
          .toDart;
    } catch (error) {
      if (_isNotFound(error)) return null;
      rethrow;
    }
  }

  @override
  Future<int> put(String key, Uint8List bytes) =>
      putStream(key, Stream<List<int>>.value(bytes));

  @override
  Future<int> putStream(String key, Stream<List<int>> chunks) async {
    final loc = (await _locate(key, create: true))!;
    final part = _partName(loc.file);
    final staging = await loc.directory
        .callMethod<JSPromise<JSObject>>(
          'getFileHandle'.toJS,
          part.toJS,
          {'create': true}.jsify()!,
        )
        .toDart;
    var total = 0;
    try {
      await _writeOpfsFile(
        staging,
        chunks.map((chunk) {
          total += chunk.length;
          return chunk;
        }),
      );
      if (staging.has('move')) {
        try {
          await loc.directory
              .callMethod<JSPromise<JSAny?>>('removeEntry'.toJS, loc.file.toJS)
              .toDart;
        } catch (_) {}
        await staging
            .callMethod<JSPromise<JSAny?>>('move'.toJS, loc.file.toJS)
            .toDart;
      } else {
        final finalHandle = await loc.directory
            .callMethod<JSPromise<JSObject>>(
              'getFileHandle'.toJS,
              loc.file.toJS,
              {'create': true}.jsify()!,
            )
            .toDart;
        final copied = await _readOpfsFile(staging);
        await _writeOpfsFile(finalHandle, Stream<List<int>>.value(copied));
        await loc.directory
            .callMethod<JSPromise<JSAny?>>('removeEntry'.toJS, part.toJS)
            .toDart;
      }
      return total;
    } catch (_) {
      try {
        await loc.directory
            .callMethod<JSPromise<JSAny?>>('removeEntry'.toJS, part.toJS)
            .toDart;
      } catch (_) {}
      rethrow;
    }
  }

  @override
  Future<Uint8List?> get(String key) async {
    final handle = await _find(key);
    if (handle == null) return null;
    return _readOpfsFile(handle);
  }

  @override
  Future<bool> has(String key) async => (await _find(key)) != null;

  @override
  Future<bool> delete(String key) async {
    final loc = await _locate(key, create: false);
    if (loc == null) return false;
    try {
      await loc.directory
          .callMethod<JSPromise<JSAny?>>('removeEntry'.toJS, loc.file.toJS)
          .toDart;
      return true;
    } catch (error) {
      if (_isNotFound(error)) return false;
      rethrow;
    }
  }

  @override
  Future<({int count, int bytes})> usage() async {
    var count = 0;
    var bytes = 0;
    final shardIter = _root.callMethod<JSObject>('values'.toJS);
    while (true) {
      final step = await shardIter
          .callMethod<JSPromise<JSObject>>('next'.toJS)
          .toDart;
      if ((step['done'] as JSBoolean?)?.toDart == true) break;
      final shard = step['value'] as JSObject;
      if ((shard['kind'] as JSString?)?.toDart != 'directory') continue;
      final fileIter = shard.callMethod<JSObject>('values'.toJS);
      while (true) {
        final fStep = await fileIter
            .callMethod<JSPromise<JSObject>>('next'.toJS)
            .toDart;
        if ((fStep['done'] as JSBoolean?)?.toDart == true) break;
        final entry = fStep['value'] as JSObject;
        final kind = (entry['kind'] as JSString?)?.toDart;
        final name = (entry['name'] as JSString?)?.toDart ?? '';
        if (kind != 'file' || name.endsWith(_partSuffix)) continue;
        final file = await entry
            .callMethod<JSPromise<web.File>>('getFile'.toJS)
            .toDart;
        count++;
        bytes += file.size;
      }
    }
    return (count: count, bytes: bytes);
  }

  @override
  Future<void> close() async {}

  @override
  Future<void> destroy() async {
    await _opfsRemoveTree(_names.opfsBlobDir);
    try {
      final parent = await _opfsDirectory(_names.opfsRoot, create: false);
      if (parent != null) {
        await parent
            .callMethod<JSPromise<JSAny?>>('removeEntry'.toJS, _names.key.toJS)
            .toDart;
      }
    } catch (_) {
      // Account dir stays intact if sibling stores live beside blobs/.
    }
  }
}

// ── IndexedDB backend ────────────────────────────────────────────────────────

Future<T> _idbRequest<T extends JSAny?>(web.IDBRequest request) {
  final completer = Completer<T>();
  request.onsuccess = ((web.Event _) {
    if (!completer.isCompleted) completer.complete(request.result as T);
  }).toJS;
  request.onerror = ((web.Event _) {
    if (!completer.isCompleted) {
      completer.completeError(
        request.error ?? StateError('IndexedDB request failed'),
      );
    }
  }).toJS;
  return completer.future;
}

Future<void> _idbDone(web.IDBTransaction tx) {
  final completer = Completer<void>();
  tx.oncomplete = ((web.Event _) {
    if (!completer.isCompleted) completer.complete();
  }).toJS;
  tx.onabort = ((web.Event _) {
    if (!completer.isCompleted) {
      completer.completeError(
        tx.error ?? StateError('IndexedDB transaction aborted'),
      );
    }
  }).toJS;
  tx.onerror = ((web.Event _) {
    if (!completer.isCompleted) {
      completer.completeError(
        tx.error ?? StateError('IndexedDB transaction failed'),
      );
    }
  }).toJS;
  return completer.future;
}

Future<web.IDBDatabase> _openIdb(String name) {
  final completer = Completer<web.IDBDatabase>();
  final req = web.window.indexedDB.open(name, 1);
  req.onupgradeneeded = ((web.Event _) {
    final db = req.result as web.IDBDatabase;
    if (!db.objectStoreNames.contains(_idbBlobsStore)) {
      db.createObjectStore(_idbBlobsStore);
    }
    if (!db.objectStoreNames.contains(_idbSizesStore)) {
      db.createObjectStore(_idbSizesStore);
    }
  }).toJS;
  req.onsuccess = ((web.Event _) {
    if (!completer.isCompleted) {
      completer.complete(req.result as web.IDBDatabase);
    }
  }).toJS;
  req.onerror = ((web.Event _) {
    if (!completer.isCompleted) {
      completer.completeError(req.error ?? StateError('IndexedDB open failed'));
    }
  }).toJS;
  req.onblocked = ((web.Event _) {
    if (!completer.isCompleted) {
      completer.completeError(StateError('IndexedDB open blocked'));
    }
  }).toJS;
  return completer.future;
}

Future<void> _deleteIdb(String name) async {
  final completer = Completer<void>();
  final req = web.window.indexedDB.deleteDatabase(name);
  req.onsuccess = ((web.Event _) {
    if (!completer.isCompleted) completer.complete();
  }).toJS;
  req.onerror = ((web.Event _) {
    if (!completer.isCompleted) {
      completer.completeError(
        req.error ?? StateError('IndexedDB deleteDatabase failed'),
      );
    }
  }).toJS;
  await completer.future;
}

Future<BlobStorageDriver> _openIdbDriver(BlobStoreNames names) async {
  final db = await _openIdb(names.idbBlobs);
  db.onversionchange = ((web.Event _) => db.close()).toJS;

  Future<void> putRaw(String key, Uint8List bytes) async {
    final tx = db.transaction(
      [_idbBlobsStore.toJS, _idbSizesStore.toJS].toJS,
      'readwrite',
    );
    final blob = web.Blob([Uint8List.fromList(bytes).toJS].toJS);
    tx.objectStore(_idbBlobsStore).put(blob, key.toJS);
    tx.objectStore(_idbSizesStore).put(bytes.length.toJS, key.toJS);
    await _idbDone(tx);
  }

  // Real write + read-back + delete probe.
  await putRaw('.probe', Uint8List.fromList(const [1, 2, 3]));
  final readTx = db.transaction(_idbBlobsStore.toJS, 'readonly');
  final raw = await _idbRequest<JSAny?>(
    readTx.objectStore(_idbBlobsStore).get('.probe'.toJS),
  );
  if (raw == null || !raw.isA<web.Blob>()) {
    db.close();
    throw const LocalBlobError('unavailable', 'IndexedDB probe read failed.');
  }
  final readBytes = (await (raw as web.Blob).arrayBuffer().toDart).toDart
      .asUint8List();
  if (readBytes.length != 3 || readBytes[0] != 1) {
    db.close();
    throw const LocalBlobError(
      'unavailable',
      'IndexedDB probe read back unexpected bytes.',
    );
  }
  final delTx = db.transaction(
    [_idbBlobsStore.toJS, _idbSizesStore.toJS].toJS,
    'readwrite',
  );
  delTx.objectStore(_idbBlobsStore).delete('.probe'.toJS);
  delTx.objectStore(_idbSizesStore).delete('.probe'.toJS);
  await _idbDone(delTx);

  return _IdbWebDriver(db, names);
}

final class _IdbWebDriver implements BlobStorageDriver {
  const _IdbWebDriver(this._db, this._names);

  final web.IDBDatabase _db;
  final BlobStoreNames _names;

  @override
  WebBlobBackendKind get kind => WebBlobBackendKind.indexeddb;

  @override
  Future<int> put(String key, Uint8List bytes) async {
    blobPath(key);
    final copy = Uint8List.fromList(bytes);
    final tx = _db.transaction(
      [_idbBlobsStore.toJS, _idbSizesStore.toJS].toJS,
      'readwrite',
    );
    final blob = web.Blob([copy.toJS].toJS);
    tx.objectStore(_idbBlobsStore).put(blob, key.toJS);
    tx.objectStore(_idbSizesStore).put(copy.length.toJS, key.toJS);
    await _idbDone(tx);
    return copy.length;
  }

  @override
  Future<int> putStream(String key, Stream<List<int>> chunks) async {
    blobPath(key);
    final builder = BytesBuilder(copy: false);
    await for (final chunk in chunks) {
      builder.add(chunk);
    }
    return put(key, builder.takeBytes());
  }

  @override
  Future<Uint8List?> get(String key) async {
    blobPath(key);
    final tx = _db.transaction(_idbBlobsStore.toJS, 'readonly');
    final result = await _idbRequest<JSAny?>(
      tx.objectStore(_idbBlobsStore).get(key.toJS),
    );
    if (result == null || !result.isA<web.Blob>()) return null;
    final buf = await (result as web.Blob).arrayBuffer().toDart;
    return Uint8List.fromList(buf.toDart.asUint8List());
  }

  @override
  Future<bool> has(String key) async {
    blobPath(key);
    final tx = _db.transaction(_idbSizesStore.toJS, 'readonly');
    final count = await _idbRequest<JSNumber>(
      tx.objectStore(_idbSizesStore).count(key.toJS),
    );
    return count.toDartInt > 0;
  }

  @override
  Future<bool> delete(String key) async {
    blobPath(key);
    final tx = _db.transaction(
      [_idbBlobsStore.toJS, _idbSizesStore.toJS].toJS,
      'readwrite',
    );
    final hadFuture = _idbRequest<JSNumber>(
      tx.objectStore(_idbSizesStore).count(key.toJS),
    );
    tx.objectStore(_idbBlobsStore).delete(key.toJS);
    tx.objectStore(_idbSizesStore).delete(key.toJS);
    await _idbDone(tx);
    return (await hadFuture).toDartInt > 0;
  }

  @override
  Future<({int count, int bytes})> usage() async {
    final tx = _db.transaction(_idbSizesStore.toJS, 'readonly');
    final sizes = await _idbRequest<JSArray<JSNumber>>(
      tx.objectStore(_idbSizesStore).getAll(),
    );
    final list = sizes.toDart;
    var total = 0;
    for (final n in list) {
      total += n.toDartInt;
    }
    return (count: list.length, bytes: total);
  }

  @override
  Future<void> close() async => _db.close();

  @override
  Future<void> destroy() async {
    _db.close();
    await _deleteIdb(_names.idbBlobs);
  }
}

Future<BlobQuotaEstimate> _estimateBrowserQuota() async {
  final nav = globalContext['navigator'];
  if (nav == null || !nav.isA<JSObject>()) return const BlobQuotaEstimate();
  final storage = (nav as JSObject)['storage'];
  if (storage == null || !storage.isA<JSObject>()) {
    return const BlobQuotaEstimate();
  }
  final obj = storage as JSObject;
  if (!obj.has('estimate')) return const BlobQuotaEstimate();
  try {
    final est = await obj
        .callMethod<JSPromise<JSObject>>('estimate'.toJS)
        .toDart;
    return BlobQuotaEstimate(
      usage: (est['usage'] as JSNumber?)?.toDartInt,
      quota: (est['quota'] as JSNumber?)?.toDartInt,
    );
  } catch (_) {
    return const BlobQuotaEstimate();
  }
}

/// Browser OPFS -> IndexedDB -> memory fallback blob store provider.
FallbackBlobStoreProvider createWebBlobStoreProvider({
  String namespace = 'molecule',
  List<WebBlobBackendKind> backends = const [
    WebBlobBackendKind.opfs,
    WebBlobBackendKind.indexeddb,
    WebBlobBackendKind.memory,
  ],
  bool supersede = true,
}) {
  final memoryStores = <String, Map<String, Uint8List>>{};
  return FallbackBlobStoreProvider(
    namespace: namespace,
    supersede: supersede,
    quotaEstimator: _estimateBrowserQuota,
    candidates: [
      for (final kind in backends)
        switch (kind) {
          WebBlobBackendKind.opfs => BlobBackendCandidate(
            kind: WebBlobBackendKind.opfs,
            open: _openOpfsDriver,
            destroy: (names) => _opfsRemoveTree(names.opfsBlobDir),
          ),
          WebBlobBackendKind.indexeddb => BlobBackendCandidate(
            kind: WebBlobBackendKind.indexeddb,
            open: _openIdbDriver,
            destroy: (names) => _deleteIdb(names.idbBlobs),
          ),
          WebBlobBackendKind.memory => BlobBackendCandidate(
            kind: WebBlobBackendKind.memory,
            open: (names) async => MemoryBlobStorageDriver(
              memoryStores.putIfAbsent(names.idbBlobs, () => {}),
            ),
            destroy: (names) async => memoryStores.remove(names.idbBlobs),
          ),
        },
    ],
  );
}
