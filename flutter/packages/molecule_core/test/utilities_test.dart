import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';

void main() {
  test('utilities validate and convert identifiers, preserve delimiters and bound suffixes', () {
    const options = AlphanumericOptions(
      allowDashes: true,
      allowSpaces: true,
      minLength: 3,
      maxLength: 6,
    );
    expect(isAlphanumeric('B-2 4', options), isTrue);
    expect(isAlphanumeric('81', options), isFalse);
    expect(isAlphanumeric('1234567', options), isFalse);
    expect(alphanumeric('1!@-a b_', options), '1-a b');
    expect(toTitleCase('aBC def'), 'Abc Def');
    expect(toCamelCase('Text-area_title '), 'textAreaTitle');
    expect(toKebabCase('textArea_title'), 'text-area-title');
    expect(truncate('abcdef', 5), 'ab...');
    expect(truncate('abcdef', 2), '..');
    expect(isEmail('test+tag@example.org'), isTrue);
    expect(isEmail('test@-example.com'), isFalse);
    expect(isUrl('https://example.org/'), isTrue);
    expect(isUrl('/relative'), isFalse);
    expect(randomString(4, 'a'), 'aaaa');
    expect(
      uuid(),
      matches(
        RegExp(
          r'^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$',
        ),
      ),
    );
    final bytes = Uint8List.fromList([251, 255]);
    expect(uint8ArrayToUrlBase64(bytes), '-_8');
    expect(urlBase64ToUint8Array('-_8'), bytes);
  });
  test('utilities encode repeated query keys and route only unmodified internal links', () async {
    final uri = Uri.parse('https://example.org/'), visited = <String>[];
    final query = toQueryString({
      'q': 'x y',
      'n': [1, 2],
      'empty': null,
    });
    expect(query, '?q=x+y&n=1&n=2');
    expect(parseQueryString('$query&__proto__=x'), {
      'q': 'x y',
      'n': ['1', '2'],
    });
    expect(handleAnchorClick('/home', uri, visited.add), isTrue);
    expect(
      handleAnchorClick('/home', uri, visited.add, modified: true),
      isFalse,
    );
    expect(handleAnchorClick('//other.org', uri, visited.add), isFalse);
    expect(
      await openUrl(
        'java\nscript:alert(1)',
        uri,
        (_, {required newWindow}) async => fail('unsafe launch'),
      ),
      isFalse,
    );
    expect(
      await openUrl('/settings', uri, (target, {required newWindow}) async {
        visited.add(target.toString());
        return newWindow;
      }, newWindow: true),
      isTrue,
    );
    expect(visited, ['/home', 'https://example.org/settings']);
  });
  test(
    'utilities format units, locale decimals, timestamps and request errors',
    () {
      expect(getHumanFileSize(-1536), '-1.5 KB');
      expect(getHumanFileSize(double.nan), '0 B');
      expect(formatNumber(1200.5, 'de-DE'), '1.200,5');
      expect(formatPercent(.125, 1), '12.5%');
      final now = DateTime.utc(2025, 2);
      expect(
        timeAgo(now.subtract(const Duration(minutes: 90)), now: now),
        '2 hours ago',
      );
      expect(
        timeAgo(
          now.subtract(const Duration(days: 7)),
          now: now,
          abbreviate: true,
        ),
        '1w ago',
      );
      expect(timeAgo('invalid', invalidFallback: '?'), '?');
      expect(
        getErrorMessage(
          {'code': 'BAD', 'message': 'other'},
          messages: {'BAD': 'Custom'},
        ),
        'Custom',
      );
      expect(
        getErrorMessage(TimeoutException('timeout')),
        'Request timed out. Please try again.',
      );
      expect(getErrorMessage({'error': 'test'}), 'test');
    },
  );
  testWidgets(
    'utilities debounce trailing calls, throttle leading calls and cap exponential retries',
    (tester) async {
      final calls = <int>[];
      final latest = debounce<int>(calls.add, 20),
          first = throttle<int>(calls.add, 10);
      latest(1);
      latest(2);
      first(3);
      first(4);
      await tester.pump(const Duration(milliseconds: 10));
      first(5);
      await tester.pump(const Duration(milliseconds: 10));
      expect(calls, [3, 5, 2]);
      int attempts = 0;
      expect(
        await retry(
          () async {
            if (++attempts < 4) throw StateError('fail');
            return attempts;
          },
          maxAttempts: 4,
          initialDelay: 10,
          maxDelay: 30,
          wait: (n) async => calls.add(n),
        ),
        4,
      );
      expect(calls, [3, 5, 2, 10, 20, 30]);
    },
  );
  testWidgets('utilities round-trip clipboard through the platform channel', (
    tester,
  ) async {
    final messenger = tester.binding.defaultBinaryMessenger;
    String? text;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') text = call.arguments['text'];
      return {'text': text};
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );
    expect(await copyToClipboard('Copied'), isTrue);
    expect(await readFromClipboard(), 'Copied');
  });
  test('utilities parse identified multiline WebVTT, ignore notes, sort overlaps and reject HTTP failures', () async {
    const data =
        '\uFEFFWEBVTT\r\n\r\n1\n00:01.000 --> 00:02.000\nshort\n\n00:00:01.000 --> 00:03.000 align:left\nlong\nline\n\nNOTE skip\n00:01.000 --> 00:04.000\nskip\n\n00:08.000 --> 00:06.000\nbad';
    final uri = Uri.parse('https://example.org/captions.vtt');
    final cues = await loadWebVtt(uri, (_) async => (status: 200, body: data));
    expect(cues.length, 2);
    expect(activeWebVttText(cues, 1), 'long\nline\nshort');
    expect(activeWebVttText(cues, 2), 'long\nline');
    expect(activeWebVttText(cues, 3), '');
    await expectLater(
      loadWebVtt(uri, (_) async => (status: 404, body: data)),
      throwsStateError,
    );
  });
}
