import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:molecule_core/molecule_core.dart';
import 'package:sembast/blob.dart';
import 'package:sembast/sembast.dart';

import 'local_io.dart' if (dart.library.js_interop) 'local_web.dart';

const documentDatabaseBond = Bond<LocalDatabaseProvider>('document-database');
const localBlobStoreBond = Bond<LocalBlobStoreProvider>('local-blob-store');

enum BlobBackend { native, opfs, indexeddb, memory }

typedef BlobAttempt = ({BlobBackend backend, bool ok, int milliseconds});
typedef BlobInfo = ({
  String name,
  BlobBackend backend,
  bool persistent,
  List<BlobAttempt> attempts,
});

class LocalBlobError implements Exception {
  const LocalBlobError(this.code, this.message, {this.cause});
  final String code, message;
  final Object? cause;
  factory LocalBlobError.fromJson(Map<String, String> wire) =>
      LocalBlobError(wire['code']!, wire['message']!);
  Map<String, String> toJson() => {'code': code, 'message': message};
  @override
  String toString() => 'LocalBlobError($code): $message';
}

abstract interface class LocalDatabaseProvider {
  BlobBackend get backend;
  Future<Database> open(String name);
  Future<void> destroy(String name);
}

/// A native file or IndexedDB document database. Encodes names to prevent
/// directory traversal and keep account identifiers distinct on all platforms.
class DocumentDatabaseProvider implements LocalDatabaseProvider {
  const DocumentDatabaseProvider({this.factory, this.directory});
  final Uri? directory;
  @override
  BlobBackend get backend => factory != null
      ? BlobBackend.memory
      : kIsWeb
      ? BlobBackend.indexeddb
      : BlobBackend.native;
  final DatabaseFactory? factory;

  Future<(DatabaseFactory, String)> _target(String name) async {
    if (name.isEmpty) throw ArgumentError.value(name, 'name');
    final file =
        'molecule-${utf8.encode(name).map((b) => b.toRadixString(16).padLeft(2, '0')).join()}.db';
    return factory == null ? databaseTarget(file, directory) : (factory!, file);
  }

  @override
  Future<Database> open(String name) async {
    final (driver, path) = await _target(name);
    return driver.openDatabase(path);
  }

  @override
  Future<void> destroy(String name) async {
    final (driver, path) = await _target(name);
    await driver.deleteDatabase(path);
  }
}

abstract interface class LocalBlobStoreProvider {
  Future<LocalBlobStore> open(String name);
  Future<void> destroy(String name);
}

class DocumentBlobStoreProvider implements LocalBlobStoreProvider {
  const DocumentBlobStoreProvider({
    this.databases = const DocumentDatabaseProvider(),
  });
  final LocalDatabaseProvider databases;
  @override
  Future<LocalBlobStore> open(String name) async {
    if (name.isEmpty) throw ArgumentError.value(name, 'name');
    final watch = Stopwatch()..start();
    try {
      final db = await databases.open('blobs/$name');
      return LocalBlobStore._(name, db, this, (
        backend: databases.backend,
        ok: true,
        milliseconds: watch.elapsedMilliseconds,
      ));
    } catch (error) {
      if (isBlobQuotaError(error)) throw toLocalBlobError(error);
      throw LocalBlobError(
        'unavailable',
        'Cannot open blob storage',
        cause: error,
      );
    }
  }

  @override
  Future<void> destroy(String name) => databases.destroy('blobs/$name');
}

/// Byte values are read back inside the transaction before commit. Copies
/// isolate callers from mutable byte buffers held by the database driver.
class LocalBlobStore {
  LocalBlobStore._(this.name, this._db, this._owner, this._attempt);
  final BlobAttempt _attempt;
  bool _closed = false;
  void _checkOpen() {
    if (_closed) throw const LocalBlobError('closed', 'Blob store closed');
  }

  Future<BlobInfo> info() async => (
    name: name,
    backend: _attempt.backend,
    persistent: _attempt.backend != BlobBackend.memory,
    attempts: List<BlobAttempt>.unmodifiable([_attempt]),
  );
  final String name;
  final Database _db;
  final LocalBlobStoreProvider _owner;
  final _store = StoreRef<String, Blob>('payloads');

  RecordRef<String, Blob> _record(String key) {
    _checkOpen();
    if (key.isEmpty || utf8.encode(key).length > 100)
      throw ArgumentError.value(key, 'key');
    return _store.record(key);
  }

  Future<int> put(String key, Uint8List bytes) async {
    final record = _record(key);
    final data = Blob.fromList(bytes);
    try {
      return await _db.transaction((tx) async {
        await record.put(tx, data);
        if (await record.get(tx) != data)
          throw StateError('Blob verification failed');
        return data.length;
      });
    } catch (error) {
      throw toLocalBlobError(error);
    }
  }

  Future<int> putStream(String key, Stream<List<int>> chunks) async {
    _record(key);
    final buffer = BytesBuilder();
    await for (final chunk in chunks) {
      buffer.add(chunk);
    }
    return put(key, buffer.takeBytes());
  }

  Future<Uint8List?> get(String key) async {
    final data = await _record(key).get(_db);
    return data == null ? null : Uint8List.fromList(data.bytes);
  }

  Future<Stream<Uint8List>?> stream(String key) async {
    final data = await get(key);
    return data == null ? null : Stream.value(data);
  }

  Future<bool> has(String key) async => _record(key).exists(_db);
  Future<bool> delete(String key) async =>
      await _record(key).delete(_db) != null;
  Future<({int count, int bytes})> usage() async {
    _checkOpen();
    final records = await _store.find(_db);
    return (
      count: records.length,
      bytes: records.fold<int>(0, (n, record) => n + record.value.length),
    );
  }

  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    await _db.close();
  }

  Future<void> destroy() async {
    await close();
    await _owner.destroy(name);
  }
}

bool isBlobQuotaError(Object error) {
  if (error is LocalBlobError) return error.code == 'quota-exceeded';
  return RegExp(
    r'QuotaExceededError|NS_ERROR_DOM_QUOTA_REACHED|No space left on device|Disk quota exceeded',
    caseSensitive: false,
  ).hasMatch(error.toString());
}

LocalBlobError toLocalBlobError(Object error) {
  if (error is LocalBlobError) return error;
  return LocalBlobError(
    isBlobQuotaError(error)
        ? 'quota-exceeded'
        : error is ArgumentError
        ? 'invalid'
        : 'unknown',
    error.toString(),
    cause: error,
  );
}

Map<String, String> toBlobWire(Object error) =>
    toLocalBlobError(error).toJson();
LocalBlobError fromBlobWire(Map<String, String> wire) =>
    LocalBlobError.fromJson(wire);
String describeBlobError(Object error) =>
    error is LocalBlobError ? error.message : error.toString();

LocalBlobStoreProvider getBlobProvider() =>
    get(localBlobStoreBond) ??
    (throw const LocalBlobError(
      'unavailable',
      'Local blob store provider not configured',
    ));
Future<LocalBlobStore> openLocalBlobStore(String name) async =>
    getBlobProvider().open(name);
Future<void> destroyLocalBlobStore(String name) async =>
    getBlobProvider().destroy(name);
