import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_device/src/clipboard.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('mobile clipboard polls only on request, suppresses duplicates and stops on cancellation', () async {
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    var reads = 0;
    var text = '';
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') {
        text = call.arguments['text'];
        return null;
      }
      if (call.method == 'Clipboard.getData') {
        reads++;
        if (reads == 4) text = '';
        if (reads == 3) throw PlatformException(code: 'denied');
        return {'text': text};
      }
      throw MissingPluginException();
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );
    expect(
      () => MobileClipboard(pollInterval: Duration.zero),
      throwsArgumentError,
    );
    expect(await MobileClipboard().changes.isEmpty, isTrue);
    expect(reads, 0);
    const interval = Duration(milliseconds: 15);
    final cb = MobileClipboard(pollForChanges: true, pollInterval: interval);
    final events = <ClipboardChange>[];
    final errors = <Object>[];
    await cb.writeHtml('<b>Title</b>', fallbackText: 'plain');
    expect(text, '<b>Title</b>');
    final done = Completer<void>();
    late StreamSubscription<ClipboardChange> sub;
    sub = cb.changes.listen((event) {
      events.add(event);
      if (!event.hasContent) done.complete(sub.cancel());
    }, onError: errors.add);
    await done.future.timeout(const Duration(seconds: 3));
    expect(events.length, 2);
    expect(events.first.hasContent, isTrue);
    expect(events.first.types, {'text/plain'});
    expect(errors.single, isA<PlatformException>());
    expect(events.last.hasContent, isFalse);
    expect(events.last.types, isEmpty);
    await Future<void>.delayed(interval * 3);
    expect(reads, 4);
    await cb.clear();
    expect(text, isEmpty);
  });
}
