import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:camera/camera.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:image/image.dart' as codec;
import 'package:image_picker/image_picker.dart' show ImagePicker, CameraDevice;
import 'package:molecule_device/src/camera.dart';

final bytes = codec.encodePng(
  codec.Image(width: 20, height: 10)..setPixelRgb(0, 0, 180, 60, 30),
);
XFile file() => XFile.fromData(bytes, name: 'original.png', path: 'sample.png');

class _Picker extends Fake implements ImagePicker {
  CameraDevice? selected;
  Duration? duration;
  @override
  Future<XFile?> pickImage({
    required ImageSource source,
    double? maxWidth,
    double? maxHeight,
    int? imageQuality,
    CameraDevice preferredCameraDevice = CameraDevice.rear,
    bool requestFullMetadata = true,
  }) async {
    expect(requestFullMetadata, isFalse);
    selected = preferredCameraDevice;
    return file();
  }

  @override
  Future<List<XFile>> pickMultiImage({
    double? maxWidth,
    double? maxHeight,
    int? imageQuality,
    int? limit,
    bool requestFullMetadata = true,
  }) async => [file(), file(), file()];
  @override
  Future<XFile?> pickVideo({
    required ImageSource source,
    CameraDevice preferredCameraDevice = CameraDevice.rear,
    Duration? maxDuration,
  }) async {
    duration = maxDuration;
    selected = preferredCameraDevice;
    return null;
  }
}

class _Controller extends Fake implements CameraController {
  _Controller(this.description);
  final CameraDescription description;
  bool disposed = false;
  FlashMode? mode;
  Completer<void>? barrier;
  Future<void> initialize() async => barrier?.future;
  Future<void> dispose() async {
    disposed = true;
  }

  Future<XFile> takePicture() async => file();
  Future<void> setFlashMode(FlashMode value) async {
    mode = value;
  }
}

Future<List<CameraDescription>> cameras() async => [
  for (final d in [CameraLensDirection.front, CameraLensDirection.back])
    CameraDescription(name: d.name, lensDirection: d, sensorOrientation: 0),
];
void main() {
  test('Camera edits and exports bounded images with correct format, gallery bytes and data URIs', () async {
    final picker = _Picker();
    final saved = <Uint8List>[];
    final camera = NativeCamera(
      picker: picker,
      save: (data, name) async {
        saved.add(data);
      },
    );
    for (final format in PhotoFormat.values) {
      final result = (await camera.getPhoto(
        front: true,
        options: PhotoOptions(
          format: format,
          width: 12,
          height: 4,
          saveToGallery: true,
          edit: (data) async => data,
        ),
      ))!;
      expect(picker.selected, CameraDevice.front);
      expect(result.dataUrl.data!.mimeType, 'image/${format.name}');
      expect(base64Decode(result.base64), saved.last);
      final decoded = codec.decodeImage(result.bytes)!;
      expect([decoded.width, decoded.height], [8, 4]);
    }
    expect(
      await camera.getPhoto(options: PhotoOptions(edit: (_) async => null)),
      isNull,
    );
    expect((await camera.pickPhotos(limit: 2)).length, 2);
    expect(await camera.getVideo(duration: const Duration(seconds: 9)), isNull);
    expect(picker.duration, const Duration(seconds: 9));
  });
  test(
    'Camera preview switches lenses, captures and releases its controller',
    () async {
      final opened = <_Controller>[];
      final camera = NativeCamera(
        cameras: cameras,
        controller: (description, quality) {
          final next = _Controller(description);
          opened.add(next);
          return next;
        },
      );
      await camera.startPreview();
      await camera.toggleTorch(true);
      expect(opened.single.mode, FlashMode.torch);
      expect(camera.preview(), isA<CameraPreview>());
      await camera.flipCamera();
      expect(opened.first.disposed, isTrue);
      expect(opened.last.description.lensDirection, CameraLensDirection.front);
      final result = await camera.capturePreview(
        options: const PhotoOptions(format: PhotoFormat.png),
      );
      expect(codec.decodePng(result!.bytes)!.width, 20);
      await camera.dispose();
      expect(opened.last.disposed, isTrue);
      await expectLater(camera.startPreview(), throwsStateError);
    },
  );
  test('Camera stop during pending initialization prevents stale preview resurrection', () async {
    final ready = Completer<void>();
    final pending = _Controller((await cameras()).first)..barrier = ready;
    final camera = NativeCamera(
      cameras: cameras,
      controller: (_, _) => pending,
    );
    final start = camera.startPreview();
    await Future<void>.delayed(Duration.zero);
    await camera.stopPreview();
    ready.complete();
    await start;
    expect(pending.disposed, isTrue);
    expect(camera.preview, throwsStateError);
  });
}
