import 'dart:async';
import 'dart:collection';

import 'package:flutter/widgets.dart';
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
    this.messages = const {},
  });
  final bool required, email, url;
  final num? min, max;
  final int? minLength, maxLength;
  final RegExp? pattern;
  final Map<String, String> messages;
  final ValidationRule? custom;

  Future<String?> validate(
    Object? value, {
    FormValues values = const {},
  }) async {
    String message(
      String key, {
      required String defaultValue,
      Map<String, Object?> values = const {},
    }) {
      final override = messages[key.substring('forms.'.length)];
      if (override != null && override.trim().isNotEmpty) return override;
      final translated = t(key, values: values, defaultValue: defaultValue);
      return translated.trim().isEmpty ? defaultValue : translated;
    }

    if (value == null ||
        value == '' ||
        required && value is List && value.isEmpty) {
      return required
          ? message('forms.required', defaultValue: 'This field is required')
          : null;
    }
    if (value is num) {
      if (min != null && value < min!)
        return message(
          'forms.min',
          values: {'min': min},
          defaultValue: 'Value must be at least $min',
        );
      if (max != null && value > max!)
        return message(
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
      return message(
        'forms.minLength',
        values: {'minLength': minLength},
        defaultValue: 'Must be at least $minLength characters',
      );
    if (maxLength != null && length > maxLength!)
      return message(
        'forms.maxLength',
        values: {'maxLength': maxLength},
        defaultValue: 'Must be at most $maxLength characters',
      );
    if (value is String) {
      if (pattern != null && !pattern!.hasMatch(value))
        return message('forms.invalidFormat', defaultValue: 'Invalid format');
      if (email && !RegExp(r'^[^\s@]+@[^\s@]+\.[^\s@]+$').hasMatch(value))
        return message(
          'forms.invalidEmail',
          defaultValue: 'Invalid email address',
        );
    }
    if (url) {
      final uri = Uri.tryParse(value.toString());
      if (uri == null ||
          !uri.hasScheme ||
          (['http', 'https'].contains(uri.scheme) && uri.host.isEmpty))
        return message('forms.invalidUrl', defaultValue: 'Invalid URL');
    }
    final failure = await custom?.call(value, values);
    if (failure != null && failure.trim().isEmpty)
      return message('forms.invalidValue', defaultValue: 'Invalid value');
    return failure;
  }
}

enum ValidationMode { onSubmit, onChange, onBlur, all }

typedef FormValidation = FutureOr<Map<String, String>> Function(FormValues);

class FormOptions {
  const FormOptions({
    this.mode = ValidationMode.onSubmit,
    this.revalidateMode,
    this.focusOnError = true,
    this.validate,
  });
  final ValidationMode mode;
  final ValidationMode? revalidateMode;
  final bool focusOnError;
  final FormValidation? validate;
}

typedef FieldState = ({
  Object? value,
  String? error,
  bool touched,
  bool dirty,
  bool valid,
  bool validating,
});
typedef FormSnapshot = ({
  FormValues values,
  Map<String, String> errors,
  Set<String> touched,
  bool valid,
  bool dirty,
  bool submitting,
  Object? submitError,
  int submitCount,
});

Object? snapshotFormValue(Object? input) {
  final seen = HashMap<Object, Object>.identity();
  Object? copy(Object? value) {
    if (value == null) return null;
    if (seen.containsKey(value)) return seen[value];
    if (value is Map) {
      final Map target = value is Map<String, Object?>
          ? <String, Object?>{}
          : <Object?, Object?>{};
      final result = target is Map<String, Object?>
          ? UnmodifiableMapView<String, Object?>(target)
          : UnmodifiableMapView(target);
      seen[value] = result;
      for (final key in value.keys) {
        target[key] = copy(value[key]);
      }
      return result;
    }
    if (value is List) {
      final target = <Object?>[];
      final result = UnmodifiableListView(target);
      seen[value] = result;
      target.addAll(value.map(copy));
      return result;
    }
    return value;
  }

  return copy(input);
}

FormValues _copy(FormValues input) => snapshotFormValue(input) as FormValues;
bool formValuesEqual(Object? left, Object? right) {
  final visited = HashMap<Object, Set<Object>>.identity();
  bool equal(Object? a, Object? b) {
    if (identical(a, b)) return true;
    if (a == null || b == null) return false;
    if (a is! Map && a is! List) return a == b;
    if (!visited.putIfAbsent(a, () => HashSet<Object>.identity()).add(b))
      return true;
    if (a is Map && b is Map)
      return a.length == b.length &&
          a.keys.every((k) => b.containsKey(k) && equal(a[k], b[k]));
    if (a is List && b is List)
      return a.length == b.length &&
          a.asMap().keys.every((i) => equal(a[i], b[i]));
    return false;
  }

  return equal(left, right);
}

FormValues _mergeDirty(
  FormValues live,
  FormValues previous,
  FormValues incoming,
) {
  final seen = HashSet<Object>.identity();
  FormValues merge(FormValues current, FormValues old, FormValues fresh) {
    if (!seen.add(current)) return current;
    final result = {...fresh};
    for (final key in {...old.keys, ...current.keys}) {
      final a = current[key], b = old[key], c = fresh[key];
      if (current.containsKey(key) == old.containsKey(key) &&
          formValuesEqual(a, b))
        continue;
      if (!current.containsKey(key)) {
        result.remove(key);
        continue;
      }
      result[key] = a is FormValues && b is FormValues && c is FormValues
          ? merge(a, b, c)
          : a;
    }
    seen.remove(current);
    return result;
  }

  return merge(live, previous, incoming);
}

abstract interface class FormsProvider {
  FormController create(
    FormValues initial,
    Map<String, ValidationSchema> schema, {
    FormOptions options,
  });
}

class ReactiveFormsProvider implements FormsProvider {
  const ReactiveFormsProvider();
  @override
  FormController create(
    FormValues initial,
    Map<String, ValidationSchema> schema, {
    FormOptions options = const FormOptions(),
  }) => FormController(initial, schema, options: options);
}

class FieldRegistration {
  FieldRegistration._(
    this.name,
    this._form,
    this.transform,
    this.dependencies,
    this.focus,
  );
  final String name;
  final FormController _form;
  final Object? Function(Object?)? transform;
  final List<String> dependencies;
  final FocusNode? focus;
  Object? get value => _form.getValue(name);
  void onChange(Object? value) => _form.setValue(
    name,
    transform == null ? value : transform!(value),
    shouldValidate: _form._matches(ValidationMode.onChange),
  );
  void onBlur() {
    _form._touched.add(name);
    _form._notify();
    if (_form._matches(ValidationMode.onBlur))
      unawaited(_form.validateField(name));
  }
}

class FormController extends ChangeNotifier {
  FormController(
    FormValues initial,
    Map<String, ValidationSchema> schema, {
    this.options = const FormOptions(),
  }) : _original = _copy(initial),
       _initial = _copy(initial),
       _values = Map.of(_copy(initial)),
       _schema = Map.of(schema);
  final FormOptions options;
  final FormValues _original;
  FormValues _initial;
  final FormValues _values;
  final Map<String, ValidationSchema> _schema;
  final _registered = <String, FieldRegistration>{};
  final _errors = <String, String>{};
  final _touched = <String>{};
  final _validating = <String, Object>{};
  int _revision = 0, _submitCount = 0, _replacement = 0;
  Object? _submitError;
  bool _submitting = false, _disposed = false;
  FormValues get values => Map.unmodifiable(_values);
  Map<String, String> get errors => Map.unmodifiable(_errors);
  Set<String> get touched => Set.unmodifiable(_touched);
  bool get dirty => !formValuesEqual(_initial, _values);
  bool get submitting => _submitting;
  int get submitCount => _submitCount;
  Object? get submitError => _submitError;
  FormSnapshot get state => (
    values: values,
    errors: errors,
    touched: touched,
    dirty: dirty,
    valid: _errors.isEmpty,
    submitting: submitting,
    submitCount: submitCount,
    submitError: submitError,
  );
  VoidCallback subscribe(ValueChanged<FormSnapshot> listener) {
    void update() => listener(state);
    addListener(update);
    return () => removeListener(update);
  }

  void _notify() {
    if (!_disposed) notifyListeners();
  }

  void _changed() {
    _revision++;
    _validating.clear();
  }

  bool _matches(ValidationMode mode) {
    final active = _submitCount > 0
        ? options.revalidateMode ?? options.mode
        : options.mode;
    return active == ValidationMode.all || active == mode;
  }

  FieldRegistration register(
    String name, {
    ValidationSchema? schema,
    Object? defaultValue,
    Object? Function(Object?)? transform,
    List<String> dependencies = const [],
    FocusNode? focus,
  }) {
    if (schema != null) _schema[name] = schema;
    if (!_values.containsKey(name) && defaultValue != null) {
      _values[name] = snapshotFormValue(defaultValue);
      _initial = _copy({..._initial, name: defaultValue});
    }
    _changed();
    return _registered[name] = FieldRegistration._(
      name,
      this,
      transform,
      List.unmodifiable(dependencies),
      focus,
    );
  }

  void unregister(String name) {
    _changed();
    _registered.remove(name);
    _schema.remove(name);
    _values.remove(name);
    _errors.remove(name);
    _touched.remove(name);
    _notify();
  }

  void setFocus(String name) => _registered[name]?.focus?.requestFocus();
  Object? getValue(String name) => _values[name];
  String? getError(String name) => _errors[name];
  FieldState field(String name) => (
    value: _values[name],
    error: _errors[name],
    touched: _touched.contains(name),
    dirty: !formValuesEqual(_values[name], _initial[name]),
    valid: !_errors.containsKey(name),
    validating: _validating.containsKey(name),
  );
  void setError(String name, String? error) {
    _validating.remove(name);
    if (error == null) {
      _errors.remove(name);
    } else {
      _errors[name] = error;
    }
    _notify();
  }

  void clearError(String name) => setError(name, null);
  void clearErrors() {
    _validating.clear();
    _errors.clear();
    _notify();
  }

  void setValue(
    String name,
    Object? value, {
    bool shouldTouch = true,
    bool shouldDirty = true,
    bool shouldValidate = false,
  }) {
    _changed();
    _values[name] = snapshotFormValue(value);
    if (!shouldDirty) _initial = _copy({..._initial, name: value});
    if (shouldTouch) _touched.add(name);
    _errors.remove(name);
    _notify();
    if (shouldValidate) {
      unawaited(validateField(name));
      for (final field in _registered.values.toList()) {
        if (field.dependencies.contains(name))
          unawaited(validateField(field.name));
      }
    }
  }

  void setValues(FormValues patch, {bool shouldValidate = false}) {
    _changed();
    _values.addAll(_copy(patch));
    for (final key in patch.keys) {
      _errors.remove(key);
    }
    _notify();
    if (shouldValidate) unawaited(validate());
  }

  void reset([FormValues? patch]) {
    _replacement++;
    _changed();
    if (patch != null) _initial = _copy({..._initial, ...patch});
    _values
      ..clear()
      ..addAll(_initial);
    _errors.clear();
    _touched.clear();
    _submitCount = 0;
    _submitError = null;
    _notify();
  }

  void updateValues(
    FormValues next, {
    bool keepOmittedValues = false,
    bool keepDirtyValues = false,
  }) {
    var fresh = _copy({...keepOmittedValues ? _initial : _original, ...next});
    final switched = _initial['id'] != null && _initial['id'] != fresh['id'];
    if (switched) {
      fresh = _copy({..._original, ...next});
      _submitError = null;
    }
    if (formValuesEqual(fresh, _initial)) return;
    final replacement = keepDirtyValues && !switched
        ? _copy(_mergeDirty(_values, _initial, fresh))
        : fresh;
    if (!keepDirtyValues || switched) _replacement++;
    _changed();
    if (keepOmittedValues && !switched) {
      for (final name in {..._values.keys, ...replacement.keys}) {
        if (!formValuesEqual(_values[name], replacement[name])) {
          _errors.remove(name);
          _touched.remove(name);
        }
      }
    } else {
      _errors.clear();
      _touched.clear();
    }
    _initial = fresh;
    _values
      ..clear()
      ..addAll(replacement);
    _notify();
  }

  Future<bool> validateField(String name) => _validate({name}, false);
  Future<bool> validate() =>
      _validate({..._values.keys, ..._schema.keys, ..._errors.keys}, true);
  Future<bool> _validate(Set<String> names, bool all) async {
    final revision = _revision, token = Object(), snapshot = values;
    for (final name in names) {
      _validating[name] = token;
    }
    _notify();
    bool current() =>
        !_disposed &&
        revision == _revision &&
        names.every((n) => identical(_validating[n], token));
    try {
      final failures = <String, String>{};
      for (final name in names) {
        final schema = _schema[name];
        if (schema == null) continue;
        final failure = await schema.validate(snapshot[name], values: snapshot);
        if (!current()) return false;
        if (failure != null) failures[name] = failure;
      }
      if (options.validate != null) {
        final custom = await options.validate!(snapshot);
        for (final entry in custom.entries) {
          if (all || names.contains(entry.key))
            failures[entry.key] = entry.value;
        }
      }
      if (!current()) return false;
      if (all) {
        _errors.clear();
        _touched.addAll(names);
      } else {
        for (final name in names) {
          _errors.remove(name);
        }
      }
      _errors.addAll(failures);
      return failures.isEmpty;
    } finally {
      _validating.removeWhere((_, owner) => identical(owner, token));
      _notify();
    }
  }

  Future<bool> submit(
    FutureOr<void> Function(FormValues values) save, {
    ValueChanged<Map<String, String>>? onError,
  }) async {
    if (_submitting || _disposed) return false;
    _submitting = true;
    _submitError = null;
    _submitCount++;
    final revision = _revision, replacement = _replacement;
    _notify();
    try {
      final valid = await validate();
      if (_disposed || revision != _revision) return false;
      if (!valid || _errors.isNotEmpty) {
        if (options.focusOnError && _errors.isNotEmpty)
          setFocus(_errors.keys.first);
        onError?.call(errors);
        return false;
      }
      await save(values);
      return true;
    } catch (error) {
      if (!_disposed && replacement == _replacement) _submitError = error;
      rethrow;
    } finally {
      _submitting = false;
      _notify();
    }
  }

  @override
  void dispose() {
    _disposed = true;
    _changed();
    super.dispose();
  }
}
