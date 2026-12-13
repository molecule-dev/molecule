import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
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

  test('Browser version provider reads build-time ISO stamp and summarizes release notes in Chrome', () async {
    final tag = web.document.createElement('meta')
      ..setAttribute('name', 'molecule-build-time')
      ..setAttribute('content', '2026-03-01T00:00:00Z');
    web.document.head!.appendChild(tag);
    addTearDown(() => tag.remove());

    expect(getRunningBuildTimeIso(), '2026-03-01T00:00:00Z');
    var reloaded = 0;
    final client = MockClient((request) async {
      if (request.url.path.endsWith('release-notes.json')) {
        return http.Response(
          jsonEncode({
            'builtAt': '2026-03-05T00:00:00Z',
            'entries': [
              {
                'type': 'feat',
                'time': '2026-03-04T00:00:00Z',
                'text': 'Faster search indexing',
              },
            ],
          }),
          200,
        );
      }
      return http.Response(
        jsonEncode({'buildId': 'v2', 'version': '2.0.0'}),
        200,
      );
    });
    final provider = createWebVersionProvider(
      initial: const VersionInfo(
        buildId: 'v1',
        version: '1.0.0',
        buildTime: '2026-03-01T00:00:00Z',
      ),
      url: Uri.https('example.org', '/version.json'),
      client: client,
      reload: () => reloaded++,
    );
    addTearDown(provider.dispose);

    expect(await provider.checkForUpdates(), isTrue);
    expect(provider.state.isUpdateAvailable, isTrue);
    expect(provider.state.newVersion, '2.0.0');

    final summary = await getWebUpdateSummary(
      url: Uri.https('example.org', '/release-notes.json'),
      client: client,
    );
    expect(summary?.text, 'Faster search indexing');
    expect(summary?.compact, 'Faster search indexing');

    provider.applyUpdate();
    expect(reloaded, 1);
  });
}
