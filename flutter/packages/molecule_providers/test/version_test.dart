import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:molecule_core/molecule_core.dart';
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

  test('Version bond helpers, VersionState, on/off handlers, and release notes git builder preserve upstream semantics', () async {
    reset();
    expect(hasVersionProvider(), isFalse);
    final events = <(VersionEvent, Object?)>[];
    final checker = VersionChecker(
      initial: const VersionInfo(
        buildId: 'build-1',
        version: '1.0.0',
        buildTime: '2026-03-01T00:00:00Z',
        commitHash: 'abc1234',
        branch: 'main',
      ),
      reload: () {},
      url: Uri.https('example.org', '/version.json'),
      client: MockClient((request) async {
        if (request.url.path == '/release-notes.json') {
          return http.Response(
            jsonEncode({
              'builtAt': '2026-03-05T10:00:00Z',
              'entries': [
                {
                  'type': 'feat',
                  'time': '2026-03-04T12:00:00Z',
                  'text': 'Add keyboard shortcuts',
                },
              ],
            }),
            200,
          );
        }
        return http.Response(
          jsonEncode({'buildId': 'build-2', 'version': '1.1.0'}),
          200,
        );
      }),
    );
    addTearDown(() {
      checker.dispose();
      reset();
    });
    setVersionProvider(checker);
    expect(hasVersionProvider(), isTrue);
    expect(getVersionProvider(), same(checker));

    final offUpdate = checker.on(
      VersionEvent.updateAvailable,
      (data) => events.add((VersionEvent.updateAvailable, data)),
    );
    expect(await checkForUpdates(), isTrue);
    final snap = getVersionState();
    expect(snap.buildId, 'build-1');
    expect(snap.version, '1.0.0');
    expect(snap.newBuildId, 'build-2');
    expect(snap.newVersion, '1.1.0');
    expect(snap.isUpdateAvailable, isTrue);
    expect(snap.isServiceWorkerWaiting, isFalse);
    expect(events, hasLength(1));
    expect((events.single.$2 as Map)['new'], isA<VersionInfo>());

    offUpdate();
    dismissVersionUpdate();
    expect(getVersionState().isUpdateAvailable, isFalse);

    // Release-notes conventional-commit builder + HTML meta injection.
    expect(
      commitToReleaseNote('2026-03-02T00:00:00Z', 'test: add spec'),
      isNull,
    );
    expect(
      commitToReleaseNote('2026-03-02T00:00:00Z', 'docs(readme): update'),
      isNull,
    );
    expect(
      commitToReleaseNote(
        '2026-03-02T00:00:00Z',
        'feat: internal',
        'Release-Note: none',
      ),
      isNull,
    );
    final overridden = commitToReleaseNote(
      '2026-03-02T00:00:00Z',
      'chore(deps): bump foo',
      'Some details\nRelease-Note: faster cold start.',
    );
    expect(overridden?.type, ReleaseNoteType.other);
    expect(overridden?.text, 'Faster cold start');

    final featEntry = commitToReleaseNote(
      '2026-03-03T00:00:00Z',
      'feat(editor)!: add split panes.',
    );
    expect(featEntry?.type, ReleaseNoteType.feat);
    expect(featEntry?.text, 'Add split panes');

    final built = buildReleaseNotesFromGit(
      runGit: (args) {
        if (args.contains('-1')) return '2026-03-05T10:00:00Z\n';
        return [
          '2026-03-05T10:00:00Z${gitLogFieldSeparator}fix(ui): keep scroll position.${gitLogFieldSeparator}$gitLogRecordSeparator',
          '2026-03-04T09:00:00Z${gitLogFieldSeparator}ci: tweak workflow${gitLogFieldSeparator}$gitLogRecordSeparator',
          '2026-03-03T08:00:00Z${gitLogFieldSeparator}perf: stream large tables${gitLogFieldSeparator}$gitLogRecordSeparator',
        ].join('\n');
      },
    );
    expect(built.builtAt, '2026-03-05T10:00:00Z');
    expect(built.entries.map((e) => e.type), [
      ReleaseNoteType.fix,
      ReleaseNoteType.perf,
    ]);
    final artifacts = createReleaseNotesBuildArtifacts(built);
    expect(artifacts.fileName, 'release-notes.json');
    expect(
      artifacts.metaTag,
      '<meta name="molecule-build-time" content="2026-03-05T10:00:00Z">',
    );
    final html = injectBuildTimeMeta(
      '<html><head><title>App</title></head><body></body></html>',
      built.builtAt,
    );
    expect(html, contains(artifacts.metaTag!));
    // Re-injection replaces instead of duplicating.
    final reInjected = injectBuildTimeMeta(html, '2026-03-06T12:00:00Z');
    expect(RegExp('molecule-build-time').allMatches(reInjected).length, 1);
    expect(reInjected, contains('2026-03-06T12:00:00Z'));

    // Non-git failure returns empty release notes gracefully.
    final fallback = buildReleaseNotesFromGit(
      runGit: (_) => throw StateError('not a git repo'),
    );
    expect(fallback.builtAt, isNull);
    expect(fallback.entries, isEmpty);
  });
}
