import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_device/src/clipboard.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('Clipboard falls back to plain text, honors preferred types and leaves text intact on unsupported image writes', () async {
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    String? stored;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      switch (call.method) {
        case 'Clipboard.setData':
          stored = call.arguments['text'];
          return null;
        case 'Clipboard.getData':
          return {'text': stored};
        case 'Clipboard.hasStrings':
          return {'value': stored?.isNotEmpty == true};
        default:
          throw MissingPluginException();
      }
    });
    addTearDown(
      () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
    );
    final cb = SystemClipboard();
    expect(cb.capabilities.canReadImage, isFalse);
    await cb.writeHtml('<b>Résumé</b>');
    expect(await cb.readText(), 'Résumé');
    expect(await cb.readHtml(), isNull);
    expect(await cb.getAvailableTypes(), {'text/plain'});
    await cb.writeHtml('<div>text</div>', fallbackText: 'replacement');
    expect(stored, 'replacement');
    await expectLater(
      Future.sync(() => cb.writeImage(Uint8List(2))),
      throwsUnsupportedError,
    );
    expect(await cb.readText(), 'replacement');
    await cb.clear();
    expect(await cb.hasContent(), isFalse);
  });
  test('Clipboard preserves the image MIME type and data URL bytes separately from fallback text', () {
    final content = ClipboardContent(
      text: 'image caption',
      image: Uint8List.fromList([0, 31, 255]),
      imageType: 'image/jpeg',
    );
    expect(content.imageUri!.data!.mimeType, 'image/jpeg');
    expect(content.imageUri!.data!.contentAsBytes(), [0, 31, 255]);
    expect(content.plain, 'image caption');
  });
}
