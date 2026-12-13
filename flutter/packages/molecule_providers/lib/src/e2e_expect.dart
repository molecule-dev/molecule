import 'dart:async';

import '../e2e.dart';
import '../e2e_fixtures.dart';

/// Serialized text expectation sent to the in-page locator runtime (`__molE2E`).
Map<String, Object?> serializeTextMatch(
  Pattern expected, {
  required bool full,
  bool? ignoreCase,
}) {
  if (expected is RegExp) {
    final flags = StringBuffer();
    if (expected.isCaseSensitive == false || ignoreCase == true) {
      flags.write('i');
    }
    if (expected.isMultiLine) flags.write('m');
    if (expected.isDotAll) flags.write('s');
    return {'r': expected.pattern, if (flags.isNotEmpty) 'f': flags.toString()};
  }
  return {
    's': expected.toString(),
    if (full) 'exact': true,
    if (ignoreCase == true) 'i': true,
  };
}

/// Configuration options shared by `expectLocator`, `expectPage`, and `E2EExpectConfig`.
class E2EExpectOptions {
  const E2EExpectOptions({
    this.timeout = const Duration(seconds: 5),
    this.soft = false,
    this.message,
    this.softErrors,
  });

  final Duration timeout;
  final bool soft;
  final String? message;
  final List<Error>? softErrors;

  E2EExpectOptions copyWith({
    Duration? timeout,
    bool? soft,
    String? message,
    List<Error>? softErrors,
  }) => E2EExpectOptions(
    timeout: timeout ?? this.timeout,
    soft: soft ?? this.soft,
    message: message ?? this.message,
    softErrors: softErrors ?? this.softErrors,
  );
}

/// Polling assertion helpers for [E2ELocator] mirroring `@molecule/app-e2e-fixtures-default`'s `expect.ts`.
class E2ELocatorExpect {
  const E2ELocatorExpect(
    this.locator, {
    this.options = const E2EExpectOptions(),
    this.negate = false,
  });

  final E2ELocator locator;
  final E2EExpectOptions options;
  final bool negate;

  E2ELocatorExpect get not =>
      E2ELocatorExpect(locator, options: options, negate: !negate);

  void _record(Error error) {
    if (options.soft && options.softErrors != null) {
      options.softErrors!.add(error);
      return;
    }
    throw error;
  }

  Future<void> _run(
    String matcher,
    Map<String, Object?> args,
    String expected, {
    Duration? timeout,
  }) async {
    final limit = timeout ?? options.timeout;
    final sw = Stopwatch()..start();
    Object? last;
    var delayMs = 100;
    while (true) {
      final Map<String, Object?> res;
      try {
        res = await locator.probe(matcher, args);
      } on E2EStrictModeError catch (err) {
        _record(err);
        return;
      }
      if (res['strict'] == true) {
        _record(
          E2EStrictModeError(
            locator.steps.toString(),
            (res['count'] as num?)?.toInt() ?? 2,
          ),
        );
        return;
      }
      if (res['error'] != null) {
        _record(StateError('expect(locator).$matcher(): ${res['error']}'));
        return;
      }
      last = res['received'];
      final pass = res['pass'] == true;
      if (pass != negate) return;
      if (sw.elapsed >= limit) {
        final heading =
            options.message ??
            'expect(locator).${negate ? 'not.' : ''}$matcher() failed';
        _record(
          StateError(
            '$heading\n'
            'Locator: ${locator.steps}\n'
            'Expected: ${negate ? 'not ' : ''}$expected\n'
            'Received: $last\n'
            'Timeout: ${limit.inMilliseconds}ms',
          ),
        );
        return;
      }
      await Future<void>.delayed(Duration(milliseconds: delayMs));
      delayMs = delayMs * 2 > 500 ? 500 : delayMs * 2;
    }
  }

  Future<void> toBeVisible({Duration? timeout}) =>
      _run('toBeVisible', const {}, 'visible', timeout: timeout);

  Future<void> toBeHidden({Duration? timeout}) =>
      _run('toBeHidden', const {}, 'hidden', timeout: timeout);

