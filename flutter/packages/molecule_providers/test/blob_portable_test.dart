import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_providers/molecule_providers.dart';
import 'package:sembast/sembast_memory.dart';

void main() {
  test('blob wire errors preserve quota and closed codes without serializing causes', () {
    for (final message in [
      'QuotaExceededError',
      'NS_ERROR_DOM_QUOTA_REACHED',
      'No space left on device',
    ]) {
      final e = StateError(message);
      expect(isBlobQuotaError(e), isTrue);
      final restored = fromBlobWire(toBlobWire(e));
      expect(restored.cause, isNull);
      expect(restored.code, 'quota-exceeded');
      expect(describeBlobError(restored), e.toString());
    }
    const e = LocalBlobError('closed', 'Closed');
    expect(toLocalBlobError(e), same(e));
    expect(toLocalBlobError(ArgumentError()).code, 'invalid');
    expect(toLocalBlobError(StateError('other')).code, 'unknown');
  });
  test('blob bond reopens streamed bytes, isolates stores, and destroys durable records', () async {
    unbond(localBlobStoreBond);
    await expectLater(
      openLocalBlobStore('x'),
      throwsA(
        isA<LocalBlobError>().having((e) => e.code, 'code', 'unavailable'),
      ),
    );
    final database = kIsWeb
        ? const DocumentDatabaseProvider()
        : DocumentDatabaseProvider(factory: newDatabaseFactoryMemory());
    bond(localBlobStoreBond, DocumentBlobStoreProvider(databases: database));
    addTearDown(() => unbond(localBlobStoreBond));
    final name = 'a/${DateTime.now().microsecondsSinceEpoch}';
    final store = await openLocalBlobStore(name);
    final info = await store.info();
    expect(info.backend, kIsWeb ? BlobBackend.indexeddb : BlobBackend.memory);
    expect(info.persistent, kIsWeb);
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
    await store.put('b', Uint8List.fromList([0, 255]));
    await store.close();
    final reopened = await openLocalBlobStore(name);
    expect(await reopened.usage(), (count: 2, bytes: 6));
    expect(await (await reopened.stream('a'))!.single, [1, 2, 3, 4]);
    expect(await reopened.get('b'), [0, 255]);
    expect(await reopened.delete('a'), isTrue);
    expect(await reopened.has('a'), isFalse);
    final other = await openLocalBlobStore('$name/other');
    expect(await other.get('b'), isNull);
    await other.destroy();
    await reopened.close();
    await destroyLocalBlobStore(name);
    final empty = await openLocalBlobStore(name);
    expect(await empty.usage(), (count: 0, bytes: 0));
    await empty.destroy();
  });
}
