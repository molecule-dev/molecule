import 'dart:convert';

import "package:flutter/services.dart";

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_ui/molecule_ui.dart' as ui;

import 'control_cases.dart';

void main() {
  for (final spec
      in (jsonDecode(controlCases)['buttons'] as List).cast<Map>()) {
    testWidgets('Button conformance — ${spec['name']}', (tester) async {
      final props = <String, dynamic>{
        ...?spec['props'] as Map<String, dynamic>?,
      };
      final events = <String>[];
      final callbacks = spec['callbacks'] as List? ?? [];
      final node = FocusNode();
      addTearDown(node.dispose);
      final buttons = find.byWidgetPredicate((w) => w is ButtonStyleButton);
      Future<void> render() async {
        final slots = spec['slots'];
        await tester.pumpWidget(
          MaterialApp(
            theme: MoleculeTheme.light(),
            home: Scaffold(
              body: Center(
                child: ui.Button(
                  label: spec['children'].single,
                  focusNode: node,
                  busy: props['loading'] ?? false,
                  loadingText: props['loadingText'],
                  disabled: props['disabled'] ?? false,
                  fullWidth: props['fullWidth'] ?? false,
                  accessibleName: props['aria-label'],
                  identifier: props['testId'] ?? props['data-mol-id'],
                  color: ui.ButtonColor.values.byName(
                    props['color'] ?? 'primary',
                  ),
                  size: ui.ButtonSize.values.byName(props['size'] ?? 'md'),
                  variant: switch (props['variant']) {
                    'outline' => ui.ButtonVariant.outline,
                    'ghost' => ui.ButtonVariant.ghost,
                    'link' => ui.ButtonVariant.link,
                    _ => ui.ButtonVariant.solid,
                  },
                  type: ui.ButtonType.values.byName(props['type'] ?? 'button'),
                  leftIcon: slots?['leftIcon'] == null
                      ? null
                      : const Icon(Icons.add, key: ValueKey('plus')),
                  rightIcon: slots?['rightIcon'] == null
                      ? null
                      : const Icon(
                          Icons.chevron_right,
                          key: ValueKey('chevron'),
                        ),
                  onPressed: () {
                    if (callbacks.contains('onClick')) events.add('onClick');
                  },
                  onDoubleClick: callbacks.contains('onDoubleClick')
                      ? () => events.add('onDoubleClick')
                      : null,
                  onFocusChange: callbacks.contains('onFocus')
                      ? (v) => events.add(v ? 'onFocus' : 'onBlur')
                      : null,
                ),
              ),
            ),
          ),
        );
        await tester.pump();
      }

      void check(Map expected) {
        final control = tester.widget<ButtonStyleButton>(buttons);
        expect(control.enabled, !expected['disabled']);
        expect(find.text(expected['text']), findsOneWidget);
        expect(
          find.byType(CircularProgressIndicator),
          expected['busy'] ? findsOneWidget : findsNothing,
        );
        for (final icon in ['plus', 'chevron']) {
          expect(
            find.byKey(ValueKey(icon)),
            expected['icons'].contains(icon) ? findsOneWidget : findsNothing,
          );
        }
        if (expected['label'] != null)
          expect(find.bySemanticsLabel(expected['label']), findsOneWidget);
        if (props['fullWidth'] == true)
          expect(
            tester.getSize(buttons).width,
            tester.getSize(find.byType(Scaffold)).width,
          );
        final identifier = props['testId'] ?? props['data-mol-id'];
        if (identifier != null)
          expect(find.bySemanticsIdentifier(identifier), findsOneWidget);
        if (props['color'] != null) {
          final context = tester.element(buttons);
          expect(
            control.style!.backgroundColor!.resolve({}),
            MoleculeTheme.of(context).tone(context, props['color']),
          );
        }
      }

      await render();
      var index = 0;
      check(spec['snapshots'][index]);
      for (final step in spec['interactions'] ?? []) {
        switch (step['type']) {
          case 'props':
            props.addAll(step['props']);
            await render();
          case 'focus':
            node.requestFocus();
          case 'blur':
            node.unfocus();
          case 'click':
            await tester.tap(buttons);
          case 'dblclick':
            await tester.tap(buttons);
            await tester.pump(const Duration(milliseconds: 80));
            await tester.tap(buttons);
            await tester.pump(const Duration(milliseconds: 80));
          default:
            throw UnsupportedError(step['type']);
        }
        await tester.pump();
        check(spec['snapshots'][++index]);
      }
      expect(events, spec['events']);
    });
  }
  for (final spec in (jsonDecode(controlCases)['inputs'] as List).cast<Map>()) {
    testWidgets('Input conformance — ${spec['name']}', (tester) async {
      final props = <String, dynamic>{
        ...?spec['props'] as Map<String, dynamic>?,
      };
      final events = <String>[], values = <String>[];
      final callbacks = spec['callbacks'] as List? ?? [];
      final node = FocusNode();
      addTearDown(node.dispose);
      final fields = find.byType(TextField);
      Widget? slot(String name) {
        final icon = spec['slots']?[name]?[0]?['attrs']?['data-icon'];
        return icon == null ? null : Icon(Icons.search, key: ValueKey(icon));
      }

      Future<void> render() async {
        await tester.pumpWidget(
          MaterialApp(
            theme: MoleculeTheme.light(),
            home: Scaffold(
              body: ui.Input(
                label: props['label'],
                focusNode: node,
                placeholder: props['placeholder'],
                hint: props['hint'],
                error: props['error'],
                maxLength: props['maxLength'],
                autofillHints: props['autoComplete'] == null
                    ? null
                    : [props['autoComplete']],
                required: props['required'] ?? false,
                enabled: props['disabled'] != true,
                readOnly: props['readOnly'] ?? false,
                accessibleName: props['aria-label'],
                identifier:
                    props['testId'] ?? props['data-mol-id'] ?? props['id'],
                type: props['type'] == 'datetime-local'
                    ? ui.InputType.dateTime
                    : ui.InputType.values.byName(props['type'] ?? 'text'),
                size: ui.ButtonSize.values.byName(props['size'] ?? 'md'),
                align: TextAlign.values.byName(props['align'] ?? 'start'),
                leftElement: slot('leftElement'),
                rightElement: slot('rightElement'),
                value: props['value']?.toString(),
                defaultValue: props['defaultValue'],
                clearable: props['clearable'] ?? false,
                clearLabel: props['clearLabel'],
                onChanged: (v) {
                  values.add(v);
                  if (callbacks.contains('onChange')) events.add('onChange');
                },
                onClear: () => events.add('onClear'),
                onFocusChange: (v) {
                  final name = v ? 'onFocus' : 'onBlur';
                  if (callbacks.contains(name)) events.add(name);
                },
                onKeyDown: (event) {
                  if (!{
                    LogicalKeyboardKey.metaLeft,
                    LogicalKeyboardKey.controlLeft,
                  }.contains(event.logicalKey))
                    events.add('onKeyDown');
                },
              ),
            ),
          ),
        );
        await tester.pump();
      }

      void check(Map expected) {
        final control = tester.widget<TextField>(fields);
        final decoration = control.decoration!;
        expect(control.controller!.text, expected['value']);
        expect(control.enabled, !expected['disabled']);
        expect(control.readOnly, expected['readOnly']);
        expect(control.obscureText, expected['type'] == 'password');
        expect(control.maxLength, props['maxLength']);
        expect(decoration.labelText, expected['label']);
        expect(decoration.hintText, expected['placeholder']);
        expect(decoration.errorText != null, expected['invalid']);
        expect(
          decoration.errorText ?? decoration.helperText,
          expected['description'],
        );
        expect(control.textAlign.name, props['align'] ?? 'start');
        if (expected['clear'] != null) {
          expect(find.byTooltip(expected['clear']), findsOneWidget);
        } else {
          expect(find.byType(IconButton), findsNothing);
        }
        for (final icon in expected['icons']) {
          expect(find.byKey(ValueKey(icon)), findsOneWidget);
        }
        if (props['autoComplete'] != null)
          expect(control.autofillHints, contains(props['autoComplete']));
      }

      await render();
      var index = 0;
      check(spec['snapshots'][index]);
      for (final step in spec['interactions'] ?? []) {
        switch (step['type']) {
          case 'props':
            props.addAll(step['props']);
            await render();
          case 'focus':
            node.requestFocus();
          case 'blur':
            node.unfocus();
          case 'input':
            await tester.enterText(fields, step['value']);
            expect(values.last, step['value']);
          case 'click':
            await tester.tap(find.byType(IconButton));
          case 'keydown':
            node.requestFocus();
            await tester.pump();
            final modifier = step['metaKey'] == true
                ? LogicalKeyboardKey.metaLeft
                : step['ctrlKey'] == true
                ? LogicalKeyboardKey.controlLeft
                : null;
            if (modifier != null) await tester.sendKeyDownEvent(modifier);
            await tester.sendKeyEvent(
              step['key'] == 'k'
                  ? LogicalKeyboardKey.keyK
                  : LogicalKeyboardKey.enter,
            );
            if (modifier != null) await tester.sendKeyUpEvent(modifier);
          default:
            throw UnsupportedError(step['type']);
        }
        await tester.pump();
        check(spec['snapshots'][++index]);
      }
      expect(events, spec['events']);
    });
  }
}
