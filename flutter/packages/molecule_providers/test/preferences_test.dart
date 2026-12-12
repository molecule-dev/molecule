import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart' as core;
import 'package:molecule_providers/molecule_providers.dart';

class Delayed extends StorageProvider implements ObservableStorage {
  final reads = <Completer<Map<String, String?>>>[];
  final watchers = <String, ValueChanged<String?>>{};
  final values = <String, String>{};
  @override
  Future<Map<String, String?>> getMany(Iterable<String> keys) {
    final c = Completer<Map<String, String?>>();
    reads.add(c);
    return c.future;
  }

  @override
  Future<String?> read(String key) async => values[key];
  @override
  Future<void> write(String key, String value) async {
    if (key == 'quota') throw StateError('full');
    values[key] = value;
  }

  @override
  Future<void> remove(String key) async {
    values.remove(key);
  }

  @override
  Future<Set<String>> rawKeys() async => {};
  @override
  VoidCallback subscribe(String key, ValueChanged<String?> listener) {
    watchers[key] = listener;
    return () => watchers.remove(key);
  }
}

void main() {
  test('storage codecs preserve legacy numeric strings and typed JSON in batch operations', () async {
    final memory = MemoryStorage(namespace: 'prefs/one');
    final prefs = PreferenceStore(
      resolve: () => memory,
      codecs: [
        StorageCodec.string('id'),
        StorageCodec.strings((k) => k.startsWith('ref.')),
      ],
    );
    final values = StorageValues(prefs);
    await memory.write('id', '123');
    expect(prefs.get<String>('id'), '123');
    await values.setMany({
      'id': '001',
      'ref.x': 123,
      'scale': 2,
      'nested': {'active': true},
    });
    expect(await values.getMany(['id', 'ref.x', 'scale', 'nested', 'absent']), {
      'id': '001',
      'ref.x': '123',
      'scale': 2,
      'nested': {'active': true},
      'absent': null,
    });
    expect(await values.keys(), {'id', 'ref.x', 'scale', 'nested'});
    await values.removeMany(['scale', 'ref.x']);
    expect(await values.get<int>('scale'), isNull);
    expect(await values.keys(), {'id', 'nested'});
  });
  test(
    'storage utilities sync subscribers on remove, clear and bond replacement',
    () async {
      core.setProvider(storageBond, MemoryStorage());
      addTearDown(() => core.unbond(storageBond));
      final prefs = getPreferenceStore(), values = StorageValues();
      final events = <Object?>[];
      final stop = prefs.subscribe('theme', events.add);
      await values.set('theme', 'dark');
      expect(prefs.get<String>('theme'), 'dark');
      await values.remove('theme');
      await values.set('theme', 'light');
      await values.clear();
      expect(events, ['dark', null, 'light', null]);
      stop();
      prefs.set('theme', 'blue');
      final replacement = MemoryStorage();
      await replacement.write('theme', '"new"');
      core.setProvider(storageBond, replacement);
      expect(prefs.get<String>('theme'), 'new');
      expect(events, hasLength(4));
    },
  );
  test('storage hydration coalesces, preserves writes and removal, and falls back on batch failure', () async {
    final provider = Delayed();
    final prefs = PreferenceStore(resolve: () => provider);
    final task = prefs.hydrate(['a', 'b', 'c']);
    expect(prefs.get<String>('a'), isNull);
    final second = prefs.hydrate(['a']);
    expect(provider.reads, hasLength(1));
    prefs.set('a', 42);
    prefs.remove('b');
    provider.reads.single.complete({'a': '0', 'b': '2', 'c': '3'});
    await Future.wait([task, second]);
    expect(prefs.get<int>('a'), 42);
    expect(prefs.get<int>('b'), isNull);
    expect(prefs.get<int>('c'), 3);
    await prefs.hydrate(['a', 'b', 'c']);
    expect(provider.reads, hasLength(1));
    provider.values['c'] = '4';
    final refresh = prefs.refresh(['c']);
    provider.reads.last.completeError(StateError('batch'));
    await refresh;
    expect(prefs.get<int>('c'), 4);
  });
  test('storage remote changes and new providers invalidate old reads and detach old listeners', () async {
    final first = Delayed(), second = Delayed();
    var active = first;
    final prefs = PreferenceStore(resolve: () => active);
    final events = <Object?>[];
    final stop = prefs.subscribe('id', events.add);
    final pending = prefs.hydrate(['id']);
    first.watchers['id']!('2');
    expect(prefs.get<int>('id'), 2);
    final lateCallback = first.watchers['id']!;
    active = second;
    final next = prefs.hydrate(['id']);
    expect(first.watchers, isEmpty);
    expect(second.watchers, contains('id'));
    second.reads.single.complete({'id': '3'});
    await next;
    lateCallback('4');
    first.reads.single.complete({'id': '1'});
    await pending;
    expect(prefs.get<int>('id'), 3);
    expect(events, [2, 3]);
    stop();
    expect(second.watchers, isEmpty);
  });
  test('storage refresh beats older requests and quota failures keep optimistic edits', () async {
    final source = Delayed();
    final prefs = PreferenceStore(resolve: () => source);
    final a = prefs.hydrate(['id']);
    final b = prefs.refresh(['id']);
    source.reads.last.complete({'id': '22'});
    await b;
    source.reads.first.complete({'id': '11'});
    await a;
    expect(prefs.get<int>('id'), 22);
    prefs.set('quota', true);
    await Future<void>.delayed(Duration.zero);
    expect(prefs.get<bool>('quota'), isTrue);
    await expectLater(
      StorageValues(prefs).set('quota', false),
      throwsStateError,
    );
  });
  test(
    'storage remains usable without a backend and isolates listener failures',
    () async {
      final prefs = PreferenceStore(resolve: () => null);
      final received = <Object?>[];
      prefs.subscribe('a', (_) => throw StateError('closed'));
      prefs.subscribe('a', received.add);
      prefs.set('a', 5);
      await prefs.refresh();
      expect(prefs.get<int>('a'), 5);
      prefs.remove('a');
      expect(received, [5, null]);
      await expectLater(StorageValues(prefs).get<int>('a'), throwsStateError);
      prefs.dispose();
    },
  );
}
