import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

class _MockShepherdDriver implements ui.ShepherdTourDriver {
  int starts = 0;
  int nexts = 0;
  int backs = 0;
  int cancels = 0;
  int completes = 0;

  @override
  void start() => starts++;

  @override
  void next() => nexts++;

  @override
  void back() => backs++;

  @override
  void cancel() => cancels++;

  @override
  void complete() => completes++;
}

void main() {
  test('shepherd config and tour options resolve overlay and showButtons with per-tour > config > true precedence', () {
    const steps = [ui.ShepherdStep(target: '#a', title: 'A', content: 'First')];

    expect(
      ui.resolveShepherdOverlay(
        const ui.ShepherdConfig(),
        const ui.ShepherdTourOptions(steps: steps),
      ),
      isTrue,
    );
    expect(
      ui.resolveShepherdShowButtons(
        const ui.ShepherdConfig(),
        const ui.ShepherdTourOptions(steps: steps),
      ),
      isTrue,
    );

    expect(
      ui.resolveShepherdOverlay(
        const ui.ShepherdConfig(overlay: false),
        const ui.ShepherdTourOptions(steps: steps),
      ),
      isFalse,
    );
    expect(
      ui.resolveShepherdOverlay(
        const ui.ShepherdConfig(overlay: false),
        const ui.ShepherdTourOptions(steps: steps, overlay: true),
      ),
      isTrue,
    );
    expect(
      ui.resolveShepherdShowButtons(
        const ui.ShepherdConfig(showButtons: false),
        const ui.ShepherdTourOptions(steps: steps, showButtons: true),
      ),
      isTrue,
    );
    expect(
      ui.resolveShepherdShowButtons(
        const ui.ShepherdConfig(showButtons: true),
        const ui.ShepherdTourOptions(steps: steps, showButtons: false),
      ),
      isFalse,
    );
  });

  test('buildShepherdButtons builds Back/Next/Done sequences and merges custom labels with English defaults', () {
    final first = ui.buildShepherdButtons(0, 3);
    expect(first.map((b) => (b.text, b.secondary, b.action)).toList(), [
      ('Next', false, ui.ShepherdButtonAction.next),
    ]);

    final middle = ui.buildShepherdButtons(1, 3);
    expect(middle.map((b) => (b.text, b.secondary, b.action)).toList(), [
      ('Back', true, ui.ShepherdButtonAction.back),
      ('Next', false, ui.ShepherdButtonAction.next),
    ]);

    final last = ui.buildShepherdButtons(2, 3);
    expect(last.map((b) => (b.text, b.secondary, b.action)).toList(), [
      ('Back', true, ui.ShepherdButtonAction.back),
      ('Done', false, ui.ShepherdButtonAction.complete),
    ]);

    final single = ui.buildShepherdButtons(0, 1);
    expect(single.map((b) => (b.text, b.action)).toList(), [
      ('Done', ui.ShepherdButtonAction.complete),
    ]);

    const localized = ui.ShepherdLabels(next: 'Continuar', done: 'Finalizado');
    expect(
      ui.buildShepherdButtons(1, 3, labels: localized).map((b) => b.text),
      ['Back', 'Continuar'],
    );
    expect(
      ui.buildShepherdButtons(2, 3, labels: localized).map((b) => b.text),
      ['Back', 'Finalizado'],
    );
  });

  test('toShepherdStepOptions maps target, default bottom placement, callbacks and buttons', () async {
    var shown = 0;
    var prepared = 0;
    final step = ui.ShepherdStep(
      target: '#nav',
      title: 'Navigation',
      content: 'Browse here',
      placement: ui.TourPlacement.right,
      action: () => shown++,
      beforeShow: () async => prepared++,
    );
    final mapped = ui.toShepherdStepOptions(
      step,
      0,
      buttons: ui.buildShepherdButtons(0, 2),
    );
    expect(mapped.id, 'step-0');
    expect(mapped.title, 'Navigation');
    expect(mapped.text, 'Browse here');
    expect(mapped.attachTo.element, '#nav');
    expect(mapped.attachTo.on, 'right');
    expect(mapped.buttons, hasLength(1));

    mapped.onShow!();
    await mapped.beforeShow!();
    expect(shown, 1);
    expect(prepared, 1);

    final defaultMapped = ui.toShepherdStepOptions(
      const ui.ShepherdStep(target: '#b', title: 'B', content: 'Second'),
      1,
    );
    expect(defaultMapped.id, 'step-1');
    expect(defaultMapped.attachTo.on, 'bottom');
    expect(defaultMapped.onShow, isNull);
    expect(defaultMapped.beforeShow, isNull);
  });

  test('ShepherdTourController activates synchronously, guards inactive and last-step next, and syncs events', () {
    final driver = _MockShepherdDriver();
    var completed = 0;
    var cancelled = 0;
    final tour = ui.ShepherdTourController(
      driver: driver,
      stepCount: 3,
      overlay: true,
      showButtons: true,
      onComplete: () => completed++,
      onCancel: () => cancelled++,
    );

    expect(tour.isActive(), isFalse);
    expect(tour.hasOverlay(), isTrue);
    expect(tour.hasButtons(), isTrue);

    // Inactive navigation is ignored.
    tour.next();
    tour.previous();
    expect(driver.nexts, 0);
    expect(driver.backs, 0);

    // start() marks active synchronously at step 0.
    tour.start();
    expect(driver.starts, 1);
    expect(tour.isActive(), isTrue);
    expect(tour.getCurrentStep(), 0);

    // Active navigation delegates to driver.
    tour.next();
    tour.previous();
    expect(driver.nexts, 1);
    expect(driver.backs, 1);

    // show event updates step index; last-step next() is a no-op.
    tour.handleShow(2);
    expect(tour.getCurrentStep(), 2);
    tour.next();
    expect(driver.nexts, 1);
    expect(completed, 0);
    expect(tour.isActive(), isTrue);

    // complete and cancel delegate and sync state via events.
    tour.complete();
    expect(driver.completes, 1);
    tour.handleComplete();
    expect(tour.isActive(), isFalse);
    expect(completed, 1);

    tour.handleStart();
    expect(tour.isActive(), isTrue);
    expect(tour.getCurrentStep(), 0);

    tour.cancel();
    expect(driver.cancels, 1);
    tour.handleCancel();
    expect(tour.isActive(), isFalse);
    expect(cancelled, 1);
  });
}
