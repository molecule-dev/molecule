import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:molecule_core/molecule_core.dart';

const formsBond = Bond<FormsProvider>('forms');

typedef FormValues = Map<String, Object?>;
typedef ValidationRule = FutureOr<String?> Function(
  Object value,
  FormValues values,
);

class ValidationSchema {
  const ValidationSchema({
    this.required = false,
    this.email = false,
    this.url = false,
    this.min,
    this.max,
    this.minLength,
    this.maxLength,
    this.pattern,
    this.custom,
  });
  final bool required, email, url;
  final num? min, max;
  final int? minLength, maxLength;
  final RegExp? pattern;
  final ValidationRule? custom;

  Future<String?> validate(
    Object? value, {
    FormValues values = const {},
  }) async {
    if (value == null || value == '' || value is List && value.isEmpty) {
      return required
          ? t('forms.required', defaultValue: 'This field is required')
          : null;
    }
    if (value is num) {
      if (min != null && value < min!)
        return t(
          'forms.min',
          values: {'min': min},
          defaultValue: 'Value must be at least $min',
        );
      if (max != null && value > max!)
        return t(
          'forms.max',
          values: {'max': max},
          defaultValue: 'Value must be at most $max',
        );
    }
    final length = switch (value) {
      String s => s.length,
      List l => l.length,
      _ => 0,
    };
    if (minLength != null && length < minLength!)
      return t(
        'forms.minLength',
        values: {'minLength': minLength},
        defaultValue: 'Must be at least $minLength characters',
      );
    if (maxLength != null && length > maxLength!)
      return t(
        'forms.maxLength',
        values: {'maxLength': maxLength},
        defaultValue: 'Must be at most $maxLength characters',
      );
    if (value is String) {
      if (pattern != null && !pattern!.hasMatch(value))
        return t('forms.invalidFormat', defaultValue: 'Invalid format');
      if (email && !RegExp(r'^[^\s@]+@[^\s@]+\.[^\s@]+$').hasMatch(value))
        return t('forms.invalidEmail', defaultValue: 'Invalid email address');
    }
    if (url) {
      final uri = Uri.tryParse(value.toString());
      if (uri == null ||
          !uri.hasScheme ||
          (['http', 'https'].contains(uri.scheme) && uri.host.isEmpty))
        return t('forms.invalidUrl', defaultValue: 'Invalid URL');
    }
    final failure = await custom?.call(value, values);
    if (failure != null && failure.trim().isEmpty)
      return t('forms.invalidValue', defaultValue: 'Invalid value');
    return failure;
  }
}

abstract interface class FormsProvider {
  FormController create(
    FormValues initial,
    Map<String, ValidationSchema> schema,
  );
}

class ReactiveFormsProvider implements FormsProvider {
  const ReactiveFormsProvider();
  @override
  FormController create(
    FormValues initial,
    Map<String, ValidationSchema> schema,
  ) => FormController(initial, schema);
}

/// Exposes immutable snapshots and discards results for superseded edits.
class FormController extends ChangeNotifier {
  FormController(FormValues initial, Map<String, ValidationSchema> schema)
    : _initial = Map.unmodifiable(initial),
      _values = Map.of(initial),
      _schema = Map.unmodifiable(schema);
  final FormValues _initial;
  final Map<String, ValidationSchema> _schema;
  final FormValues _values;
  final _errors = <String, String>{};
  final _touched = <String>{};
  int _revision = 0;
  bool _submitting = false;
  bool _disposed = false;

  FormValues get values => Map.unmodifiable(_values);
  Map<String, String> get errors => Map.unmodifiable(_errors);
  Set<String> get touched => Set.unmodifiable(_touched);
  bool get dirty => !mapEquals(_initial, _values);
  bool get submitting => _submitting;

  void setValue(String name, Object? value) {
    _revision++;
    _values[name] = value;
    _touched.add(name);
    _errors.remove(name);
    notifyListeners();
  }

  void reset() {
    _revision++;
    _values
      ..clear()
      ..addAll(_initial);
    _errors.clear();
    _touched.clear();
    notifyListeners();
  }

  Future<bool> validate() async {
    final revision = ++_revision;
    final snapshot = values;
    final errors = <String, String>{};
    for (final entry in _schema.entries) {
      final error = await entry.value.validate(
        snapshot[entry.key],
        values: snapshot,
      );
      if (_revision != revision) return false;
      if (error != null) errors[entry.key] = error;
    }
    _errors
      ..clear()
      ..addAll(errors);
    _touched.addAll(_schema.keys);
    notifyListeners();
    return errors.isEmpty && revision == _revision;
  }

  Future<bool> submit(Future<void> Function(FormValues values) save) async {
    if (_submitting) return false;
    _submitting = true;
    notifyListeners();
    try {
      if (!await validate() || _disposed) return false;
      await save(values);
      return true;
    } finally {
      _submitting = false;
      if (!_disposed) notifyListeners();
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _revision++;
    super.dispose();
  }
}
