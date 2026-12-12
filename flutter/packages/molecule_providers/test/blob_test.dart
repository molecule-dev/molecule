import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  test('native blob provider verifies streamed bytes, isolates accounts, reports and releases persistence', () async {
    final directory = await Directory.systemTemp.createTemp('blobs-');
    addTearDown(() => directory.delete(recursive: true));
    setProvider(
      localBlobStoreBond,
      DocumentBlobStoreProvider(
        databases: DocumentDatabaseProvider(directory: directory.uri),
      ),
    );
    final provider = getProvider(localBlobStoreBond);
    final store = await provider.open('alice');
    final info = await store.info();
    expect(info.backend, BlobBackend.native);
    expect(info.attempts.single.ok, isTrue);
    expect(info.persistent, isTrue);
    expect(
      await store.putStream(
        'a',
        Stream.fromIterable([
          [1, 2],
          [3, 4],
        ]),
      ),
      4,
    );
    await store.close();
    expect(directory.listSync(), isNotEmpty);
    await expectLater(
      store.get('a'),
      throwsA(
        isA<LocalBlobError>().having((error) => error.code, 'code', 'closed'),
      ),
    );
    final other = await provider.open('bob');
    expect(await other.get('a'), isNull);
    await other.destroy();
    final reopened = await provider.open('alice');
    expect(await reopened.get('a'), [1, 2, 3, 4]);
    await reopened.destroy();
    expect(directory.listSync(), isEmpty);
    unbond(localBlobStoreBond);
  });
}
