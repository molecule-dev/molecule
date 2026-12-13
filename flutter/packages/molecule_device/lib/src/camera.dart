import 'dart:convert';

import 'package:camera/camera.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:gal/gal.dart';
import 'package:image/image.dart' as codec;
import 'package:image_picker/image_picker.dart'
    show ImagePicker, ImageSource, CameraDevice;
import 'package:molecule_core/molecule_core.dart';
import 'package:permission_handler/permission_handler.dart';

export 'package:camera/camera.dart' show CameraLensDirection, ResolutionPreset;
export 'package:image_picker/image_picker.dart' show ImageSource;

enum PhotoFormat { jpeg, png, webp }

enum CameraAccess { granted, denied, prompt }

enum CameraSource { camera, photos, prompt }

enum PhotoResultType { base64, dataUrl, uri }

enum VideoQuality { low, medium, high }

/// Captured or recorded video metadata.
class CapturedVideo {
  const CapturedVideo({
    required this.uri,
    this.webPath,
    this.duration,
    this.mimeType,
  });

  final String uri;
  final String? webPath;
  final Duration? duration;
  final String? mimeType;
}

class CapturedPhoto {
  const CapturedPhoto(
    this.bytes,
    this.format, {
    this.sourcePath,
    this.savedToGallery = false,
  });
  final Uint8List bytes;
  final PhotoFormat format;
  final String? sourcePath;
  final bool savedToGallery;
  String get base64 => base64Encode(bytes);
  Uri get dataUrl => Uri.dataFromBytes(bytes, mimeType: 'image/${format.name}');
}

typedef PhotoEdit = Future<Uint8List?> Function(Uint8List original);

class PhotoOptions {
  const PhotoOptions({
    this.quality = 90,
    this.width,
    this.height,
    this.format = PhotoFormat.jpeg,
    this.edit,
    this.saveToGallery = false,
    this.source = CameraSource.camera,
    this.resultType = PhotoResultType.dataUrl,
  });
  final int quality;
  final int? width, height;
  final PhotoFormat format;
  final PhotoEdit? edit;
  final bool saveToGallery;
  final CameraSource source;
  final PhotoResultType resultType;
}

Uint8List _encode((Uint8List, PhotoFormat, int, int?, int?) task) {
  final (bytes, format, quality, width, height) = task;
  if (quality < 0 || quality > 100) throw RangeError.range(quality, 0, 100);
  if ((width ?? 1) < 1 || (height ?? 1) < 1)
    throw ArgumentError('Invalid photo dimensions');
  final source = codec.decodeImage(bytes);
  if (source == null) throw const FormatException('Unsupported image');
  var pixels = codec.bakeOrientation(source);
  if (width != null && pixels.width > width)
    pixels = codec.copyResize(pixels, width: width);
  if (height != null && pixels.height > height)
    pixels = codec.copyResize(pixels, height: height);
  pixels.exif.clear();
  return switch (format) {
    PhotoFormat.jpeg => codec.encodeJpg(pixels, quality: quality),
    PhotoFormat.png => codec.encodePng(pixels),
    PhotoFormat.webp => codec.encodeWebP(
      pixels,
      quality: quality,
      lossless: false,
    ),
  };
}

abstract interface class CameraProvider {
  Future<CameraAccess> permission({bool request});
  Future<CapturedPhoto?> getPhoto({
    ImageSource source,
    bool front,
    PhotoOptions options,
  });
  Future<List<CapturedPhoto>> pickPhotos({int? limit, PhotoOptions options});
  Future<XFile?> getVideo({
    Duration? duration,
    bool front,
    ImageSource source,
    VideoQuality quality,
  });
  Future<void> startPreview({bool front, ResolutionPreset resolution});
  Widget preview();
  Future<void> flipCamera();
  Future<bool> hasTorch();
  Future<void> toggleTorch(bool enabled);
  Future<CapturedPhoto?> capturePreview({PhotoOptions options});
  Future<void> stopPreview();
  Future<void> dispose();
}

extension CameraProviderPermissions on CameraProvider {
  Future<CameraAccess> checkPermission() => permission(request: false);
  Future<CameraAccess> requestPermission() => permission(request: true);
}

const cameraBond = Bond<CameraProvider>('camera');

class NativeCamera implements CameraProvider {
  NativeCamera({
    ImagePicker? picker,
    this.cameras = availableCameras,
    CameraController Function(CameraDescription, ResolutionPreset)? controller,
    Future<void> Function(Uint8List, String)? save,
    Future<CameraAccess> Function({required bool request})? checkPermission,
    Future<bool> Function(CameraController controller)? checkTorch,
  }) : _picker = picker ?? ImagePicker(),
       _create =
           controller ?? ((d, r) => CameraController(d, r, enableAudio: false)),
       _save = save ?? ((bytes, name) => Gal.putImageBytes(bytes, name: name)),
       _checkPermission = checkPermission,
       _checkTorch = checkTorch;
  final ImagePicker _picker;
  final Future<List<CameraDescription>> Function() cameras;
  final CameraController Function(CameraDescription, ResolutionPreset) _create;
  final Future<void> Function(Uint8List, String) _save;
  final Future<CameraAccess> Function({required bool request})?
  _checkPermission;
  final Future<bool> Function(CameraController controller)? _checkTorch;
  CameraController? _active;
  ResolutionPreset _resolution = ResolutionPreset.high;
  int _epoch = 0;
  bool _disposed = false;
  void _check() {
    if (_disposed) throw StateError('Camera disposed');
  }

