import 'dart:convert';

import 'migrations.dart';

final _safeName = RegExp(r'^[a-z0-9_-]{1,64}$');

String _hex(String text) => utf8
    .encode(text)
    .map((byte) => byte.toRadixString(16).padLeft(2, '0'))
    .join();

/// Validates and normalizes the provider namespace prefix.
String validateNamespace(String namespace) {
  final trimmed = namespace.trim();
  if (trimmed.isEmpty || !_safeName.hasMatch(trimmed)) {
    throw const LocalDbError(
      'invalid',
      'SQLite WASM database provider requires a non-empty namespace matching /^[a-z0-9_-]{1,64}\$/.',
    );
  }
  return trimmed;
}

/// Encodes a logical database name as a case-safe filesystem key.
/// Safe lower-case ASCII names pass unchanged; everything else is UTF-8
/// hex-encoded with an `x-` prefix.
String storageKey(String name) {
  if (name.isEmpty) {
    throw const LocalDbError(
      'invalid',
      'A local database needs a non-empty name.',
    );
  }
  if (_safeName.hasMatch(name) && !name.startsWith('x-')) return name;
  final encoded = _hex(name);
  if (encoded.length > 200) {
    throw const LocalDbError('invalid', 'The local database name is too long.');
  }
  return 'x-$encoded';
}

/// Derived OPFS, IndexedDB, Web Lock, and BroadcastChannel names for one DB.
final class DatabaseNames {
  const DatabaseNames({
    required this.key,
    required this.opfsRoot,
    required this.opfsSqliteDir,
    required this.opfsVfs,
    required this.idbSqlite,
    required this.ownerLock,
    required this.control,
    required String base,
  }) : _base = base;

  final String _base;
  final String key;
  final String opfsRoot;
  final String opfsSqliteDir;
  final String opfsVfs;
  final String idbSqlite;
  final String ownerLock;
  final String control;

  String clientLock(String clientId) => '$_base:client:$clientId';
  String channel(String clientId) => '$_base:client:$clientId';
}

/// Computes every shared storage, lock, and channel name for `(namespace, name)`.
DatabaseNames databaseNamesFor(String namespace, String name) {
  final ns = validateNamespace(namespace);
  final key = storageKey(name);
  final base = '$ns:$key';
  return DatabaseNames(
    key: key,
    opfsRoot: ns,
    opfsSqliteDir: '/$ns/$key/sqlite',
    opfsVfs: 'sahpool-$ns-$key',
    idbSqlite: '$base:sqlite',
    ownerLock: '$base:owner',
    control: '$base:control',
    base: base,
  );
}
