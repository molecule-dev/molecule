import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:image/image.dart' as codec;
import 'package:molecule_device/src/camera.dart';
import 'package:molecule_device/web_camera.dart';
import 'package:web/web.dart' as web;

/// Builds a synthetic real Chromium MediaStream from an HTMLCanvasElement
/// painted red on the left half and blue on the right half so mirroring and
/// frame capture can be verified in headless Chromium without a physical webcam.
web.MediaStream _syntheticStream({
  int width = 32,
  int height = 16,
  bool? torchCapability,
  void Function(JSObject constraints)? onApplyConstraints,
}) {
  final canvas = web.HTMLCanvasElement()
    ..width = width
    ..height = height;
  final ctx = canvas.getContext('2d')! as web.CanvasRenderingContext2D;
  ctx.fillStyle = '#ff0000'.toJS;
  ctx.fillRect(0, 0, width ~/ 2, height);
  ctx.fillStyle = '#0000ff'.toJS;
  ctx.fillRect(width ~/ 2, 0, width ~/ 2, height);
  final stream =
      canvas.callMethod('captureStream'.toJS, 30.toJS) as web.MediaStream;
  final track = stream.getVideoTracks().toDart.first;
  if (torchCapability != null) {
    track['getCapabilities'] =
        (() => JSObject()..['torch'] = torchCapability.toJS).toJS;
  }
  if (onApplyConstraints != null) {
    track['applyConstraints'] = ((JSObject constraints) {
      onApplyConstraints(constraints);
      return Future<JSAny?>.value(null).toJS;
    }).toJS;
  }
  return stream;
}

web.File _makeImageFile(String name, String mime, Uint8List data) {
  final blob = web.Blob([data.toJS].toJS, web.BlobPropertyBag(type: mime));
  return web.File([blob].toJS, name, web.FilePropertyBag(type: mime));
}

void main() {
  test('Browser WebCamera captures mirrored front photos, manages preview/flip/torch, picks files, and rejects video', () async {
    final parent = web.HTMLDivElement();
    web.document.body!.append(parent);
    addTearDown(() => parent.remove());

    final facingModes = <String>[];
    var lastTorchValue = false;
    var torchEnabledOnTrack = true;
    var failGetUserMedia = false;

    final pngBytes = codec.encodePng(
      codec.Image(width: 4, height: 4)..setPixelRgb(0, 0, 10, 200, 30),
    );

    final camera = WebCamera(
      defaultPreviewParent: parent,
      getUserMedia: (constraints) async {
        if (failGetUserMedia) {
          final err = JSObject()
            ..['name'] = 'NotAllowedError'.toJS
            ..['message'] = 'Permission denied'.toJS;
          throw err;
        }
        final video = constraints['video'];
        if (video is JSObject && video.has('facingMode')) {
          facingModes.add((video['facingMode'] as JSString).toDart);
        }
        return _syntheticStream(
          torchCapability: torchEnabledOnTrack,
          onApplyConstraints: (applied) {
            final advanced = applied['advanced'] as JSArray<JSObject>;
            lastTorchValue =
                (advanced.toDart.first['torch'] as JSBoolean).toDart;
          },
        );
      },
      pickFiles: ({required multiple}) async => [
        _makeImageFile('a.png', 'image/png', pngBytes),
        _makeImageFile('b.png', 'image/png', pngBytes),
      ],
    );

    // Permission check (real Chromium navigator.permissions) and request
    final checked = await camera.checkPermission();
    expect(CameraAccess.values, contains(checked));
    expect(await camera.requestPermission(), CameraAccess.granted);
    failGetUserMedia = true;
    expect(await camera.requestPermission(), CameraAccess.denied);
    failGetUserMedia = false;

    // Rear photo: left pixel is red, right pixel is blue
    final rear = (await camera.getPhoto(
      front: false,
      options: const PhotoOptions(format: PhotoFormat.png),
    ))!;
    expect(facingModes.last, 'environment');
    final rearImg = codec.decodePng(rear.bytes)!;
    expect(rearImg.width, 32);
    expect(rearImg.height, 16);
    expect(rearImg.getPixel(4, 8).r, greaterThan(200));
    expect(rearImg.getPixel(28, 8).b, greaterThan(200));

    // Front photo: horizontally mirrored so left pixel is blue, right is red
    final front = (await camera.getPhoto(
      front: true,
      options: const PhotoOptions(format: PhotoFormat.png),
    ))!;
    expect(facingModes.last, 'user');
    final frontImg = codec.decodePng(front.bytes)!;
    expect(frontImg.getPixel(4, 8).b, greaterThan(200));
    expect(frontImg.getPixel(28, 8).r, greaterThan(200));

    // Gallery getPhoto & pickPhotos with limit
    final fromGallery = (await camera.getPhoto(source: ImageSource.gallery))!;
    expect(fromGallery.format, PhotoFormat.png);
    expect(fromGallery.bytes, pngBytes);
    final picked = await camera.pickPhotos(limit: 1);
    expect(picked, hasLength(1));
    expect(picked.single.sourcePath, 'a.png');

    // getVideo throws camera.error.videoNotSupported
    await expectLater(camera.getVideo(), throwsUnsupportedError);

    // Preview lifecycle: start, capture, hasTorch, toggleTorch, flip, stop, destroy
    expect(await camera.hasTorch(), isFalse);
    await expectLater(camera.toggleTorch(true), throwsStateError);
    await expectLater(camera.capturePreview(), throwsStateError);

    await camera.startPreview(
      front: false,
      width: 160,
      height: 90,
      position: (x: 10, y: 20),
    );
    expect(parent.children.length, 1);
    expect(camera.previewElement!.style.width, '160px');
    expect(camera.previewElement!.style.left, '10px');
    expect(await camera.hasTorch(), isTrue);
    await camera.toggleTorch(true);
    expect(lastTorchValue, isTrue);

    final snap = (await camera.capturePreview(
      options: const PhotoOptions(format: PhotoFormat.png),
    ))!;
    expect(codec.decodePng(snap.bytes)!.width, 32);

    torchEnabledOnTrack = false;
    await camera.flipCamera();
    expect(camera.isFrontCamera, isTrue);
    expect(camera.previewElement!.style.transform, 'scaleX(-1)');
    expect(await camera.hasTorch(), isFalse);

    await camera.stopPreview();
    expect(parent.children.length, 0);
    expect(camera.previewElement, isNull);

    camera.destroy();
    await expectLater(camera.startPreview(), throwsStateError);
  });
}
