import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'local.dart';

final RegExp _safeNamePattern = RegExp(r'^[a-z0-9_-]{1,64}$');

String _hexEncode(String text) {
  final bytes = utf8.encode(text);
  final buffer = StringBuffer();
  for (final byte in bytes) {
    buffer.write(byte.toRadixString(16).padLeft(2, '0'));
  }
  return buffer.toString();
}

/// Validates and trims the provider namespace prefix (`/^[a-z0-9_-]{1,64}$/`).
String validateBlobNamespace(String namespace) {
  final trimmed = namespace.trim();
  if (trimmed.isEmpty || !_safeNamePattern.hasMatch(trimmed)) {
    throw const LocalBlobError(
      'invalid',
      'Local blob store provider requires a non-empty namespace matching /^[a-z0-9_-]{1,64}\$/.',
    );
  }
  return trimmed;
}

/// Encodes a store name into a case-safe deterministic filesystem key.
/// Safe lower-case ASCII names not starting with `x-` pass unchanged; anything
/// else is UTF-8 hex-encoded with an `x-` prefix.
String blobStorageKey(String name) {
  if (name.isEmpty) {
    throw const LocalBlobError(
      'invalid',
      'A local blob store needs a non-empty name.',
    );
  }
  if (_safeNamePattern.hasMatch(name) && !name.startsWith('x-')) return name;
  final encoded = _hexEncode(name);
  if (encoded.length > 200) {
    throw const LocalBlobError(
      'invalid',
      'The local blob store name is too long.',
    );
  }
  return 'x-$encoded';
}

/// Maps a blob key (1–100 UTF-8 bytes) to a 2-hex-char FNV-1a shard directory
/// and a case-safe filename (`k-<key>` or `x-<hex>`).
({String shard, String file}) blobPath(String key) {
  if (key.isEmpty) {
    throw const LocalBlobError('invalid', 'A blob needs a non-empty key.');
  }
  final byteLength = utf8.encode(key).length;
  if (byteLength > 100) {
    throw const LocalBlobError(
      'invalid',
      'The blob key is too long (100 UTF-8 bytes at most).',
    );
  }
  final file = _safeNamePattern.hasMatch(key) && !key.startsWith('x-')
      ? 'k-$key'
      : 'x-${_hexEncode(key)}';
  var hash = 0x811c9dc5;
  for (var i = 0; i < file.length; i++) {
    hash ^= file.codeUnitAt(i);
    hash = (hash * 0x01000193) & 0xffffffff;
  }
  final shard = (hash & 0xff).toRadixString(16).padLeft(2, '0');
  return (shard: shard, file: file);
}

/// Derived OPFS and IndexedDB names for one logical blob store.
final class BlobStoreNames {
  const BlobStoreNames({
    required this.key,
    required this.opfsRoot,
    required this.opfsBlobDir,
    required this.idbBlobs,
  });

  final String key;
  final String opfsRoot;
  final String opfsBlobDir;
  final String idbBlobs;
}

/// Computes deterministic OPFS and IndexedDB names for `(namespace, name)`.
BlobStoreNames blobNamesFor(String namespace, String name) {
  final ns = validateBlobNamespace(namespace);
  final key = blobStorageKey(name);
  return BlobStoreNames(
    key: key,
    opfsRoot: ns,
    opfsBlobDir: '$ns/$key/blobs',
    idbBlobs: '$ns:$key:blobs',
  );
}

/// Storage quota estimate returned by a browser or native host.
final class BlobQuotaEstimate {
  const BlobQuotaEstimate({this.usage, this.quota});

  final int? usage;
  final int? quota;
}

/// Ordered candidate backends for web blob store fallback resolution.
enum WebBlobBackendKind {
  opfs(BlobBackend.opfs, persistent: true),
  indexeddb(BlobBackend.indexeddb, persistent: true),
  memory(BlobBackend.memory, persistent: false);

  const WebBlobBackendKind(this.backend, {required this.persistent});
  final BlobBackend backend;
  final bool persistent;
}

/// Low-level driver opened for a single [BlobStoreNames] and backend kind.
abstract interface class BlobStorageDriver {
  WebBlobBackendKind get kind;
  Future<int> put(String key, Uint8List bytes);
  Future<int> putStream(String key, Stream<List<int>> chunks);
  Future<Uint8List?> get(String key);
  Future<bool> has(String key);
  Future<bool> delete(String key);
  Future<({int count, int bytes})> usage();
  Future<void> close();
  Future<void> destroy();
}

/// Pluggable backend opener & destroyer used by [FallbackBlobStoreProvider].
final class BlobBackendCandidate {
  const BlobBackendCandidate({
    required this.kind,
    required this.open,
    this.destroy,
  });

  final WebBlobBackendKind kind;
  final Future<BlobStorageDriver> Function(BlobStoreNames names) open;
  final Future<void> Function(BlobStoreNames names)? destroy;
}

/// In-memory [BlobStorageDriver] used as the non-persistent fallback backend.
class MemoryBlobStorageDriver implements BlobStorageDriver {
  MemoryBlobStorageDriver(this._store);

  final Map<String, Uint8List> _store;

  @override
  WebBlobBackendKind get kind => WebBlobBackendKind.memory;

  @override
  Future<int> put(String key, Uint8List bytes) async {
    blobPath(key);
    final copy = Uint8List.fromList(bytes);
    _store[key] = copy;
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
    final data = _store[key];
    return data == null ? null : Uint8List.fromList(data);
  }

