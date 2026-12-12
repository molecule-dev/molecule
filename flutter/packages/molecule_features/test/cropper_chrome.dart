import 'dart:js_interop';
import 'dart:ui' show Rect;

import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/src/crop.dart';
import 'package:molecule_features/web_cropper.dart';
import 'package:web/web.dart' as web;

void main() {
  setUpAll(() async {
    const origin = String.fromEnvironment('CROP_ORIGIN');
    final script = web.HTMLScriptElement()..src = '$origin/crop.js';
    final styles = web.HTMLLinkElement()
      ..rel = 'stylesheet'
      ..href = '$origin/crop.css';
    final loaded = Future.wait([script.onLoad.first, styles.onLoad.first]);
    web.document.head!
      ..appendChild(styles)
      ..appendChild(script);
    await loaded.timeout(const Duration(seconds: 10));
  });
  late web.HTMLDivElement host;
  setUp(() {
    host = web.HTMLDivElement()
      ..style.width = '400px'
      ..style.height = '200px';
    web.document.body!.appendChild(host);
    bond(browserCropBond, const CropperJs());
  });
  tearDown(() {
    host.remove();
    reset();
  });
  test('Cropper.js selects real source pixels, bounds exports and tears down its DOM', () async {
    final src = web.HTMLCanvasElement()
      ..width = 400
      ..height = 200;
    final context = src.getContext('2d') as web.CanvasRenderingContext2D;
    context.fillStyle = 'red'.toJS;
    context.fillRect(0, 0, 200, 200);
    context.fillStyle = 'blue'.toJS;
    context.fillRect(200, 0, 200, 200);
    final cropper = await getProvider(browserCropBond).createCropper(
      host,
      src.toDataURL(),
      options: const CropOptions(maxWidth: 80, maxHeight: 80, aspectRatio: 1),
    );
    addTearDown(cropper.destroy);
    expect(host.querySelector('.cropper-container'), isNotNull);
    cropper.setCropData(const CropData(Rect.fromLTWH(200, 0, 200, 200)));
    expect(cropper.getCropData().rect.left, closeTo(200, 0.1));
    final result = cropper.getCroppedCanvas(width: 120);
    expect([result.width, result.height], [80, 80]);
    final pixels = (result.getContext('2d') as web.CanvasRenderingContext2D)
        .getImageData(40, 40, 1, 1)
        .data
        .toDart;
    expect(pixels, [0, 0, 255, 255]);
    cropper.rotate(90);
    expect(cropper.getCropData().rotate, 90);
    cropper.reset();
    expect(cropper.getCropData().rotate, 0);
    final before = cropper.getCropData().rect.width;
    cropper.zoom(0.5);
    expect(cropper.getCropData().rect.width, lessThan(before));
    cropper.destroy();
    expect(host.children.length, 0);
    expect(cropper.getCropData, throwsStateError);
  });
  test(
    'Cropper.js removes failed images without replacing existing host content',
    () async {
      host.appendChild(web.HTMLSpanElement());
      await expectLater(
        getProvider(browserCropBond)
            .createCropper(host, 'data:image/png;base64,AAAA'),
        throwsFormatException,
      );
      expect(host.children.length, 1);
      expect(host.querySelector('span'), isNotNull);
    },
  );
}