  @override
  Future<CameraAccess> permission({bool request = false}) async {
    if (_checkPermission != null) {
      return _checkPermission(request: request);
    }
    final access = request
        ? await Permission.camera.request()
        : await Permission.camera.status;
    if (access.isGranted) return CameraAccess.granted;
    return !request && access.isDenied
        ? CameraAccess.prompt
        : CameraAccess.denied;
  }

  Future<CapturedPhoto?> _photo(XFile? file, PhotoOptions options) async {
    if (file == null) return null;
    final raw = await file.readAsBytes();
    final edited = options.edit == null ? raw : await options.edit!(raw);
    if (edited == null) return null;
    final bytes = await compute(_encode, (
      edited,
      options.format,
      options.quality,
      options.width,
      options.height,
    ));
    if (options.saveToGallery)
      await _save(
        bytes,
        'photo-${DateTime.now().microsecondsSinceEpoch}.${options.format.name}',
      );
    return CapturedPhoto(
      bytes,
      options.format,
      sourcePath: file.path,
      savedToGallery: options.saveToGallery,
    );
  }

  Future<CapturedPhoto?> getPhoto({
    ImageSource source = ImageSource.camera,
    bool front = false,
    PhotoOptions options = const PhotoOptions(),
  }) async {
    _check();
    return _photo(
      await _picker.pickImage(
        source: source,
        preferredCameraDevice: front ? CameraDevice.front : CameraDevice.rear,
        requestFullMetadata: false,
      ),
      options,
    );
  }

  Future<List<CapturedPhoto>> pickPhotos({
    int? limit,
    PhotoOptions options = const PhotoOptions(),
  }) async {
    _check();
    if (limit != null && limit < 1) throw RangeError.value(limit);
    final files = await _picker.pickMultiImage(
      limit: limit,
      requestFullMetadata: false,
    );
    final photos = <CapturedPhoto>[];
    for (final file in files.take(limit ?? files.length)) {
      final photo = await _photo(file, options);
      if (photo != null) photos.add(photo);
    }
    return photos;
  }

  @override
  Future<XFile?> getVideo({
    Duration? duration,
    bool front = false,
    ImageSource source = ImageSource.camera,
    VideoQuality quality = VideoQuality.high,
  }) async {
    _check();
    return _picker.pickVideo(
      source: source,
      maxDuration: duration,
      preferredCameraDevice: front ? CameraDevice.front : CameraDevice.rear,
    );
  }

  CameraController get _controller =>
      _active ?? (throw StateError('Camera preview inactive'));
  Widget preview() => CameraPreview(_controller);
  Future<void> startPreview({
    bool front = false,
    ResolutionPreset resolution = ResolutionPreset.high,
  }) async {
    _check();
    final epoch = ++_epoch;
    final lens = front ? CameraLensDirection.front : CameraLensDirection.back;
    final camera = (await cameras())
        .where((d) => d.lensDirection == lens)
        .firstOrNull;
    if (_epoch != epoch) return;
    if (camera == null) throw StateError('Requested camera unavailable');
    final previous = _active;
    _active = null;
    await previous?.dispose();
    if (_epoch != epoch) return;
    final next = _create(camera, resolution);
    try {
      await next.initialize();
    } catch (_) {
      await next.dispose();
      rethrow;
    }
    if (_epoch != epoch) {
      await next.dispose();
      return;
    }
    _active = next;
    _resolution = resolution;
  }

  @override
  Future<void> flipCamera() => startPreview(
    front: _controller.description.lensDirection != CameraLensDirection.front,
    resolution: _resolution,
  );
  @override
  Future<bool> hasTorch() async {
    final active = _active;
    if (active == null) return false;
    if (_checkTorch != null) return _checkTorch(active);
    return active.description.lensDirection == CameraLensDirection.back;
  }

  @override
  Future<void> toggleTorch(bool enabled) =>
      _controller.setFlashMode(enabled ? FlashMode.torch : FlashMode.off);
  Future<CapturedPhoto?> capturePreview({
    PhotoOptions options = const PhotoOptions(),
  }) async => _photo(await _controller.takePicture(), options);
  Future<void> stopPreview() async {
    _epoch++;
    final old = _active;
    _active = null;
    await old?.dispose();
  }

  Future<void> dispose() {
    _disposed = true;
    return stopPreview();
  }
}