  Future<void> toBeAttached({Duration? timeout}) =>
      _run('toBeAttached', const {}, 'attached', timeout: timeout);

  Future<void> toHaveCount(int n, {Duration? timeout}) =>
      _run('toHaveCount', {'n': n}, '$n', timeout: timeout);

  Future<void> toHaveText(
    Pattern expected, {
    bool? ignoreCase,
    bool? useInnerText,
    Duration? timeout,
  }) => _run(
    'toHaveText',
    {
      'expected': serializeTextMatch(
        expected,
        full: true,
        ignoreCase: ignoreCase,
      ),
      if (useInnerText != null) 'useInnerText': useInnerText,
    },
    '$expected',
    timeout: timeout,
  );

  Future<void> toContainText(
    Pattern expected, {
    bool? ignoreCase,
    bool? useInnerText,
    Duration? timeout,
  }) => _run(
    'toContainText',
    {
      'expected': serializeTextMatch(
        expected,
        full: false,
        ignoreCase: ignoreCase,
      ),
      if (useInnerText != null) 'useInnerText': useInnerText,
    },
    'containing $expected',
    timeout: timeout,
  );

  Future<void> toHaveAttribute(
    String name, {
    Pattern? value,
    bool? ignoreCase,
    Duration? timeout,
  }) => _run(
    'toHaveAttribute',
    {
      'name': name,
      if (value != null)
        'expected': serializeTextMatch(
          value,
          full: true,
          ignoreCase: ignoreCase,
        ),
    },
    value != null ? '$name=$value' : 'attribute $name',
    timeout: timeout,
  );

  Future<void> toHaveClass(Pattern expected, {Duration? timeout}) => _run(
    'toHaveClass',
    {'expected': serializeTextMatch(expected, full: true)},
    'class $expected',
    timeout: timeout,
  );

  Future<void> toContainClass(String expected, {Duration? timeout}) => _run(
    'toContainClass',
    {'expected': expected},
    'classes $expected',
    timeout: timeout,
  );

  Future<void> toHaveCSS(String name, Pattern expected, {Duration? timeout}) =>
      _run(
        'toHaveCSS',
        {'name': name, 'expected': serializeTextMatch(expected, full: true)},
        '$name: $expected',
        timeout: timeout,
      );

  Future<void> toHaveValue(Pattern expected, {Duration? timeout}) => _run(
    'toHaveValue',
    {'expected': serializeTextMatch(expected, full: true)},
    'value $expected',
    timeout: timeout,
  );

  Future<void> toHaveValues(List<Pattern> expected, {Duration? timeout}) =>
      _run(
        'toHaveValues',
        {
          'expected': [
            for (final e in expected) serializeTextMatch(e, full: true),
          ],
        },
        'values $expected',
        timeout: timeout,
      );

  Future<void> toHaveId(Pattern expected, {Duration? timeout}) => _run(
    'toHaveId',
    {'expected': serializeTextMatch(expected, full: true)},
    'id $expected',
    timeout: timeout,
  );

  Future<void> toHaveJSProperty(
    String name,
    Object? expected, {
    Duration? timeout,
  }) => _run(
    'toHaveJSProperty',
    {'name': name, 'expected': expected},
    '$name = $expected',
    timeout: timeout,
  );

  Future<void> toBeChecked({bool? checked, Duration? timeout}) => _run(
    'toBeChecked',
    {if (checked != null) 'checked': checked},
    checked == false ? 'unchecked' : 'checked',
    timeout: timeout,
  );

  Future<void> toBeEnabled({Duration? timeout}) =>
      _run('toBeEnabled', const {}, 'enabled', timeout: timeout);

  Future<void> toBeDisabled({Duration? timeout}) =>
      _run('toBeDisabled', const {}, 'disabled', timeout: timeout);

  Future<void> toBeEditable({Duration? timeout}) =>
      _run('toBeEditable', const {}, 'editable', timeout: timeout);

  Future<void> toBeEmpty({Duration? timeout}) =>
      _run('toBeEmpty', const {}, 'empty', timeout: timeout);

  Future<void> toBeFocused({Duration? timeout}) =>
      _run('toBeFocused', const {}, 'focused', timeout: timeout);

