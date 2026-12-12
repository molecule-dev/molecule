import 'dart:js_interop';
import 'dart:js_interop_unsafe';

import 'package:molecule_core/molecule_core.dart';

import 'src/shepherd.dart';

export 'src/shepherd.dart';

const shepherdTourBond = Bond<ShepherdTourProvider>('tour-shepherd');

JSObject? _globalShepherd() {
  if (!globalContext.has('Shepherd')) return null;
  final value = globalContext['Shepherd'];
  return value.isA<JSObject>() ? value as JSObject : null;
}

JSFunction? _tourConstructor(JSObject? shepherd) {
  if (shepherd == null || !shepherd.has('Tour')) return null;
  final ctor = shepherd['Tour'];
  return ctor.isA<JSFunction>() ? ctor as JSFunction : null;
}

class _JsShepherdDriver implements ShepherdTourDriver {
  _JsShepherdDriver(this.rawTour);
  final JSObject rawTour;

  @override
  void start() {
    rawTour.callMethod<JSAny?>('start'.toJS);
  }

  @override
  void next() {
    rawTour.callMethod<JSAny?>('next'.toJS);
  }

  @override
  void back() {
    rawTour.callMethod<JSAny?>('back'.toJS);
  }

  @override
  void cancel() {
    rawTour.callMethod<JSAny?>('cancel'.toJS);
  }

  @override
  void complete() {
    rawTour.callMethod<JSAny?>('complete'.toJS);
  }
}

/// Web [ShepherdTourHandle] exposing the underlying JS `Shepherd.Tour` object.
class WebShepherdTourHandle extends ShepherdTourController {
  WebShepherdTourHandle({
    required this.rawTour,
    required super.driver,
    required super.stepCount,
    required super.overlay,
    required super.showButtons,
    super.onComplete,
    super.onCancel,
  });

  final JSObject rawTour;
}

/// Real `shepherd.js` v15 tour provider backed by `dart:js_interop`.
class ShepherdTourProvider {
  const ShepherdTourProvider([this.config = const ShepherdConfig()]);

  final ShepherdConfig config;

  String get name => 'shepherd';

  bool get isLoaded => _tourConstructor(_globalShepherd()) != null;

  WebShepherdTourHandle createTour(ShepherdTourOptions options) {
    final ctor = _tourConstructor(_globalShepherd());
    if (ctor == null) {
      throw StateError('Load shepherd.js before creating a Shepherd tour');
    }

    final overlay = resolveShepherdOverlay(config, options);
    final showButtons = resolveShepherdShowButtons(config, options);

    final tourOpts = JSObject();
    tourOpts['useModalOverlay'] = overlay.toJS;
    final defaultStepOpts = JSObject();
    defaultStepOpts['scrollTo'] = true.toJS;
    final cancelIcon = JSObject();
    cancelIcon['enabled'] = true.toJS;
    defaultStepOpts['cancelIcon'] = cancelIcon;
    tourOpts['defaultStepOptions'] = defaultStepOpts;

    final rawTour = ctor.callAsConstructor<JSObject>(tourOpts);
    final driver = _JsShepherdDriver(rawTour);
    final handle = WebShepherdTourHandle(
      rawTour: rawTour,
      driver: driver,
      stepCount: options.steps.length,
      overlay: overlay,
      showButtons: showButtons,
      onComplete: options.onComplete,
      onCancel: options.onCancel,
    );

    final total = options.steps.length;
    for (var index = 0; index < total; index++) {
      final buttons = showButtons
          ? buildShepherdButtons(index, total, labels: config.labels)
          : const <ShepherdButtonSpec>[];
      final spec = toShepherdStepOptions(
        options.steps[index],
        index,
        buttons: buttons,
      );
      rawTour.callMethod<JSAny?>('addStep'.toJS, _toJsStep(rawTour, spec));
    }

    rawTour.callMethod<JSAny?>(
      'on'.toJS,
      'show'.toJS,
      (([JSAny? _]) {
        final shown = rawTour.callMethod<JSAny?>('getCurrentStep'.toJS);
        final stepsVal = rawTour['steps'];
        if (shown != null && stepsVal.isA<JSObject>()) {
          final indexVal = (stepsVal as JSObject).callMethod<JSAny?>(
            'indexOf'.toJS,
            shown,
          );
          if (indexVal.isA<JSNumber>()) {
            handle.handleShow((indexVal as JSNumber).toDartInt);
          }
        }
      }).toJS,
    );
    rawTour.callMethod<JSAny?>(
      'on'.toJS,
      'start'.toJS,
      (([JSAny? _]) {
        handle.handleStart();
      }).toJS,
    );
    rawTour.callMethod<JSAny?>(
      'on'.toJS,
      'complete'.toJS,
      (([JSAny? _]) {
        handle.handleComplete();
      }).toJS,
    );
    rawTour.callMethod<JSAny?>(
      'on'.toJS,
      'cancel'.toJS,
      (([JSAny? _]) {
        handle.handleCancel();
      }).toJS,
    );

    return handle;
  }

  JSObject _toJsStep(JSObject rawTour, ShepherdStepOptions spec) {
    final jsStep = JSObject();
    jsStep['id'] = spec.id.toJS;
    jsStep['title'] = spec.title.toJS;
    jsStep['text'] = spec.text.toJS;

    final attachTo = JSObject();
    attachTo['element'] = spec.attachTo.element.toJS;
    attachTo['on'] = spec.attachTo.on.toJS;
    jsStep['attachTo'] = attachTo;

    final jsButtons = <JSObject>[];
    for (final button in spec.buttons) {
      final jsBtn = JSObject();
      jsBtn['text'] = button.text.toJS;
      if (button.secondary) {
        jsBtn['secondary'] = true.toJS;
      }
      jsBtn['action'] = (([JSAny? _]) {
        switch (button.action) {
          case ShepherdButtonAction.back:
            rawTour.callMethod<JSAny?>('back'.toJS);
          case ShepherdButtonAction.next:
            rawTour.callMethod<JSAny?>('next'.toJS);
          case ShepherdButtonAction.complete:
            rawTour.callMethod<JSAny?>('complete'.toJS);
        }
      }).toJS;
      jsButtons.add(jsBtn);
    }
    jsStep['buttons'] = jsButtons.toJS;

    if (spec.onShow != null) {
      final whenObj = JSObject();
      whenObj['show'] = (([JSAny? _]) {
        spec.onShow!();
      }).toJS;
      jsStep['when'] = whenObj;
    }

    if (spec.beforeShow != null) {
      jsStep['beforeShowPromise'] = (([
        JSAny? _,
      ]) => spec.beforeShow!().toJS).toJS;
    }

    return jsStep;
  }
}

/// Factory matching `@molecule/app-tour-shepherd`'s `createProvider`.
ShepherdTourProvider createShepherdProvider([
  ShepherdConfig config = const ShepherdConfig(),
]) => ShepherdTourProvider(config);

/// Default Shepherd tour provider instance.
const ShepherdTourProvider shepherdProvider = ShepherdTourProvider();
