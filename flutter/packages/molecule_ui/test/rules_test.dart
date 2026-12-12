import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

const fields = [
  ui.RuleField('price', 'Price', ui.RuleType.number),
  ui.RuleField('day', 'Day', ui.RuleType.date),
  ui.RuleField('owner', 'Owner', ui.RuleType.text),
  ui.RuleField(
    'tier',
    'Tier',
    ui.RuleType.select,
    options: {'gold': 'Gold', 'silver': 'Silver'},
  ),
  ui.RuleField('live', 'Live', ui.RuleType.boolean),
  ui.RuleField(
    'archived',
    'Archived',
    ui.RuleType.boolean,
    operators: [ui.RuleOperator('eq', 'equals')],
  ),
];
void main() {
  test('rules preserve nested group identities and serialize changes without mutating inputs', () {
    final original = ui.RuleGroup(
      'root',
      children: [
        ui.RuleGroup('a', children: [const ui.RuleLeaf('b')]),
      ],
    );
    final updated = original
        .toggleGroupOp('a')
        .appendToGroup('a', const ui.RuleLeaf('c'))
        .replaceById(
          'b',
          const ui.RuleLeaf('b', op: 'gt', field: 'price', value: 42),
        )
        .removeById('c');
    expect(jsonDecode(jsonEncode(updated)), {
      'kind': 'group',
      'id': 'root',
      'op': 'AND',
      'children': [
        {
          'kind': 'group',
          'id': 'a',
          'op': 'OR',
          'children': [
            {
              'kind': 'leaf',
              'id': 'b',
              'field': 'price',
              'op': 'gt',
              'value': 42,
            },
          ],
        },
      ],
    });
    expect((original.children.single as ui.RuleGroup).any, false);
    expect(jsonEncode(original), isNot(contains('price')));
    expect(fields.map((f) => f.choices.length), [7, 4, 8, 2, 2, 1]);
    expect(fields[1].operatorById('between')?.arity, ui.RuleArity.between);
    expect(fields[2].operatorById('isEmpty')?.arity, ui.RuleArity.unary);
  });
  testWidgets(
    'rules wrap lone leaves, clear stale operands and handle numeric ranges, selects and unary operators',
    (tester) async {
      ui.Rule root = const ui.RuleLeaf('a', field: 'price', op: 'eq', value: 2);
      ui.RuleLeaf current() =>
          (root as ui.RuleGroup).children.first as ui.RuleLeaf;
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(
              child: StatefulBuilder(
                builder: (context, change) => ui.RuleBuilder(
                  fields: fields,
                  rules: root,
                  onChange: (value) => change(() => root = value),
                ),
              ),
            ),
          ),
        ),
      );
      Future<void> tap(String text) async {
        final item = find.text(text).last;
        await tester.ensureVisible(item);
        await tester.pumpAndSettle();
        await tester.tap(item);
        await tester.pumpAndSettle();
      }

      await tap('=');
      await tap('between');
      expect(current().value, isNull);
      await tester.enterText(find.byType(TextFormField).first, '-3');
      await tester.pump();
      await tester.enterText(find.byType(TextFormField).last, '7.5');
      await tester.pump();
      expect(current().value, [-3, 7.5]);
      await tap('Price');
      await tap('Live');
      expect(current().value, isNull);
      expect(current().op, 'isTrue');
      expect(find.byType(TextFormField), findsNothing);
      await tap('Live');
      await tap('Tier');
      await tester.tap(find.byType(DropdownButton<String>).last);
      await tester.pumpAndSettle();
      await tap('Gold');
      expect(current().value, 'gold');
      await tap('Tier');
      await tap('Archived');
      await tester.tap(find.byType(DropdownButton<String>).last);
      await tester.pumpAndSettle();
      await tap('false');
      expect(current().value, false);
      await tap('AND');
      expect((root as ui.RuleGroup).any, true);
      await tap('+ Add group');
      expect((root as ui.RuleGroup).children.last, isA<ui.RuleGroup>());
      await tap('Remove group');
      expect((root as ui.RuleGroup).children.length, 1);
      await tap('+ Add condition');
      expect((root as ui.RuleGroup).children.length, 2);
      await tap('Remove');
      expect((root as ui.RuleGroup).children.length, 1);
    },
  );
}
