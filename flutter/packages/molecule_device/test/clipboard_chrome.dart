import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_device/src/clipboard.dart';
import 'package:molecule_device/web_clipboard.dart';
import 'package:web/web.dart' as web;

void main() {
  test('Browser clipboard encodes and decodes real multi-format ClipboardItems without changing the user clipboard', () async {
    var items = <web.ClipboardItem>[].toJS;
    final api = JSObject();
    api['write'] = ((JSArray<web.ClipboardItem> incoming) {
      items = incoming;
      return Future<JSAny?>.value(null).toJS;
    }).toJS;
    api['read'] = (() => Future.value(items).toJS).toJS;
    final cb = WebClipboard(
      clipboard: api as web.Clipboard,
      legacyCopyFallback: false,
    );
    expect(cb.capabilities.canWriteImage, isTrue);
    await cb.write(
      ClipboardContent(
        html: '<b>hello</b>',
        image: Uint8List.fromList([0, 1, 2]),
      ),
    );
    expect(await cb.getAvailableTypes(), {
      'text/plain',
      'text/html',
      'image/png',
    });
    expect((await cb.read()).text, 'hello');
    expect(await cb.readHtml(), '<b>hello</b>');
    expect((await cb.readImage())!.data!.contentAsBytes(), [0, 1, 2]);
    expect((await cb.read(preferredTypes: {'text/html'})).image, isNull);
  });

  test('Browser clipboard supports writeText/readText, legacy execCommand fallback with focus restore and cleanup, error guards, writeHtml, and copyTextWithFallback', () async {
    // 1. Async writeText / readText + clear / hasContent + writeHtml + WriteOptions + ClipboardRawData
    var plainStore = '';
    var items = <web.ClipboardItem>[].toJS;
    var failReadText = false;
    final api = JSObject();
    api['writeText'] = ((JSString text) {
      plainStore = text.toDart;
      items = <web.ClipboardItem>[].toJS;
      return Future<JSAny?>.value(null).toJS;
    }).toJS;
    api['readText'] = (() {
      if (failReadText) {
        return Future<JSString>.error(StateError('read denied')).toJS;
      }
      return Future<JSString>.value(plainStore.toJS).toJS;
    }).toJS;
    api['write'] = ((JSArray<web.ClipboardItem> incoming) {
      items = incoming;
      return Future<JSAny?>.value(null).toJS;
    }).toJS;
    api['read'] = (() => Future.value(items).toJS).toJS;

    final cb = WebClipboard(clipboard: api as web.Clipboard);
    await cb.writeText('hello chrome');
    expect(await cb.readText(), 'hello chrome');
    expect(await cb.hasContent(), isTrue);
    expect(await isTextInClipboard('hello chrome', provider: cb), isTrue);

    await cb.clear();
    expect(await cb.hasContent(), isFalse);

    await cb.writeHtml('<em>rich</em>', fallbackText: 'rich');
    expect(await cb.readHtml(), '<em>rich</em>');

    await cb.write(
      ClipboardContent(
        text: 'labeled',
        data: ClipboardRawData(
          type: 'application/x-test',
          value: Uint8List.fromList([9, 8, 7]),
        ),
      ),
      options: const WriteOptions(label: 'custom', showConfirmation: true),
    );
    final readBack = await cb.read();
    expect(readBack.text, 'labeled');
    expect(readBack.data?.type, 'application/x-test');
    expect(readBack.data?.value, [9, 8, 7]);

    // Invalid imageType rejected
    await expectLater(
      cb.write(
        ClipboardContent(
          image: Uint8List.fromList([1, 2]),
          imageType: 'text/plain',
        ),
      ),
      throwsArgumentError,
    );

    // read() catches readText() failure and returns empty ClipboardContent
    items = <web.ClipboardItem>[].toJS;
    failReadText = true;
    final empty = await cb.read();
    expect(empty.hasContent, isFalse);
    failReadText = false;

    // 2. readText throws UnsupportedError when unavailable; legacyCopyFallback: false rethrows
    final noReadApi = JSObject();
    noReadApi['writeText'] = ((JSString _) => Future<JSAny?>.error(
      StateError('denied'),
    ).toJS).toJS;
    final strict = WebClipboard(
      clipboard: noReadApi as web.Clipboard,
      legacyCopyFallback: false,
    );
    await expectLater(strict.readText(), throwsUnsupportedError);
    await expectLater(strict.writeText('fail'), throwsA(anything));
    expect(await copyTextWithFallback('nope', provider: strict), isFalse);

    // 3. Legacy execCommand fallback restores focus and cleans up off-screen textarea
    final input = web.HTMLInputElement();
    web.document.body!.append(input);
    addTearDown(() => input.remove());
    input.focus();
    final beforeTextareas = web.document.querySelectorAll('textarea').length;

    final fallbackCb = WebClipboard(
      clipboard: noReadApi,
      legacyCopyFallback: true,
    );
    // In headless Chromium execCommand('copy') may return true or false,
    // either way textarea must be cleaned up and previous focus restored.
    final result = await copyTextWithFallback(
      'legacy copy',
      provider: fallbackCb,
    );
    expect(result, isA<bool>());
    expect(web.document.querySelectorAll('textarea').length, beforeTextareas);
    expect(web.document.activeElement, input);
  });
}
