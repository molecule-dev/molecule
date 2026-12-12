import 'dart:io';

import 'package:path_provider/path_provider.dart';
import 'package:sqlite3/sqlite3.dart';

import 'connection.dart';
import 'contracts.dart';

Future<File> _file(String name, Uri? root) async {
  final directory = root ?? (await getApplicationSupportDirectory()).uri;
  return File.fromUri(directory.resolve(name));
}

Future<Connection> connect(String name, Uri? root, Uri? wasm) async {
  final file = await _file(name, root);
  return Connection(sqlite3.open(file.path), 'native');
}

Future<void> remove(String name, Uri? root) async {
  final file = await _file(name, root);
  for (final suffix in ['', '-wal', '-shm', '-journal']) {
    final target = File(file.path + suffix);
    if (await target.exists()) await target.delete();
  }
}

Future<LocalStorageEstimate> estimate() async =>
    (supported: false, usage: null, quota: null, persisted: null);

Future<LocalPersistenceResult> requestPersistence() async =>
    (supported: false, persisted: false);
