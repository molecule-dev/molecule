import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';
import 'package:web/web.dart' as web;

void main() {
  test('Browser local and session areas persist separately and filter cross-context events', () async {
    final prefix = 'storage-${DateTime.now().microsecondsSinceEpoch}:';
    final local = LocalStorage(prefix: prefix);
    final session = LocalStorage(prefix: prefix, session: true);
    addTearDown(local.clear);
    addTearDown(session.clear);
    expect(local.persistent, isTrue);
    await local.values.set('test', 1);
    await session.values.set('test', 2);
    expect(LocalStorage(prefix: prefix).preferences.get<int>('test'), 1);
    expect(web.window.sessionStorage.getItem('${prefix}test'), '2');
    final changes = <Object?>[];
    final updated = Completer<void>();
    final cancel = local.preferences.subscribe('test', (value) {
      changes.add(value);
      if (!updated.isCompleted) updated.complete();
    });
    final frame = web.HTMLIFrameElement();
    web.document.body!.appendChild(frame);
    addTearDown(() => frame.remove());
    final other = frame.contentWindow!;
    other.sessionStorage.setItem('${prefix}test', '4');
    other.localStorage.setItem('${prefix}different', '3');
    other.localStorage.setItem('${prefix}test', '5');
    await updated.future.timeout(const Duration(seconds: 5));
    expect(changes, [5]);
    expect(local.preferences.get<int>('test'), 5);
    web.window.dispatchEvent(
      web.StorageEvent(
        'storage',
        web.StorageEventInit(storageArea: web.window.localStorage, key: null),
      ),
    );
    expect(changes, [5, null]);
    cancel();
    web.window.dispatchEvent(
      web.StorageEvent(
        'storage',
        web.StorageEventInit(
          storageArea: web.window.localStorage,
          key: '${prefix}test',
          newValue: '9',
        ),
      ),
    );
    expect(changes, [5, null]);
  });
}
