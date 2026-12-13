import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/molecule_features.dart';
import 'package:molecule_features/web_cropperjs.dart';
import 'package:web/web.dart' as web;

void main() {
  setUpAll(() async {
    const root = String.fromEnvironment('WEB_BONDS_ORIGIN');
    final link = web.HTMLLinkElement()
      ..rel = 'stylesheet'
      ..href = '$root/cropper.css';
    web.document.head!.appendChild(link);
    final script = web.HTMLScriptElement()..src = '$root/cropper.js';
    final loaded = script.onLoad.first;
    web.document.head!.appendChild(script);
    await loaded.timeout(const Duration(seconds: 10));
    script.remove();
  });

  test('Cropper.js initializes on a real image, edits crop data, rotates and exports canvas in Chrome', () async {
    // Generate a 40x20 red/blue PNG data URL using an offscreen canvas.
    final source = web.HTMLCanvasElement()
      ..width = 40
      ..height = 20;
    final ctx = source.getContext('2d')! as web.CanvasRenderingContext2D;
    ctx.fillStyle = '#ff0000' as dynamic;
    ctx.fillRect(0, 0, 20, 20);
    ctx.fillStyle = '#0000ff' as dynamic;
    ctx.fillRect(20, 0, 20, 20);
    final dataUrl = source.toDataURL('image/png');

    const provider = CropperJsWebProvider(CropperJsConfig(viewMode: 1));
    expect(provider.name, 'cropperjs');
    final cropper = provider.createCropper(
      dataUrl,
      options: const CropOptions(aspectRatio: 1),
    );
    addTearDown(cropper.destroy);

    await cropper.ready.timeout(const Duration(seconds: 10));
    cropper.setCropData({'x': 0, 'y': 0, 'width': 20, 'height': 20});
    final data = cropper.getCropData();
    expect(data['width'], closeTo(20, 1));
    expect(data['height'], closeTo(20, 1));

    final canvas = cropper.getCroppedCanvas(
      const CropperCanvasOptions(width: 16, height: 16, quality: 0.9),
    );
    expect(canvas.width, 16);
    expect(canvas.height, 16);

    cropper.rotate(90);
    expect(cropper.getCropData()['rotate'], closeTo(90, 1));
    cropper.zoom(0.1);
    cropper.reset();
    expect(cropper.getCropData()['rotate'], closeTo(0, 1));
  });
}