  @override
  Future<bool> has(String key) async {
    blobPath(key);
    return _store.containsKey(key);
  }

  @override
  Future<bool> delete(String key) async {
    blobPath(key);
    return _store.remove(key) != null;
  }

  @override
  Future<({int count, int bytes})> usage() async {
    var total = 0;
    for (final bytes in _store.values) {
      total += bytes.length;
    }
    return (count: _store.length, bytes: total);
  }

  @override
  Future<void> close() async {}

  @override
  Future<void> destroy() async => _store.clear();
}

/// Opens a blob store by probing ordered [candidates] with write/read-back
/// verification, optionally superseding lower-priority stores when a higher
/// backend opens cleanly.
class FallbackBlobStoreProvider implements LocalBlobStoreProvider {
  FallbackBlobStoreProvider({
    String namespace = 'molecule',
    required this.candidates,
    this.supersede = true,
    this.quotaEstimator,
  }) : namespace = validateBlobNamespace(namespace);

  final String namespace;
  final List<BlobBackendCandidate> candidates;
  final bool supersede;
  final Future<BlobQuotaEstimate> Function()? quotaEstimator;

  Future<BlobQuotaEstimate> estimateQuota() async =>
      quotaEstimator != null ? quotaEstimator!() : const BlobQuotaEstimate();

  @override
  Future<LocalBlobStore> open(String name) async {
    final names = blobNamesFor(namespace, name);
    final attempts = <BlobAttempt>[];
    BlobStorageDriver? opened;
    int? openedIndex;

    for (var i = 0; i < candidates.length; i++) {
      final candidate = candidates[i];
      final watch = Stopwatch()..start();
      try {
        opened = await candidate.open(names);
        openedIndex = i;
        attempts.add((
          backend: candidate.kind.backend,
          ok: true,
          milliseconds: watch.elapsedMilliseconds,
        ));
        break;
      } catch (_) {
        attempts.add((
          backend: candidate.kind.backend,
          ok: false,
          milliseconds: watch.elapsedMilliseconds,
        ));
      }
    }

    if (opened == null || openedIndex == null) {
      throw const LocalBlobError(
        'unavailable',
        'No local blob store backend could be opened.',
      );
    }

    // Supersede policy: opening on OPFS removes any leftover IndexedDB fallback.
    if (supersede && opened.kind == WebBlobBackendKind.opfs) {
      for (final candidate in candidates.skip(openedIndex + 1)) {
        if (candidate.kind == WebBlobBackendKind.indexeddb &&
            candidate.destroy != null) {
          try {
            await candidate.destroy!(names);
          } catch (_) {}
        }
      }
    }

    return _DriverBackedBlobStore(
      name: name,
      names: names,
      driver: opened,
      attempts: attempts,
      owner: this,
    );
  }

  @override
  Future<void> destroy(String name) async {
    final names = blobNamesFor(namespace, name);
    for (final candidate in candidates) {
      if (candidate.destroy != null) {
        try {
          await candidate.destroy!(names);
        } catch (_) {}
      }
    }
  }
}

final class _DriverBackedBlobStore implements LocalBlobStore {
  _DriverBackedBlobStore({
    required this.name,
    required this.names,
    required this.driver,
    required List<BlobAttempt> attempts,
    required this.owner,
  }) : _attempts = List<BlobAttempt>.unmodifiable(attempts);

  @override
  final String name;
  final BlobStoreNames names;
  final BlobStorageDriver driver;
  final List<BlobAttempt> _attempts;
  final LocalBlobStoreProvider owner;
  bool _closed = false;

  void _checkOpen() {
    if (_closed) throw const LocalBlobError('closed', 'Blob store closed');
  }

  @override
  Future<BlobInfo> info() async {
    _checkOpen();
    return (
      name: name,
      backend: driver.kind.backend,
      persistent: driver.kind.persistent,
      attempts: _attempts,
    );
  }

  @override
  Future<int> put(String key, Uint8List bytes) async {
    _checkOpen();
    try {
      return await driver.put(key, bytes);
    } catch (error) {
      throw toLocalBlobError(error);
    }
  }

  @override
  Future<int> putStream(String key, Stream<List<int>> chunks) async {
    _checkOpen();
    try {
      return await driver.putStream(key, chunks);
    } catch (error) {
      throw toLocalBlobError(error);
    }
  }

  @override
  Future<Uint8List?> get(String key) async {
    _checkOpen();
    try {
      return await driver.get(key);
    } catch (error) {
      throw toLocalBlobError(error);
    }
  }

  @override
  Future<Stream<Uint8List>?> stream(String key) async {
    final data = await get(key);
    return data == null ? null : Stream<Uint8List>.value(data);
  }

  @override
  Future<bool> has(String key) async {
    _checkOpen();
    try {
      return await driver.has(key);
    } catch (error) {
      throw toLocalBlobError(error);
    }
  }

  @override
  Future<bool> delete(String key) async {
    _checkOpen();
    try {
      return await driver.delete(key);
    } catch (error) {
      throw toLocalBlobError(error);
    }
  }

  @override
  Future<({int count, int bytes})> usage() async {
    _checkOpen();
    try {
      return await driver.usage();
    } catch (error) {
      throw toLocalBlobError(error);
    }
  }

  @override
  Future<void> close() async {
    if (_closed) return;
    _closed = true;
    await driver.close();
  }

  @override
  Future<void> destroy() async {
    await close();
    await driver.destroy();
    await owner.destroy(name);
  }
}
