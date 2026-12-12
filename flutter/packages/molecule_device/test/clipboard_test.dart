import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/src/clipboard.dart';

class _ThrowingClipboard extends ClipboardProvider {
  @override
  ClipboardCapabilities get capabilities => const ClipboardCapabilities(
    canRead: true,
    canWrite: true,
    availableTypes: {'text/plain'},
  );
  @override
  Future<void> write(ClipboardContent content, {WriteOptions? options}) async =>
      throw StateError('write blocked');
  @override
  Future<ClipboardContent> read({Set<String>? preferredTypes}) async =>
      throw StateError('read blocked');
  @override
  Future<Set<String>> getAvailableTypes() async => const {};
}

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

  test('Clipboard supports ClipboardRawData, WriteOptions, onChange, copyTextWithFallback, and isTextInClipboard', () async {
    final messenger =
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
    String? stored;
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      switch (call.method) {
        case 'Clipboard.setData':
          stored = call.arguments['text'] as String?;
          return null;
        case 'Clipboard.getData':
          return {'text': stored};
        case 'Clipboard.hasStrings':
          return {'value': stored?.isNotEmpty == true};
        default:
          throw MissingPluginException();
      }
    });
    addTearDown(() {
      reset();
      messenger.setMockMethodCallHandler(SystemChannels.platform, null);
    });

    final cb = SystemClipboard();
    expect(cb.capabilities.availableTypes, {'text/plain'});
    final unsub = cb.onChange((_) {});
    unsub();

    // ClipboardRawData & WriteOptions
    const rawContent = ClipboardContent(
      data: ClipboardRawData(type: 'text/plain', value: 'raw-payload'),
    );
    expect(rawContent.hasContent, isTrue);
    await cb.write(
      rawContent,
      options: const WriteOptions(label: 'snippet', showConfirmation: true),
    );
    expect(await cb.readText(), 'raw-payload');

    // copyTextWithFallback & isTextInClipboard via bond
    expect(await isTextInClipboard('raw-payload'), isFalse);
    bond(clipboardBond, cb);
    expect(await isTextInClipboard('raw-payload'), isTrue);
    expect(await isTextInClipboard('different'), isFalse);
    expect(await copyTextWithFallback('copied-via-bond'), isTrue);
    expect(await isTextInClipboard('copied-via-bond'), isTrue);

    // Fallback path when provider throws; never throws even if fallback throws
    final failing = _ThrowingClipboard();
    String? fallbackReceived;
    expect(
      await copyTextWithFallback(
        'fallback-text',
        provider: failing,
        fallback: (t) {
          fallbackReceived = t;
          return true;
        },
      ),
      isTrue,
    );
    expect(fallbackReceived, 'fallback-text');
    expect(
      await copyTextWithFallback(
        'fail-all',
        provider: failing,
        fallback: (_) => throw StateError('fallback failed'),
      ),
      isFalse,
    );
    expect(await isTextInClipboard('anything', provider: failing), isFalse);
  });
}
