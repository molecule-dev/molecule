import 'dart:convert';
import 'dart:typed_data';

import 'package:molecule_core/molecule_core.dart';
import 'package:sembast/blob.dart';
import 'package:sembast/sembast.dart';

import 'local_io.dart' if (dart.library.js_interop) 'local_web.dart';

const documentDatabaseBond = Bond<LocalDatabaseProvider>('document-database');
const localBlobStoreBond = Bond<LocalBlobStoreProvider>('local-blob-store');

abstract interface class LocalDatabaseProvider {
  Future<Database> open(String name);
  Future<void> destroy(String name);
}

/// A native file or IndexedDB document database. Encodes names to prevent
/// directory traversal and keep account identifiers distinct on all platforms.
class DocumentDatabaseProvider implements LocalDatabaseProvider {
  const DocumentDatabaseProvider({this.factory});
  final DatabaseFactory? factory;

  Future<(DatabaseFactory, String)> _target(String name) async {
    if (name.isEmpty) throw ArgumentError.value(name, 'name');
    final file =
        'molecule-${utf8.encode(name).map((b) => b.toRadixString(16).padLeft(2, '0')).join()}.db';
    return factory == null ? databaseTarget(file) : (factory!, file);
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
  Future<LocalBlobStore> open(String name) async =>
      LocalBlobStore._(name, await databases.open('blobs/$name'), this);
  @override
  Future<void> destroy(String name) => databases.destroy('blobs/$name');
}

/// Byte values are read back inside the transaction before commit. Copies
/// isolate callers from mutable byte buffers held by the database driver.
class LocalBlobStore {
  LocalBlobStore._(this.name, this._db, this._owner);
  final String name;
  final Database _db;
  final LocalBlobStoreProvider _owner;
  final _store = StoreRef<String, Blob>('payloads');

  RecordRef<String, Blob> _record(String key) {
    if (key.isEmpty || utf8.encode(key).length > 100)
      throw ArgumentError.value(key, 'key');
    return _store.record(key);
  }

  Future<int> put(String key, Uint8List bytes) async {
    final record = _record(key);
    final data = Blob.fromList(bytes);
    return _db.transaction((tx) async {
      await record.put(tx, data);
      if (await record.get(tx) != data)
        throw StateError('Blob verification failed');
      return data.length;
    });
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
    final records = await _store.find(_db);
    return (
      count: records.length,
      bytes: records.fold<int>(0, (n, record) => n + record.value.length),
    );
  }

  Future<void> close() => _db.close();
  Future<void> destroy() async {
    await close();
    await _owner.destroy(name);
  }
}
