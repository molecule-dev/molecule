import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum StepStatus { completed, current, pending, error }

enum StepVariant { dots, cards, bar }

class StepItem {
  const StepItem(
    this.id,
    this.label, {
    this.description,
    this.icon,
    this.error,
    this.optional = false,
    this.completed = false,
    this.status,
  });
  final String id;
  final Widget label;
  final Widget? description, icon;
  final String? error;
  final bool optional, completed;
  final StepStatus? status;
  bool get satisfied => optional || completed;
}

const stepperBond = Bond<StepperProvider>('stepper');

abstract interface class StepperProvider {
  String get name;
  StepController createStepper(
    List<StepItem> steps, {
    int activeStep = 0,
    bool linear = false,
    Axis orientation = Axis.horizontal,
    ValueChanged<int>? onStepChange,
  });
}

class DefaultStepper implements StepperProvider {
  const DefaultStepper();
  @override
  String get name => 'default';
  @override
  StepController createStepper(
    List<StepItem> steps, {
    int activeStep = 0,
    bool linear = false,
    Axis orientation = Axis.horizontal,
    ValueChanged<int>? onStepChange,
  }) => StepController(
    steps,
    activeStep: activeStep,
    linear: linear,
    orientation: orientation,
    onStepChange: onStepChange,
  );
}

class StepController extends ChangeNotifier {
  StepController(
    List<StepItem> items, {
    int activeStep = 0,
    this.linear = false,
    this.orientation = Axis.horizontal,
    this.onStepChange,
  }) : _steps = List.of(items),
       _active = activeStep {
    if (activeStep < 0 || activeStep >= items.length && activeStep != 0)
      throw RangeError.index(activeStep, items);
  }
  final List<StepItem> _steps;
  List<StepItem> get steps => List.unmodifiable(_steps);
  final Axis orientation;
  final bool linear;
  final ValueChanged<int>? onStepChange;
  int _active;
  int getActiveStep() => _active;
  bool isComplete() => _steps.every((s) => s.satisfied);
  bool validate() => _steps.isNotEmpty && (_steps[_active].error ?? '').isEmpty;
  void update(int index, StepItem item) {
    _steps[index] = item;
    notifyListeners();
  }

  void _select(int index) {
    _active = index;
    notifyListeners();
    onStepChange?.call(index);
  }

  void next() {
    if (_active + 1 < _steps.length && (!linear || _steps[_active].satisfied))
      _select(_active + 1);
  }

  void previous() {
    if (_active > 0) _select(_active - 1);
  }

  void goTo(int index) {
    if (index < 0 || index >= _steps.length) return;
    if (linear && !_steps.take(index).every((s) => s.satisfied)) return;
    _select(index);
  }

  void destroy() => dispose();
}

class StepIndicator extends StatelessWidget {
  const StepIndicator({
    super.key,
    required this.steps,
    required this.currentStep,
    this.variant = StepVariant.dots,
    this.orientation = Axis.horizontal,
    this.onStepClick,
  });
  final List<StepItem> steps;
  final int currentStep;
  final StepVariant variant;
  final Axis orientation;
  final void Function(String, int)? onStepClick;

  @override
  Widget build(BuildContext context) {
    if (steps.isEmpty) return const SizedBox.shrink();
    final theme = MoleculeTheme.of(context);
    if (variant == StepVariant.bar)
      return Column(
        mainAxisSize: MainAxisSize.min,
        spacing: theme.smallGap,
        children: [
          LinearProgressIndicator(
            value: steps.length == 1
                ? 1
                : (currentStep / (steps.length - 1)).clamp(0, 1),
          ),
          Wrap(
            spacing: theme.largeGap,
            children: [
              for (final (i, s) in steps.indexed)
                Semantics(selected: i == currentStep, child: s.label),
            ],
          ),
        ],
      );
    final entries = <Widget>[];
    for (final (i, s) in steps.indexed) {
      final status =
          s.status ??
          (s.error?.isNotEmpty == true
              ? StepStatus.error
              : s.completed || i < currentStep
              ? StepStatus.completed
              : i == currentStep
              ? StepStatus.current
              : StepStatus.pending);
      final done = status == StepStatus.completed;
      final cards = variant == StepVariant.cards;
      final action = onStepClick != null && (!cards || done)
          ? () => onStepClick!(s.id, i)
          : null;
      final marker =
          s.icon ??
          (done && !cards
              ? const Icon(Icons.check)
              : Text(cards ? '${i + 1}.' : '${i + 1}'));
      entries.add(
        Semantics(
          key: ValueKey(s.id),
          selected: status == StepStatus.current,
          hint: s.error,
          child: cards
              ? OutlinedButton(
                  onPressed: action,
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Wrap(
                        spacing: theme.smallGap,
                        children: [marker, s.label],
                      ),
                      ?s.description,
                    ],
                  ),
                )
              : TextButton(
                  onPressed: action,
                  child: Wrap(
                    crossAxisAlignment: WrapCrossAlignment.center,
                    spacing: theme.smallGap,
                    children: [
                      CircleAvatar(child: marker),
                      s.label,
                    ],
                  ),
                ),
        ),
      );
    }
    return orientation == Axis.vertical
        ? Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            spacing: theme.smallGap,
            children: entries,
          )
        : Wrap(
            spacing: theme.smallGap,
            runSpacing: theme.smallGap,
            children: entries,
          );
  }
}
