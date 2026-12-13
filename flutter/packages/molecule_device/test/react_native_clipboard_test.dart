import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart';

class _FakeRnClipboard implements ReactNativeClipboardBridge {
  _FakeRnClipboard({
    this.supportsImageRead = true,
    this.supportsImageWrite = true,
  });

  String text = '';
  String? image;
  bool throwOnRead = false;

  @override
  final bool supportsImageRead;
  @override
  final bool supportsImageWrite;

  @override
  Future<String> getString() async {
    if (throwOnRead) throw StateError('clipboard busy');
    return text;
  }

  @override
  void setString(String value) {
    text = value;
  }

  @override
  Future<bool> hasString() async => text.isNotEmpty;

  @override
  Future<String?> getImage() async => image;

  @override
  void setImage(String value) {
    image = value;
  }

  @override
  Future<bool> hasImage() async => image != null && image!.isNotEmpty;
}

void main() {
  tearDown(reset);

  test('ReactNativeClipboard writes and reads text, HTML fallback, images, capabilities, and available types', () async {
    final bridge = _FakeRnClipboard();
    final cb = ReactNativeClipboard(bridge);
    bond(clipboardBond, cb);

    expect(cb.capabilities.supported, isTrue);
    expect(cb.capabilities.canRead, isTrue);
    expect(cb.capabilities.canWrite, isTrue);
    expect(cb.capabilities.canReadImage, isTrue);
    expect(cb.capabilities.canWriteImage, isTrue);
    expect(cb.capabilities.canReadHtml, isFalse);

    // Text write/read/hasContent/clear
    await cb.writeText('hello rn');
    expect(await cb.readText(), 'hello rn');
    expect((await cb.read()).text, 'hello rn');
    expect(await cb.hasContent(), isTrue);
    expect(await cb.getAvailableTypes(), {'text/plain'});

    // HTML writes raw HTML string; readHtml always returns null
    await cb.writeHtml('<b>bold</b>');
    expect(bridge.text, '<b>bold</b>');
    expect(await cb.readHtml(), isNull);

    // URL & raw string content fallback
    await cb.write(ClipboardContent(url: Uri.parse('https://molecule.dev')));
    expect(bridge.text, 'https://molecule.dev');
    await cb.write(
      const ClipboardContent(
        data: ClipboardRawData(type: 'text/plain', value: 'raw-rn'),
      ),
    );
    expect(bridge.text, 'raw-rn');

    // Image write & read (data URL + raw base64)
    final png = Uint8List.fromList([137, 80, 78, 71]);
    await cb.writeImage(png);
    expect(await cb.getAvailableTypes(), {'text/plain', 'image/png'});
    final readUri = await cb.readImage();
    expect(readUri!.data!.contentAsBytes(), png);

    bridge.image = base64Encode([1, 2, 3]);
    expect((await cb.readImage())!.data!.contentAsBytes(), [1, 2, 3]);

    await cb.clear();
    expect(await cb.hasContent(), isFalse);

    // Without image support
    final textOnlyBridge = _FakeRnClipboard(
      supportsImageRead: false,
      supportsImageWrite: false,
    );
    final textOnly = ReactNativeClipboard(textOnlyBridge);
    expect(textOnly.capabilities.canReadImage, isFalse);
    expect(textOnly.capabilities.canWriteImage, isFalse);
    await textOnly.writeImage(png);
    expect(textOnlyBridge.image, isNull);
    expect(await textOnly.readImage(), isNull);
  });

  test('ReactNativeClipboard onChange supports disabled mode, polling change detection, error tolerance, and cleanup', () async {
    final bridge = _FakeRnClipboard();

    // Disabled polling returns a no-op unsubscribe
    final noPoll = ReactNativeClipboard(bridge);
    final noopUnsub = noPoll.onChange((_) => fail('should not fire'));
    noopUnsub();

    // Enabled polling detects changes and recovers from transient read failures
    final polling = ReactNativeClipboard(
      bridge,
      config: const ReactNativeClipboardConfig(
        pollForChanges: true,
        pollInterval: Duration(milliseconds: 15),
      ),
    );
    addTearDown(polling.dispose);

    final events = <ClipboardChangeEvent>[];
    final stop = polling.onChange(events.add);

    bridge.text = 'first';
    await Future<void>.delayed(const Duration(milliseconds: 45));
    bridge.throwOnRead = true;
    await Future<void>.delayed(const Duration(milliseconds: 35));
    bridge.throwOnRead = false;
    bridge.text = '';
    await Future<void>.delayed(const Duration(milliseconds: 45));
    stop();
    bridge.text = 'after stop';
    await Future<void>.delayed(const Duration(milliseconds: 40));

    expect(events, hasLength(2));
    expect(events.first.hasContent, isTrue);
    expect(events.first.types, {'text/plain'});
    expect(events.last.hasContent, isFalse);
    expect(events.last.types, isEmpty);
  });
}
