import 'package:material_ui/material_ui.dart' show VoidCallback;

import 'tour.dart';

/// Labels for the navigation buttons Shepherd renders in each step's footer.
///
/// Any omitted label falls back to its English default (`Back` / `Next` /
/// `Done`), matching `@molecule/app-tour-shepherd`.
class ShepherdLabels {
  const ShepherdLabels({this.back, this.next, this.done});

  final String? back;
  final String? next;
  final String? done;

  String get resolvedBack => back ?? 'Back';
  String get resolvedNext => next ?? 'Next';
  String get resolvedDone => done ?? 'Done';
}

/// Provider-level defaults for `@molecule/app-tour-shepherd`.
class ShepherdConfig {
  const ShepherdConfig({
    this.overlay,
    this.showButtons,
    this.labels = const ShepherdLabels(),
  });

  final bool? overlay;
  final bool? showButtons;
  final ShepherdLabels labels;
}

/// Action a Shepherd footer button invokes on the live tour.
enum ShepherdButtonAction { back, next, complete }

/// Descriptor for a single Shepherd step footer button.
class ShepherdButtonSpec {
  const ShepherdButtonSpec({
    required this.text,
    required this.action,
    this.secondary = false,
  });

  final String text;
  final ShepherdButtonAction action;
  final bool secondary;
}

/// Target attachment descriptor for a Shepherd step (`attachTo`).
class ShepherdAttachTo {
  const ShepherdAttachTo({required this.element, this.on = 'bottom'});

  final String element;
  final String on;
}

/// Core step definition targeting a CSS selector for Shepherd tours.
class ShepherdStep {
  const ShepherdStep({
    required this.target,
    required this.title,
    required this.content,
    this.placement,
    this.action,
    this.beforeShow,
  });

  final String target;
  final String title;
  final String content;
  final TourPlacement? placement;
  final VoidCallback? action;
  final Future<void> Function()? beforeShow;
}

/// Per-tour options for a Shepherd tour.
class ShepherdTourOptions {
  const ShepherdTourOptions({
    required this.steps,
    this.onComplete,
    this.onCancel,
    this.showProgress = true,
    this.showButtons,
    this.overlay,
  });

  final List<ShepherdStep> steps;
  final VoidCallback? onComplete;
  final VoidCallback? onCancel;
  final bool showProgress;
  final bool? showButtons;
  final bool? overlay;
}

/// Mapped Shepherd step configuration ready for `Shepherd.Tour.addStep()`.
class ShepherdStepOptions {
  const ShepherdStepOptions({
    required this.id,
    required this.title,
    required this.text,
    required this.attachTo,
    required this.buttons,
    this.onShow,
    this.beforeShow,
  });

  final String id;
  final String title;
  final String text;
  final ShepherdAttachTo attachTo;
  final List<ShepherdButtonSpec> buttons;
  final VoidCallback? onShow;
  final Future<void> Function()? beforeShow;
}

/// Resolves the effective `useModalOverlay` / `hasOverlay()` flag with
/// precedence: per-tour option -> provider config -> `true`.
bool resolveShepherdOverlay(
  ShepherdConfig config,
  ShepherdTourOptions options,
) => options.overlay ?? config.overlay ?? true;

/// Resolves the effective `showButtons` / `hasButtons()` flag with precedence:
/// per-tour option -> provider config -> `true`.
bool resolveShepherdShowButtons(
  ShepherdConfig config,
  ShepherdTourOptions options,
) => options.showButtons ?? config.showButtons ?? true;

/// Builds the footer button sequence (`Back` / `Next` / `Done`) for step
/// [index] of [total] steps.
List<ShepherdButtonSpec> buildShepherdButtons(
  int index,
  int total, {
  ShepherdLabels labels = const ShepherdLabels(),
}) {
  final buttons = <ShepherdButtonSpec>[];
  if (index > 0) {
    buttons.add(
      ShepherdButtonSpec(
        text: labels.resolvedBack,
        secondary: true,
        action: ShepherdButtonAction.back,
      ),
    );
  }
  if (index < total - 1) {
    buttons.add(
      ShepherdButtonSpec(
        text: labels.resolvedNext,
        action: ShepherdButtonAction.next,
      ),
    );
  } else {
    buttons.add(
      ShepherdButtonSpec(
        text: labels.resolvedDone,
        action: ShepherdButtonAction.complete,
      ),
    );
  }
  return buttons;
}

/// Maps one [ShepherdStep] to [ShepherdStepOptions], defaulting `attachTo.on`
/// to `'bottom'`.
ShepherdStepOptions toShepherdStepOptions(
  ShepherdStep step,
  int index, {
  List<ShepherdButtonSpec> buttons = const [],
}) => ShepherdStepOptions(
  id: 'step-$index',
  title: step.title,
  text: step.content,
  attachTo: ShepherdAttachTo(
    element: step.target,
    on: (step.placement ?? TourPlacement.bottom).name,
  ),
  buttons: buttons,
  onShow: step.action,
  beforeShow: step.beforeShow,
);

/// Runtime handle returned by a Shepherd tour provider.
abstract interface class ShepherdTourHandle {
  void start();
  void next();
  void previous();
  void cancel();
  void complete();
  bool isActive();
  int getCurrentStep();
  bool hasOverlay();
  bool hasButtons();
}

/// Low-level driver interface implemented by the real `Shepherd.Tour` bridge
/// in `web_shepherd.dart` (and mock drivers in VM unit tests).
abstract interface class ShepherdTourDriver {
  void start();
  void next();
  void back();
  void cancel();
  void complete();
}

/// Pure-Dart state machine wrapping a [ShepherdTourDriver] with the exact
/// `@molecule/app-tour-shepherd` contract: synchronous `start()` activation,
/// inactive navigation guard, last-step `next()` no-op guard, and event sync.
class ShepherdTourController implements ShepherdTourHandle {
  ShepherdTourController({
    required this.driver,
    required this.stepCount,
    required bool overlay,
    required bool showButtons,
    this.onComplete,
    this.onCancel,
  }) : _overlay = overlay,
       _showButtons = showButtons;

  final ShepherdTourDriver driver;
  final int stepCount;
  final bool _overlay;
  final bool _showButtons;
  final VoidCallback? onComplete;
  final VoidCallback? onCancel;

  bool _active = false;
  int _currentStep = 0;

  void handleShow(int index) {
    if (index >= 0) _currentStep = index;
  }

  void handleStart() {
    _active = true;
    _currentStep = 0;
  }

  void handleComplete() {
    _active = false;
    onComplete?.call();
  }

  void handleCancel() {
    _active = false;
    onCancel?.call();
  }

  @override
  void start() {
    _active = true;
    _currentStep = 0;
    driver.start();
  }

  @override
  void next() {
    if (!_active || _currentStep >= stepCount - 1) return;
    driver.next();
  }

  @override
  void previous() {
    if (!_active) return;
    driver.back();
  }

  @override
  void cancel() {
    driver.cancel();
  }

  @override
  void complete() {
    driver.complete();
  }

  @override
  bool isActive() => _active;

  @override
  int getCurrentStep() => _currentStep;

  @override
  bool hasOverlay() => _overlay;

  @override
  bool hasButtons() => _showButtons;
}
