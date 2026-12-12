import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart';

Widget host(Widget child) => MaterialApp(
  theme: MoleculeTheme.light(),
  home: Scaffold(body: child),
);

void main() {
  testWidgets(
    'audio mixer isolates sends, pan, level, mute and master solo changes',
    (tester) async {
      final updates = <ChannelChangePatch>[], master = <ChannelChangePatch>[];
      await tester.pumpWidget(
        host(
          AudioMixer(
            channels: const [
              AudioChannel(
                id: 'a',
                name: 'Keys',
                level: 2,
                pan: -2,
                sends: [AudioSend('verb', .4, label: 'Reverb')],
              ),
            ],
            master: const AudioChannel(id: 'out', name: 'Out', level: .5),
            onChannelChange: updates.add,
            onMasterChange: master.add,
          ),
        ),
      );
      Slider slider(String key) =>
          tester.widget<Slider>(find.byKey(ValueKey(key)));
      expect(slider('a-level').value, 1);
      expect(slider('a-pan').value, -1);
      expect(clampLevel(double.nan), 0);
      expect(clampPan(double.infinity), 0);
      await tester.tap(find.byTooltip('Mute').first);
      await tester.tap(find.byTooltip('Solo').last);
      slider('a-send-verb').onChanged!(.7);
      slider('a-pan').onChanged!(-.25);
      slider('a-level').onChanged!(.5);
      expect(updates.first.muted, isTrue);
      expect(updates[1].sendId, 'verb');
      expect(updates[1].sendLevel, .7);
      expect(updates[2].pan, -.25);
      expect(updates.last.level, .5);
      expect(master.single.id, 'out');
      expect(master.single.solo, isTrue);
      expect(updates.every((u) => u.id == 'a'), isTrue);
    },
  );
  test('effects rack checks all ten parameter groups and reorders without mutation', () {
    expect(effectParamSchemas.keys, containsAll(EffectKind.values));
    for (final entry in effectParamSchemas.entries) {
      expect(entry.value, isNotEmpty);
      for (final schema in entry.value) {
        expect(schema.step, greaterThan(0));
        expect(schema.defaultValue, inInclusiveRange(schema.min, schema.max));
        double resolve(double raw) => resolveParamValue(
          AudioEffect('x', entry.key, params: {schema.id: raw}),
          schema,
        );
        expect(resolve(double.nan), schema.defaultValue);
        expect(resolve(schema.max + 1), schema.max);
        expect(resolve(schema.min - 1), schema.min);
      }
    }
    const list = [
      AudioEffect('a', EffectKind.eq),
      AudioEffect('b', EffectKind.delay),
    ];
    expect(reorderEffects(list, -1, 99).first.id, 'b');
    expect(list.first.id, 'a');
    expect(reorderEffects(list, 0, 0), same(list));
  });
  testWidgets(
    'effects rack controls bypass, parameters, insertion, removal and drag order',
    (tester) async {
      final changes = <EffectChangePatch>[],
          added = <EffectKind>[],
          removed = <String>[],
          orders = <List<AudioEffect>>[];
      await tester.pumpWidget(
        host(
          AudioEffectsRack(
            effects: const [
              AudioEffect('eq', EffectKind.eq),
              AudioEffect('fx', EffectKind.gate),
            ],
            onChange: changes.add,
            onAdd: added.add,
            onRemove: removed.add,
            onReorder: orders.add,
          ),
        ),
      );
      await tester.tap(find.byTooltip('Bypass').first);
      final slider = tester.widget<Slider>(
        find.byKey(const ValueKey('eq-low')),
      );
      expect(slider.min, -24);
      expect(slider.divisions, 96);
      slider.onChanged!(3.5);
      expect(changes.first.enabled, isFalse);
      expect(changes.last.paramId, 'low');
      expect(changes.last.paramValue, 3.5);
      await tester.tap(find.byTooltip('Remove effect').last);
      expect(removed, ['fx']);
      await tester.tap(find.byTooltip('Add effect'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Compressor'));
      await tester.pumpAndSettle();
      expect(added, [EffectKind.compressor]);
      final gesture = await tester.startGesture(
        tester.getCenter(find.byIcon(Icons.drag_handle).first),
      );
      await tester.pump();
      for (int i = 0; i < 8; i++) {
        await gesture.moveBy(const Offset(0, 40));
        await tester.pump(const Duration(milliseconds: 80));
      }
      await tester.pumpAndSettle();
      await gesture.up();
      await tester.pumpAndSettle();
      expect(orders.single.first.id, 'fx');
    },
  );
}
