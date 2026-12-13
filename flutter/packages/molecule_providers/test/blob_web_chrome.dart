import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/src/blob_names.dart';
import 'package:molecule_providers/src/local.dart';
import 'package:molecule_providers/web_blob_store.dart';

void main() {
  test('Web blob store opens real OPFS and IndexedDB backends, streams and reopens blobs, supersedes fallback IDB, and estimates storage quota in Chrome', () async {
    final runId = 'chrome-${DateTime.now().microsecondsSinceEpoch}';

    // 1. Seed IndexedDB directly to verify IDB backend + later OPFS supersede.
    final idbOnly = createWebBlobStoreProvider(
      namespace: 'mol_test',
      backends: const [WebBlobBackendKind.indexeddb],
    );
    final idbStore = await idbOnly.open(runId);
    final idbInfo = await idbStore.info();
    expect(idbInfo.backend, BlobBackend.indexeddb);
    expect(idbInfo.persistent, isTrue);
    await idbStore.put('legacy', Uint8List.fromList([7, 8, 9]));
    expect(await idbStore.usage(), (count: 1, bytes: 3));
    await idbStore.close();

    // 2. Open with OPFS-first + supersede: OPFS wins and clears stale IDB.
    final full = createWebBlobStoreProvider(
      namespace: 'mol_test',
      backends: const [
        WebBlobBackendKind.opfs,
        WebBlobBackendKind.indexeddb,
        WebBlobBackendKind.memory,
      ],
      supersede: true,
    );
    final opfsStore = await full.open(runId);
    final opfsInfo = await opfsStore.info();
    expect(opfsInfo.backend, BlobBackend.opfs);
    expect(opfsInfo.persistent, isTrue);

    final written = await opfsStore.putStream(
      'CaseSensitive/Key',
      Stream.fromIterable([
        [10, 20, 30],
        [40, 50],
      ]),
    );
    expect(written, 5);
    expect(await opfsStore.has('CaseSensitive/Key'), isTrue);
    expect(await opfsStore.has('casesensitive/key'), isFalse);
    expect(await opfsStore.get('CaseSensitive/Key'), [10, 20, 30, 40, 50]);
    expect(await opfsStore.usage(), (count: 1, bytes: 5));
    await opfsStore.close();

    // Reopen on OPFS confirms durability across handles.
    final reopened = await full.open(runId);
    expect(await reopened.get('CaseSensitive/Key'), [10, 20, 30, 40, 50]);
    expect(await reopened.delete('CaseSensitive/Key'), isTrue);
    expect(await reopened.usage(), (count: 0, bytes: 0));
    await reopened.destroy();

    // Confirm supersede removed the old IDB record.
    final idbAfter = await idbOnly.open(runId);
    expect(await idbAfter.get('legacy'), isNull);
    await idbAfter.destroy();

    // Storage quota estimation returns numeric values in Chrome.
    final estimate = await full.estimateQuota();
    expect(estimate.quota, isNotNull);
    expect(estimate.quota!, greaterThan(0));

    // Memory-only fallback reports non-persistent memory backend.
    final memOnly = createWebBlobStoreProvider(
      namespace: 'mol_test',
      backends: const [WebBlobBackendKind.memory],
    );
    final memStore = await memOnly.open(runId);
    final memInfo = await memStore.info();
    expect(memInfo.backend, BlobBackend.memory);
    expect(memInfo.persistent, isFalse);
    await memStore.put('ephemeral', Uint8List.fromList([1, 2]));
    expect(await memStore.get('ephemeral'), [1, 2]);
    await memStore.destroy();
  });
}
