import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_ui/molecule_ui.dart' show TourPlacement;
import 'package:molecule_ui/web_shepherd.dart';
import 'package:web/web.dart' as web;

Future<void> _waitFor(
  bool Function() predicate,
  String description, {
  Duration timeout = const Duration(seconds: 5),
}) async {
  final deadline = DateTime.now().add(timeout);
  while (!predicate()) {
    if (DateTime.now().isAfter(deadline)) {
      throw TimeoutException('Timed out waiting for: $description');
    }
    await Future<void>.delayed(const Duration(milliseconds: 16));
  }
}

web.HTMLElement? _visibleStep() =>
    web.document.querySelector('.shepherd-element:not([hidden])')
        as web.HTMLElement?;

String? _visibleTitle() =>
    _visibleStep()?.querySelector('.shepherd-title')?.textContent?.trim();

List<web.HTMLButtonElement> _visibleFooterButtons() {
  final root = _visibleStep();
  if (root == null) return const [];
  final list = root.querySelectorAll('.shepherd-footer button');
  return [
    for (var i = 0; i < list.length; i++)
      list.item(i)! as web.HTMLButtonElement,
  ];
}

void main() {
  setUpAll(() async {
    const root = String.fromEnvironment('SHEPHERD_ORIGIN');
    final style = web.HTMLLinkElement()
      ..rel = 'stylesheet'
      ..href = '$root/shepherd.css';
    final script = web.HTMLScriptElement()
      ..type = 'module'
      ..src = '$root/shepherd-global.mjs';
    final loaded = Future.wait([style.onLoad.first, script.onLoad.first]);
    web.document.head!
      ..appendChild(style)
      ..appendChild(script);
    await loaded.timeout(const Duration(seconds: 10));
  });

  test('Shepherd.Tour attaches steps, awaits beforeShowPromise, navigates via DOM buttons, guards last-step next and syncs complete/cancel events in Chrome', () async {
    final host = web.HTMLDivElement()..id = 'shepherd-test-host';
    final a = web.HTMLButtonElement()
      ..id = 'tour-target-a'
      ..textContent = 'Target A';
    final b = web.HTMLButtonElement()
      ..id = 'tour-target-b'
      ..textContent = 'Target B';
    final c = web.HTMLButtonElement()
      ..id = 'tour-target-c'
      ..textContent = 'Target C';
    host
      ..appendChild(a)
      ..appendChild(b)
      ..appendChild(c);
    web.document.body!.appendChild(host);
    addTearDown(() => host.remove());

    expect(shepherdProvider.isLoaded, isTrue);
    expect(shepherdProvider.name, 'shepherd');

    final events = <String>[];
    final beforeFirst = Completer<void>();

    final tour =
        createShepherdProvider(
          const ShepherdConfig(
            labels: ShepherdLabels(next: 'Continue', done: 'Finish'),
          ),
        ).createTour(
          ShepherdTourOptions(
            steps: [
              ShepherdStep(
                target: '#tour-target-a',
                title: 'Step One',
                content: 'First description',
                placement: TourPlacement.right,
                beforeShow: () => beforeFirst.future,
                action: () => events.add('show-0'),
              ),
              ShepherdStep(
                target: '#tour-target-b',
                title: 'Step Two',
                content: 'Second description',
                action: () => events.add('show-1'),
              ),
              ShepherdStep(
                target: '#tour-target-c',
                title: 'Step Three',
                content: 'Final description',
                placement: TourPlacement.top,
                action: () => events.add('show-2'),
              ),
            ],
            onComplete: () => events.add('complete'),
            onCancel: () => events.add('cancel'),
          ),
        );

    expect(tour.isActive(), isFalse);
    expect(tour.hasOverlay(), isTrue);
    expect(tour.hasButtons(), isTrue);

    // Inactive navigation is ignored.
    tour.next();
    tour.previous();
    expect(tour.isActive(), isFalse);

    // start() marks isActive() synchronously before beforeShowPromise settles.
    tour.start();
    expect(tour.isActive(), isTrue);
    expect(tour.getCurrentStep(), 0);
    await Future<void>.delayed(const Duration(milliseconds: 30));
    expect(_visibleStep(), isNull);

    // Resolving beforeShowPromise renders the step tooltip and fires when.show.
    beforeFirst.complete();
    await _waitFor(() => _visibleTitle() == 'Step One', 'Step One visible');
    expect(events, ['show-0']);
    expect(
      _visibleStep()?.querySelector('.shepherd-text')?.textContent?.trim(),
      'First description',
    );
    expect(
      web.document.querySelector('.shepherd-modal-overlay-container'),
      isNotNull,
    );
    expect(_visibleStep()?.querySelector('.shepherd-cancel-icon'), isNotNull);

    // First step footer has custom Next label ('Continue') and no Back button.
    expect(
      _visibleFooterButtons().map((btn) => btn.textContent?.trim()).toList(),
      ['Continue'],
    );

    // Clicking Continue advances to step 1 (Back fallback + Continue).
    _visibleFooterButtons().single.click();
    await _waitFor(() => _visibleTitle() == 'Step Two', 'Step Two visible');
    expect(tour.getCurrentStep(), 1);
    expect(events, ['show-0', 'show-1']);
    expect(
      _visibleFooterButtons().map((btn) => btn.textContent?.trim()).toList(),
      ['Back', 'Continue'],
    );

    // Programmatic next() moves to step 2 (last step: Back + Finish).
    tour.next();
    await _waitFor(() => _visibleTitle() == 'Step Three', 'Step Three visible');
    expect(tour.getCurrentStep(), 2);
    expect(
      _visibleFooterButtons().map((btn) => btn.textContent?.trim()).toList(),
      ['Back', 'Finish'],
    );

    // Calling next() on the last step is a no-op (does NOT auto-complete).
    tour.next();
    await Future<void>.delayed(const Duration(milliseconds: 40));
    expect(tour.isActive(), isTrue);
    expect(tour.getCurrentStep(), 2);
    expect(events, ['show-0', 'show-1', 'show-2']);

    // Back button returns to step 1.
    _visibleFooterButtons().first.click();
    await _waitFor(() => tour.getCurrentStep() == 1, 'Back to step 1');
    expect(_visibleTitle(), 'Step Two');

    // Advance again and click Finish to complete the tour.
    tour.next();
    await _waitFor(() => tour.getCurrentStep() == 2, 'Forward to step 2');
    _visibleFooterButtons().last.click();
    await _waitFor(() => !tour.isActive(), 'Tour completed');
    expect(events.last, 'complete');
    expect(_visibleStep(), isNull);

    // Second tour verifies overlay=false, showButtons=false, and cancel().
    var cancelled = 0;
    final minimal =
        createShepherdProvider(
          const ShepherdConfig(overlay: false, showButtons: false),
        ).createTour(
          ShepherdTourOptions(
            steps: const [
              ShepherdStep(
                target: '#tour-target-a',
                title: 'Minimal',
                content: 'No footer buttons',
              ),
            ],
            onCancel: () => cancelled++,
          ),
        );
    expect(minimal.hasOverlay(), isFalse);
    expect(minimal.hasButtons(), isFalse);
    minimal.start();
    await _waitFor(() => _visibleTitle() == 'Minimal', 'Minimal visible');
    expect(_visibleFooterButtons(), isEmpty);
    minimal.cancel();
    await _waitFor(() => !minimal.isActive(), 'Minimal cancelled');
    expect(cancelled, 1);
  });
}
