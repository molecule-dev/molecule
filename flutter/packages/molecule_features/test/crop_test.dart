import 'dart:ui' as ui;

import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_features/molecule_features.dart' as f;

ui.Image source() {
  final recorder = ui.PictureRecorder();
  final canvas = Canvas(recorder);
  canvas.drawRect(
    const Rect.fromLTWH(0, 0, 20, 20),
    Paint()..color = Colors.red,
  );
  canvas.drawRect(
    const Rect.fromLTWH(20, 0, 20, 20),
    Paint()..color = Colors.blue,
  );
  final picture = recorder.endRecording();
  final result = picture.toImageSync(40, 20);
  picture.dispose();
  return result;
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  test('crop exports source pixels, circular alpha, dimensions and background fill', () async {
    final src = source();
    bond(f.imageCropBond, const f.FlutterImageCrop());
    addTearDown(() => unbond(f.imageCropBond));
    final cropper = getProvider(f.imageCropBond)
        .createCropper(src, options: const f.CropOptions(circular: true));
    src.dispose();
    expect(cropper.getCropData().rect, const Rect.fromLTWH(10, 0, 20, 20));
    cropper.setCropData(const f.CropData(Rect.fromLTWH(22, -5, 20, 20)));
    expect(cropper.getCropData().rect, const Rect.fromLTWH(20, 0, 20, 20));
    final result = await cropper.getCroppedCanvas(width: 10);
    expect(result.width, 10);
    expect(result.height, 10);
    final data = (await result.toByteData(format: ui.ImageByteFormat.rawRgba))!;
    expect(data.getUint8(3), 0);
    expect(data.getUint8(55 * 4 + 2), Colors.blue.toARGB32() & 255);
    result.dispose();
    final backdrop = await cropper.getCroppedCanvas(fillColor: Colors.green);
    final pixels = (await backdrop.toByteData(
      format: ui.ImageByteFormat.rawRgba,
    ))!;
    expect(pixels.getUint8(3), 255);
    expect(pixels.getUint8(1), (Colors.green.toARGB32() >> 8) & 255);
    backdrop.dispose();
    cropper.destroy();
    expect(cropper.getCropData, throwsStateError);
  });
  test('crop transforms flipped output, clamps aspect and size, resets and rejects invalid ratios', () async {
    final src = source();
    final cropper = const f.FlutterImageCrop().createCropper(
      src,
      options: const f.CropOptions(aspectRatio: 2, minWidth: 10),
    );
    src.dispose();
    cropper.setCropData(const f.CropData(Rect.fromLTWH(0, 0, 4, 4)));
    expect(cropper.getCropData().rect.size, const Size(10, 5));
    cropper.zoom(1);
    expect(cropper.getCropData().scaleX, 2);
    cropper.zoom(-1);
    expect(cropper.getCropData().scaleX, 1);
    cropper.rotate(90);
    expect(cropper.getCropData().rotate, 90);
    expect(() => cropper.zoom(double.nan), throwsArgumentError);
    cropper.reset();
    expect(cropper.getCropData().rotate, 0);
    cropper.setCropData(f.CropData(cropper.getCropData().rect, scaleX: -1));
    final result = await cropper.getCroppedCanvas();
    final pixels = (await result.toByteData(
      format: ui.ImageByteFormat.rawRgba,
    ))!;
    expect(pixels.getUint8(4 * (5 * 40 + 5) + 2), Colors.blue.toARGB32() & 255);
    result.dispose();
    cropper.destroy();
  });
  testWidgets(
    'crop surface maps a drag into source coordinates and preserves bounds',
    (tester) async {
      final src = source(),
          cropper = const f.FlutterImageCrop().createCropper(
            src,
            options: const f.CropOptions(aspectRatio: 1),
          );
      src.dispose();
      await tester.pumpWidget(
        MaterialApp(
          home: Scaffold(
            body: SizedBox(
              width: 400,
              height: 200,
              child: f.CropSurface(cropper: cropper),
            ),
          ),
        ),
      );
      await tester.drag(find.byType(f.CropSurface), const Offset(140, 0));
      await tester.pump();
      expect(cropper.getCropData().rect.right, 40);
      await tester.pumpWidget(const SizedBox());
      cropper.destroy();
    },
  );
}
