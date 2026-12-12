import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_providers/molecule_providers.dart';

class _Worker implements UpdateWorker {
  final state = StreamController<bool>.broadcast();
  Stream<bool> get changes => state.stream;
  bool waiting = true;
  int requests = 0;
  void activate() {
    requests++;
    waiting = false;
    state.add(false);
  }
}

void main() {
  test('Version checks join concurrent readers, seed the first build and retain it across failures', () async {
    final events = <VersionEvent>[];
    int calls = 0, reloads = 0;
    final checker = VersionChecker(
      initial: const VersionInfo(),
      reload: () => reloads++,
      url: Uri.https('example.org', '/version.json'),
      client: MockClient((request) async {
        expect(request.headers['Cache-Control'], 'no-cache');
        return switch (++calls) {
          1 => http.Response('{"buildId":"a","version":"1"}', 200),
          2 => http.Response('offline', 503),
          _ => http.Response('{"buildId":"b","version":"1"}', 200),
        };
      }),
    );
    addTearDown(checker.dispose);
    checker.events.listen(events.add);
    final pending = checker.checkForUpdates();
    expect(checker.checkForUpdates(), same(pending));
    expect(checker.checking, isTrue);
    expect(await pending, isFalse);
    expect(checker.current.buildId, 'a');
    expect(checker.lastChecked, isNotNull);
    expect(await checker.checkForUpdates(), isFalse);
    expect(checker.lastError, isA<http.ClientException>());
    expect(checker.checking, isFalse);
    expect(await checker.checkForUpdates(), isTrue);
    expect(checker.lastError, isNull);
    expect(checker.current.buildId, 'a');
    expect(checker.available!.buildId, 'b');
    checker.applyUpdate();
    checker.dismissUpdate();
    checker.applyUpdate();
    expect(reloads, 1);
    await Future<void>.delayed(Duration.zero);
    expect(events, [
      VersionEvent.checkStart,
      VersionEvent.checkComplete,
      VersionEvent.checkStart,
      VersionEvent.checkError,
      VersionEvent.checkStart,
      VersionEvent.updateAvailable,
    ]);
  });
  testWidgets(
    'Version interval stops and a waiting worker reloads exactly once after activation',
    (tester) async {
      final worker = _Worker();
      int reloads = 0, calls = 0;
      final checker = VersionChecker(
        initial: const VersionInfo(version: '1'),
        reload: () => reloads++,
        worker: worker,
        client: MockClient((request) async {
          calls++;
          return http.Response('{"version":"1"}', 200);
        }),
      );
      checker.startPeriodicChecks(
        interval: const Duration(seconds: 1),
        immediate: true,
      );
      await tester.pump();
      await tester.pump(const Duration(seconds: 1));
      checker.stopPeriodicChecks();
      await tester.pump(const Duration(seconds: 3));
      expect(calls, 2);
      checker.applyUpdate();
      checker.applyUpdate();
      expect(reloads, 0);
      worker.state.add(false);
      await tester.pump();
      expect(reloads, 1);
      expect(worker.requests, 1);
      checker.dispose();
      expect(worker.state.hasListener, isFalse);
      await worker.state.close();
    },
  );
  test('Version notes exclude the running build, use specific text and shorten long summaries', () async {
    final entries = [
      {'type': 'feat', 'time': '2026-03-01'},
      {
        'type': 'fix',
        'time': '2026-03-02',
        'text': 'Restore the editor after closing a previous tab',
      },
    ];
    final checker = VersionChecker(
      initial: const VersionInfo(buildTime: '2026-03-01'),
      reload: () {},
      url: Uri.https('example.org', '/version.json'),
      client: MockClient((request) async {
        expect(request.url.path, '/release-notes.json');
        expect(request.url.queryParameters.containsKey('t'), isTrue);
        return http.Response(jsonEncode({'entries': entries}), 200);
      }),
    );
    addTearDown(checker.dispose);
    final summary = await checker.summary();
    expect(summary!.text, entries.last['text']);
    expect(summary.compact, '1 fix');
    expect(
      summarizeReleaseNotes(entries, DateTime(2026, 1)),
      '1 new feature and 1 bug fixed',
    );
    expect(summarizeReleaseNotes(entries, DateTime(2026, 4)), isNull);
  });
}
