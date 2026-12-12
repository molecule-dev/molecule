import 'dart:js_interop';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/src/async_storage.dart';
import 'package:molecule_providers/web_async_storage.dart';
import 'package:web/web.dart' as web;

@JS('AsyncStorageModule')
external JSObject get module;

void main() {
  test('AsyncStorage persists typed values using the real web module and isolates batch operations', () async {
    const root = String.fromEnvironment('ASYNC_STORAGE_ORIGIN');
    final script = web.HTMLScriptElement()..src = '$root/storage.js';
    final loaded = script.onLoad.first;
    web.document.head!.appendChild(script);
    addTearDown(() => script.remove());
    await loaded.timeout(const Duration(seconds: 10));
    expect(() => asyncStorageModule(JSObject()), throwsArgumentError);
    final storage = AsyncStorage(
      asyncStorageModule(module),
      prefix: 'contract:',
    );
    final other = AsyncStorage(asyncStorageModule(module), prefix: 'sibling:');
    addTearDown(other.clear);
    addTearDown(storage.clear);
    await other.write('a', 'outside');
    await storage.values.setMany({
      'a': {'id': 7},
      'b': [true, '東京'],
    });
    expect(web.window.localStorage.getItem('contract:a'), '{"id":7}');
    final reloaded = AsyncStorage(
      asyncStorageModule(module),
      prefix: 'contract:',
    );
    expect(await reloaded.values.getMany(['a', 'b', 'missing']), {
      'a': {'id': 7},
      'b': [true, '東京'],
      'missing': null,
    });
    await storage.write('broken', '{');
    expect(await storage.values.get('broken'), isNull);
    await storage.removeMany(['a', 'broken']);
    expect(await storage.keys(), {'b'});
    await storage.clear();
    expect(await reloaded.keys(), isEmpty);
    expect(await other.read('a'), 'outside');
    await other.remove('a');
    expect(await other.read('a'), isNull);
  });
}
