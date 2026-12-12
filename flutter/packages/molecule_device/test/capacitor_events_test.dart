import 'dart:ui';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_device/molecule_device.dart';

import 'capacitor_test.dart' show Proxy, pair;

class Events extends Proxy implements CapacitorEvents {
  final listeners = <String, void Function(Map<String, Object?>)>{};
  bool fail = false;
  @override
  Future<RemovePluginListener> listen(
    String name,
    void Function(Map<String, Object?>) receive,
  ) async {
    if (fail && name == 'keyboardWillHide') throw StateError('unavailable');
    listeners[name] = receive;
    return () async {
      listeners.remove(name);
    };
  }
}

void main() {
  test('Capacitor keyboard follows listener changes and releases both handles on teardown', () async {
    final plugin = Events();
    final kb = await CapacitorKeyboard.open(
      plugin,
      platform: 'ios',
      screenHeight: () => 720,
    );
    expect(kb.capabilities.canControlAccessoryBar, isTrue);
    final events = <double>[];
    final unsub = kb.onHeightChange(events.add);
    var hides = 0, shows = 0;
    kb.onShow((_) => shows++);
    kb.onHide(() => hides++);
    plugin.listeners['keyboardWillShow']!({'keyboardHeight': 221});
    expect(kb.state, (height: 221.0, screenHeight: 720.0, isVisible: true));
    plugin.listeners['keyboardWillHide']!({});
    expect(events, [221, 0]);
    unsub();
    await kb.toggle();
    expect(kb.state.isVisible, isTrue);
    plugin.listeners['keyboardWillShow']!({'keyboardHeight': 320});
    expect(shows, 2);
    expect(hides, 1);
    expect(events, [221, 0]);
    await kb.toggle();
    expect(kb.state.isVisible, isFalse);
    await kb.setStyle(Brightness.dark);
    await kb.setScroll(false);
    await kb.setAccessoryBar(false);
    await kb.setResizeMode(KeyboardResizeMode.body);
    expect(plugin.calls.map(pair), [
      ['show', null],
      ['hide', null],
      [
        'setStyle',
        {'style': 'DARK'},
      ],
      [
        'setScroll',
        {'isDisabled': true},
      ],
      [
        'setAccessoryBarVisible',
        {'isVisible': false},
      ],
      [
        'setResizeMode',
        {'mode': 'body'},
      ],
    ]);
    expect(kb.resizeMode, KeyboardResizeMode.body);
    expect(kb.accessoryVisible, isFalse);
    await kb.close();
    await kb.close();
    expect(plugin.listeners, isEmpty);
    plugin.fail = true;
    await expectLater(
      CapacitorKeyboard.open(
        plugin,
        platform: 'android',
        screenHeight: () => 720,
      ),
      throwsStateError,
    );
    expect(plugin.listeners, isEmpty);
  });
  test('Capacitor share preserves file paths, activity type, cancellation and browser limits', () async {
    final plugin = Proxy()
      ..handler = (method, _) =>
          method == 'canShare' ? {'value': true} : {'activityType': 'Mail'};
    final share = await CapacitorShare.open(plugin);
    expect(share.canShareContent(const ShareOptions(title: 'Hello')), isTrue);
    final result = await share.shareFiles(
      const [ShareFile('file:///one'), ShareFile('file:///two')],
      text: 'Body',
      dialogTitle: 'Send',
    );
    expect(result.completed, isTrue);
    expect(result.activityType, 'Mail');
    expect(plugin.calls.last.$2, {
      'files': ['file:///one', 'file:///two'],
      'text': 'Body',
      'dialogTitle': 'Send',
    });
    plugin.handler = (_, _) => throw StateError('cancelled');
    final dismissed = await share.shareText('Invite');
    expect(dismissed.completed, isFalse);
    expect(dismissed.error, isNull);
    plugin.handler = (_, _) => throw StateError('offline');
    expect((await share.shareText('Invite')).error, contains('offline'));
    final data = <Map<String, Object?>>[];
    final web = await CapacitorShare.open(
      null,
      webShare: (args) async => data.add(args),
    );
    expect(web.capabilities.fileSharing, isFalse);
    expect((await web.shareFiles(const [ShareFile('/x')])).completed, isFalse);
    await web.shareUrl(Uri.parse('https://example.com/'));
    expect(data, [
      {'url': 'https://example.com/'},
    ]);
    expect((await CapacitorShare.open(null)).canShare, isFalse);
  });
}
