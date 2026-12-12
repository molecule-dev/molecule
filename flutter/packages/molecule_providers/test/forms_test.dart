import 'dart:async';

import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_providers/molecule_providers.dart';

void main() {
  test(
    'form snapshots preserve aliases and cycles without sharing mutable lists',
    () {
      final data = <String, Object?>{
        'items': [1, 2],
      };
      data['cycle'] = data;
      data['same'] = data['items'];
      final copy = snapshotFormValue(data) as FormValues;
      expect(copy['cycle'], same(copy));
      expect(copy['items'], same(copy['same']));
      expect(formValuesEqual(copy, data), isTrue);
      (data['items'] as List).add(3);
      expect(formValuesEqual(copy, data), isFalse);
      expect(() => (copy['items'] as List).add(4), throwsUnsupportedError);
      expect(copy['items'], [1, 2]);
    },
  );
  test('form updates preserve only dirty leaves and reset on changed record identity', () {
    final form = FormController({
      'name': '',
      'profile': {'city': '', 'team': ''},
    }, {});
    addTearDown(form.dispose);
    form.updateValues({
      'id': 1,
      'name': 'A',
      'profile': {'city': 'A', 'team': 'X'},
    });
    form.setValue('profile', {'city': 'B', 'team': 'X'});
    form.updateValues(
      {
        'profile': {'city': 'C', 'team': 'Y'},
      },
      keepOmittedValues: true,
      keepDirtyValues: true,
    );
    expect(form.getValue('profile'), {'city': 'B', 'team': 'Y'});
    expect(form.field('profile').dirty, isTrue);
    expect(form.getValue('name'), 'A');
    form.setError('name', 'Invalid');
    form.updateValues(
      {'id': 2, 'name': 'D'},
      keepOmittedValues: true,
      keepDirtyValues: true,
    );
    expect(form.values, {
      'id': 2,
      'name': 'D',
      'profile': {'city': '', 'team': ''},
    });
    expect(form.errors, isEmpty);
    expect(form.dirty, isFalse);
    form.reset({'name': 'Updated'});
    form.setValue('name', 'Draft');
    form.reset();
    expect(form.getValue('name'), 'Updated');
    expect(form.state.touched, isEmpty);
  });
  test('field registration transforms changes, validates dependencies and unsubscribes', () async {
    final form = const ReactiveFormsProvider().create(
      {},
      {},
      options: const FormOptions(mode: ValidationMode.onChange),
    );
    addTearDown(form.dispose);
    final events = <FormSnapshot>[];
    final stop = form.subscribe(events.add);
    final user = form.register(
      'user',
      defaultValue: 'one',
      transform: (v) => (v as String).trim(),
    );
    form.register(
      'repeat',
      defaultValue: 'one',
      dependencies: ['user'],
      schema: ValidationSchema(
        custom: (v, values) => v == values['user'] ? null : 'Mismatch',
      ),
    );
    user.onChange(' two ');
    await Future<void>.delayed(Duration.zero);
    expect(user.value, 'two');
    expect(form.getError('repeat'), 'Mismatch');
    expect(form.field('user').touched, isTrue);
    form.clearError('repeat');
    expect(events.last.valid, isTrue);
    stop();
    final count = events.length;
    form.unregister('repeat');
    expect(form.values.containsKey('repeat'), isFalse);
    expect(events.length, count);
  });
  test(
    'field validation reports pending status and discards stale completions',
    () async {
      final gate = Completer<String?>();
      final form = FormController(
        {'name': 'bad'},
        {'name': ValidationSchema(custom: (_, _) => gate.future)},
        options: const FormOptions(mode: ValidationMode.onBlur),
      );
      addTearDown(form.dispose);
      final name = form.register('name');
      name.onBlur();
      expect(form.field('name').validating, isTrue);
      name.onChange('new');
      gate.complete('Old');
      await Future<void>.delayed(Duration.zero);
      expect(form.field('name').validating, isFalse);
      expect(form.errors, isEmpty);
      expect(form.getValue('name'), 'new');
    },
  );
  test(
    'form validation supports all constraints and visible custom messages',
    () async {
      expect(
        await const ValidationSchema(
          required: true,
          messages: {'required': 'Choose one'},
        ).validate([]),
        'Choose one',
      );
      expect(
        await const ValidationSchema(minLength: 1).validate([]),
        isNotNull,
      );
      expect(
        await const ValidationSchema(maxLength: 2).validate('abc'),
        isNotNull,
      );
      expect(await const ValidationSchema(min: 1).validate(0), isNotNull);
      expect(await const ValidationSchema(max: 1).validate(2), isNotNull);
      expect(
        await ValidationSchema(pattern: RegExp('[a-z]')).validate('1'),
        isNotNull,
      );
      expect(
        await const ValidationSchema(url: true).validate('https://'),
        isNotNull,
      );
      expect(
        await const ValidationSchema(
          email: true,
          messages: {'invalidEmail': ' '},
        ).validate('bad'),
        'Invalid email address',
      );
      expect(
        await ValidationSchema(custom: (_, _) => ' ').validate(1),
        'Invalid value',
      );
    },
  );
  testWidgets(
    'form submissions focus first invalid field, expose failures and protect replacement records',
    (tester) async {
      final focus = FocusNode();
      await tester.pumpWidget(Focus(focusNode: focus, child: const SizedBox()));
      final form = FormController(
        {'id': 'a', 'name': ''},
        {},
        options: FormOptions(
          validate: (values) async =>
              values['name'] == '' ? {'name': 'Missing'} : {},
        ),
      );
      form.register('name', focus: focus);
      final errors = <Map<String, String>>[];
      expect(
        await form.submit((_) {
          fail('invalid save');
        }, onError: errors.add),
        isFalse,
      );
      await tester.pump();
      expect(focus.hasFocus, isTrue);
      expect(errors.single, {'name': 'Missing'});
      form.setValues({'name': 'first'});
      await expectLater(
        form.submit((_) => throw StateError('failed')),
        throwsStateError,
      );
      expect(form.submitError, isStateError);
      expect(form.submitCount, 2);
      final gate = Completer<void>();
      final pending = form.submit((_) => gate.future);
      await tester.pump();
      form.updateValues({'id': 'b'});
      gate.completeError(StateError('late'));
      await expectLater(pending, throwsStateError);
      expect(form.submitError, isNull);
      form.reset();
      expect(form.submitCount, 0);
      form.dispose();
      focus.dispose();
    },
  );
}