  Future<void> toBeInViewport({double? ratio, Duration? timeout}) => _run(
    'toBeInViewport',
    {if (ratio != null) 'ratio': ratio},
    'in viewport',
    timeout: timeout,
  );

  Future<void> toHaveAccessibleName(
    Pattern expected, {
    bool? ignoreCase,
    Duration? timeout,
  }) => _run(
    'toHaveAccessibleName',
    {
      'expected': serializeTextMatch(
        expected,
        full: true,
        ignoreCase: ignoreCase,
      ),
    },
    'accessible name $expected',
    timeout: timeout,
  );

  Future<void> toHaveRole(String expected, {Duration? timeout}) => _run(
    'toHaveRole',
    {'expected': expected},
    'role $expected',
    timeout: timeout,
  );
}

/// Polling assertion helpers for [E2EFixture] (`toHaveTitle`, `toHaveURL`).
class E2EPageExpect {
  const E2EPageExpect(
    this.fixture, {
    this.options = const E2EExpectOptions(),
    this.negate = false,
  });

  final E2EFixture fixture;
  final E2EExpectOptions options;
  final bool negate;

  E2EPageExpect get not =>
      E2EPageExpect(fixture, options: options, negate: !negate);

  void _record(Error error) {
    if (options.soft && options.softErrors != null) {
      options.softErrors!.add(error);
      return;
    }
    throw error;
  }

  Future<void> _poll(
    String matcher,
    Pattern expected,
    Future<String> Function() read,
    bool Function(String value) test, {
    Duration? timeout,
  }) async {
    final limit = timeout ?? options.timeout;
    final sw = Stopwatch()..start();
    var last = '';
    while (true) {
      last = await read();
      if (test(last) != negate) return;
      if (sw.elapsed >= limit) {
        final heading =
            options.message ??
            'expect(page).${negate ? 'not.' : ''}$matcher() failed';
        _record(
          StateError(
            '$heading\n'
            'Page: ${fixture.page.url}\n'
            'Expected: ${negate ? 'not ' : ''}$expected\n'
            'Received: $last\n'
            'Timeout: ${limit.inMilliseconds}ms',
          ),
        );
        return;
      }
      await Future<void>.delayed(const Duration(milliseconds: 100));
    }
  }

  Future<void> toHaveTitle(Pattern expected, {Duration? timeout}) =>
      _poll('toHaveTitle', expected, fixture.title, (actual) {
        if (expected is RegExp) return expected.hasMatch(actual);
        return actual.replaceAll(RegExp(r'\s+'), ' ').trim() ==
            expected.toString().replaceAll(RegExp(r'\s+'), ' ').trim();
      }, timeout: timeout);

  Future<void> toHaveURL(
    Pattern expected, {
    Duration? timeout,
  }) => _poll('toHaveURL', expected, fixture.currentUrl, (current) {
    if (expected is RegExp) return expected.hasMatch(current);
    final target = expected.toString();
    if (RegExp(r'^[a-z]+:', caseSensitive: false).hasMatch(target)) {
      return current == target ||
          current.replaceFirst(RegExp(r'/$'), '') ==
              target.replaceFirst(RegExp(r'/$'), '');
    }
    final uri = Uri.tryParse(current);
    if (uri == null) return current == target;
    final pathWithQuery =
        '${uri.path}${uri.hasQuery ? '?${uri.query}' : ''}${uri.hasFragment ? '#${uri.fragment}' : ''}';
    return pathWithQuery == target ||
        uri.path == target ||
        uri.path.replaceFirst(RegExp(r'/$'), '') ==
            target.replaceFirst(RegExp(r'/$'), '');
  }, timeout: timeout);
}

/// Top-level factory creating locator assertions.
E2ELocatorExpect expectLocator(
  E2ELocator locator, {
  E2EExpectOptions options = const E2EExpectOptions(),
}) => E2ELocatorExpect(locator, options: options);

/// Top-level factory creating page assertions.
E2EPageExpect expectPage(
  E2EFixture fixture, {
  E2EExpectOptions options = const E2EExpectOptions(),
}) => E2EPageExpect(fixture, options: options);
