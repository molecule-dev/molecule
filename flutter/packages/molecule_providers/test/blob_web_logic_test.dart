import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/src/blob_names.dart';
import 'package:molecule_providers/src/local.dart';

void main() {
  test('Blob names derive case-safe deterministic OPFS/IDB keys, FNV-1a shards, and reject invalid names or oversized keys', () {
    expect(validateBlobNamespace('  my_app-1  '), 'my_app-1');
    expect(
      () => validateBlobNamespace('Bad/NS'),
      throwsA(isA<LocalBlobError>().having((e) => e.code, 'code', 'invalid')),
    );

    // Safe lowercase ASCII passes unchanged; uppercase or x- prefixed hex-encodes.
    expect(blobStorageKey('account-1'), 'account-1');
    expect(blobStorageKey('Account-1'), startsWith('x-'));
    expect(blobStorageKey('Account-1'), isNot(blobStorageKey('account-1')));
    expect(blobStorageKey('x-raw'), startsWith('x-'));
    expect(
      () => blobStorageKey(''),
      throwsA(isA<LocalBlobError>().having((e) => e.code, 'code', 'invalid')),
    );
    expect(
      () => blobStorageKey('A' * 101),
      throwsA(isA<LocalBlobError>().having((e) => e.code, 'code', 'invalid')),
    );

    final names = blobNamesFor('app', 'User/42');
    expect(names.opfsRoot, 'app');
    expect(names.opfsBlobDir, 'app/${names.key}/blobs');
    expect(names.idbBlobs, 'app:${names.key}:blobs');

    final p1 = blobPath('avatar');
    expect(p1.file, 'k-avatar');
    expect(p1.shard, matches(RegExp(r'^[0-9a-f]{2}$')));
    final p2 = blobPath('Avatar');
    expect(p2.file, startsWith('x-'));
    expect(p2.file, isNot(p1.file));
    expect(
      () => blobPath('a' * 101),
      throwsA(isA<LocalBlobError>().having((e) => e.code, 'code', 'invalid')),
    );
  });

  test('FallbackBlobStoreProvider probes backends in order, supersedes leftover IndexedDB when OPFS opens, and enforces closed and error handling', () async {
    final destroyed = <String>[];
    final opfsMem = <String, Uint8List>{};
    final idbMem = <String, Uint8List>{
      'stale': Uint8List.fromList([9]),
    };

    var opfsShouldFail = true;
    final provider = FallbackBlobStoreProvider(
      namespace: 'unit',
      supersede: true,
      quotaEstimator: () async =>
          const BlobQuotaEstimate(usage: 1024, quota: 1048576),
      candidates: [
        BlobBackendCandidate(
          kind: WebBlobBackendKind.opfs,
          open: (names) async {
            if (opfsShouldFail) {
              throw const LocalBlobError('unavailable', 'OPFS blocked');
            }
            return _TaggedMemoryDriver(WebBlobBackendKind.opfs, opfsMem);
          },
          destroy: (names) async {
            destroyed.add('opfs:${names.opfsBlobDir}');
            opfsMem.clear();
          },
        ),
        BlobBackendCandidate(
          kind: WebBlobBackendKind.indexeddb,
          open: (names) async =>
              _TaggedMemoryDriver(WebBlobBackendKind.indexeddb, idbMem),
          destroy: (names) async {
            destroyed.add('idb:${names.idbBlobs}');
            idbMem.clear();
          },
        ),
      ],
    );

    // When OPFS fails probe, falls back to IndexedDB and records both attempts.
    final fallbackStore = await provider.open('acct-1');
    final fallbackInfo = await fallbackStore.info();
    expect(fallbackInfo.backend, BlobBackend.indexeddb);
    expect(fallbackInfo.persistent, isTrue);
    expect(fallbackInfo.attempts.map((a) => (a.backend, a.ok)), [
      (BlobBackend.opfs, false),
      (BlobBackend.indexeddb, true),
    ]);
    expect(await fallbackStore.get('stale'), [9]);
    await fallbackStore.close();
    await expectLater(
      fallbackStore.get('stale'),
      throwsA(isA<LocalBlobError>().having((e) => e.code, 'code', 'closed')),
    );

    // When OPFS succeeds next, supersede removes the stale IndexedDB store.
    opfsShouldFail = false;
    final opfsStore = await provider.open('acct-1');
    final opfsInfo = await opfsStore.info();
    expect(opfsInfo.backend, BlobBackend.opfs);
    expect(destroyed, contains('idb:unit:acct-1:blobs'));
    expect(idbMem, isEmpty);

    expect(
      await opfsStore.putStream(
        'video',
        Stream.fromIterable([
          [1, 2, 3],
          [4, 5],
        ]),
      ),
      5,
    );
    expect(await opfsStore.get('video'), [1, 2, 3, 4, 5]);
    expect(await opfsStore.usage(), (count: 1, bytes: 5));
    expect((await provider.estimateQuota()).quota, 1048576);
    await opfsStore.destroy();
    expect(opfsMem, isEmpty);
  });
}

final class _TaggedMemoryDriver extends MemoryBlobStorageDriver {
  _TaggedMemoryDriver(this._kind, super.store);

  final WebBlobBackendKind _kind;

  @override
  WebBlobBackendKind get kind => _kind;
}
