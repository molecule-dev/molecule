import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/web_version.dart';
import 'package:web/web.dart' as web;

void main() {
  test('Browser reads the deployed build timestamp and handles an unregistered scope', () async {
    final tag = web.document.createElement('meta')
      ..setAttribute('name', 'molecule-build-time')
      ..setAttribute('content', '2026-03-01T00:00:00Z');
    web.document.head!.appendChild(tag);
    addTearDown(() => tag.remove());
    expect(getRunningBuildTime(), DateTime.utc(2026, 3));
    final worker = WebUpdateWorker();
    addTearDown(worker.dispose);
    expect(worker.waiting, isFalse);
    expect(await worker.unregister(), isFalse);
    await worker.update();
    worker.activate();
    expect(worker.registration, isNull);
  });
}
