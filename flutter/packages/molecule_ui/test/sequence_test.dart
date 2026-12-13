import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);
const steps = [
  ui.StepItem(
    'a',
    Text('First'),
    description: Text('Details'),
    error: 'Missing',
  ),
  ui.StepItem('b', Text('Second'), optional: true),
  ui.StepItem('c', Text('Last'), completed: true),
];

void main() {
  test('linear steps gate forward navigation, validation and completion', () {
    bond(ui.stepperBond, const ui.DefaultStepper());
    addTearDown(reset);
    final changes = <int>[];
    final provider = getProvider(ui.stepperBond);
    final model = provider.createStepper(
      steps,
      linear: true,
      onStepChange: changes.add,
    );
    addTearDown(model.destroy);
    expect(model.validate(), isFalse);
    expect(model.isComplete(), isFalse);
    model.next();
    model.goTo(2);
    model.previous();
    expect(changes, isEmpty);
    model.update(0, const ui.StepItem('a', Text('First'), completed: true));
    expect(model.validate(), isTrue);
    expect(model.isComplete(), isTrue);
    model.goTo(2);
    model.next();
    model.previous();
    model.next();
    model.goTo(3);
    expect(changes, [2, 1, 2]);
    expect(model.getActiveStep(), 2);
    final free = provider.createStepper(steps, activeStep: 1);
    free.goTo(2);
    expect(free.getActiveStep(), 2);
    free.destroy();
  });
  testWidgets(
    'dots accept any step, cards only completed steps and bars show relative progress',
    (tester) async {
      final visits = <(String, int)>[];
      Future<void> render(
        ui.StepVariant variant, {
        List<ui.StepItem> data = steps,
        int current = 1,
      }) => tester.pumpWidget(
        host(
          ui.StepIndicator(
            steps: data,
            currentStep: current,
            variant: variant,
            orientation: variant == ui.StepVariant.cards
                ? Axis.vertical
                : Axis.horizontal,
            onStepClick: (id, i) => visits.add((id, i)),
          ),
        ),
      );
      await render(ui.StepVariant.dots);
      expect(
        tester
            .widget<Semantics>(find.byKey(const ValueKey('b')))
            .properties
            .selected,
        isTrue,
      );
      await tester.tap(find.text('First'));
      await tester.tap(find.text('Second'));
      expect(find.byIcon(Icons.check), findsOneWidget);
      await render(ui.StepVariant.cards);
      expect(find.text('Details'), findsOneWidget);
      await tester.tap(find.text('Second'));
      await tester.tap(find.text('Last'));
      expect(visits, [('a', 0), ('b', 1), ('c', 2)]);
      await render(ui.StepVariant.bar);
      double? progress() => tester
          .widget<LinearProgressIndicator>(find.byType(LinearProgressIndicator))
          .value;
      expect(progress(), .5);
      await render(ui.StepVariant.bar, data: [steps.first], current: 0);
      expect(progress(), 1);
    },
  );
  final first = ui.TimelineItem(
    'first',
    DateTime(2026, 1, 1),
    const Text('One'),
    marker: const Icon(Icons.star),
    timestamp: const Text('Start'),
    body: const Text('Body'),
    accent: ui.TimelineAccent.success,
  );
  final last = ui.TimelineItem('last', DateTime(2026, 1, 2), const Text('Two'));
  test('timeline sorts stably, handles duplicate removals, isolation and manual order', () {
    bond(ui.timelineBond, const ui.DefaultTimeline());
    addTearDown(reset);
    final list = [last, first];
    final model = getProvider(ui.timelineBond).createTimeline(list);
    list.clear();
    expect(model.getItems(), [first, last]);
    final snapshot = model.getItems();
    model.addItem(first);
    expect(model.getItems(), [first, first, last]);
    expect(model.removeItem('first'), isTrue);
    expect(model.removeItem('missing'), isFalse);
    model.setItems([last]);
    expect(snapshot, [first, last]);
    model.destroy();
    expect(model.getItems(), isEmpty);
    final manual = const ui.DefaultTimeline(sortByDate: false)
        .createTimeline([last]);
    manual.addItem(first);
    expect(manual.getItems(), [last, first]);
    manual.destroy();
  });
  testWidgets(
    'timeline composes empty state, separators, rail, marker, timestamp and selection',
    (tester) async {
      ui.TimelineItem? tapped;
      final model = ui.TimelineController(
        [],
        alternate: true,
        onItemClick: (item) => tapped = item,
      );
      addTearDown(model.destroy);
      await tester.pumpWidget(
        host(
          ui.Timeline(
            controller: model,
            emptyState: const Text('No events'),
            dateSeparator: (item, prev) =>
                ui.TimelineDate(Text(prev?.id ?? 'Beginning')),
          ),
        ),
      );
      expect(find.text('No events'), findsOneWidget);
      model.setItems([last, first]);
      await tester.pump();
      for (final label in [
        'One',
        'Two',
        'Beginning',
        'first',
        'Start',
        'Body',
      ]) {
        expect(find.text(label), findsOneWidget);
      }
      expect(find.byIcon(Icons.star), findsOneWidget);
      expect(find.byType(VerticalDivider), findsOneWidget);
      expect(
        tester
            .widgetList<ui.TimelineEvent>(find.byType(ui.TimelineEvent))
            .last
            .end,
        isTrue,
      );
      await tester.tap(find.text('Two'));
      expect(tapped, same(last));
      model.removeItem('last');
      await tester.pump();
      expect(find.byType(VerticalDivider), findsNothing);
    },
  );
}
