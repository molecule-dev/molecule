import 'package:flutter_test/flutter_test.dart';
import 'package:molecule_features/molecule_features.dart';

void main() {
  test('Cropper.js option mapping preserves defaults, aspect ratio, circular lock and min box size', () {
    final free = toCropperJsOptions(const CropOptions());
    expect(free['viewMode'], 1);
    expect(free['guides'], isTrue);
    expect(free['background'], isTrue);
    expect(free['autoCrop'], isTrue);
    expect(free.containsKey('aspectRatio'), isFalse);

    final circular = toCropperJsOptions(
      const CropOptions(
        circular: true,
        aspectRatio: 16 / 9,
        minWidth: 64,
        minHeight: 48,
        guides: false,
      ),
      config: const CropperJsConfig(viewMode: 2, background: false),
    );
    expect(circular['viewMode'], 2);
    expect(circular['guides'], isFalse);
    expect(circular['background'], isFalse);
    expect(circular['aspectRatio'], 1.0);
    expect(circular['minCropBoxWidth'], 64);
    expect(circular['minCropBoxHeight'], 48);
  });

  test('Cropper.js canvas options omit encode-time quality and preserve sizing constraints', () {
    final mapped = toGetCroppedCanvasOptions(
      const CropperCanvasOptions(
        width: 320,
        height: 240,
        fillColor: '#ffffff',
        minWidth: 100,
        maxWidth: 640,
        quality: 0.8,
      ),
    );
    expect(mapped, {
      'width': 320,
      'height': 240,
      'fillColor': '#ffffff',
      'minWidth': 100,
      'maxWidth': 640,
    });
    expect(mapped.containsKey('quality'), isFalse);
  });
}
