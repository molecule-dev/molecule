import 'dart:async';
import 'dart:convert';
import 'dart:js_interop';
import 'dart:js_interop_unsafe';
import 'dart:typed_data';

import 'package:camera/camera.dart' show XFile;
import 'package:flutter/widgets.dart';
import 'package:molecule_core/molecule_core.dart' show t;
import 'package:web/web.dart' as web;

import 'src/camera.dart';

/// Browser camera provider backed by MediaDevices, `<video>`, `<canvas>`,
/// and `<input type="file">`.
class WebCamera implements CameraProvider {
  WebCamera({
    Future<web.MediaStream> Function(JSObject constraints)? getUserMedia,
    Future<CameraAccess> Function()? queryPermission,
    Future<List<web.File>> Function({required bool multiple})? pickFiles,
    web.HTMLElement? defaultPreviewParent,
  }) : _getUserMedia = getUserMedia ?? _browserGetUserMedia,
       _queryPermission = queryPermission,
       _pickFiles = pickFiles,
       _defaultPreviewParent = defaultPreviewParent;

  final Future<web.MediaStream> Function(JSObject constraints) _getUserMedia;
  final Future<CameraAccess> Function()? _queryPermission;
  final Future<List<web.File>> Function({required bool multiple})? _pickFiles;
  final web.HTMLElement? _defaultPreviewParent;

  web.MediaStream? _currentStream;
  web.HTMLVideoElement? _previewVideo;
  bool _front = false;
  bool _disposed = false;

  web.HTMLVideoElement? get previewElement => _previewVideo;
  bool get isFrontCamera => _front;

  void _checkDisposed() {
    if (_disposed) throw StateError('Camera disposed');
  }

  static Future<web.MediaStream> _browserGetUserMedia(
    JSObject constraints,
  ) async {
    final mediaDevices = web.window.navigator.mediaDevices;
    final promise = mediaDevices.callMethod(
      'getUserMedia'.toJS,
      constraints,
    ) as JSPromise<web.MediaStream>;
    return promise.toDart;
  }

  static JSObject _constraints({required bool front}) {
    final width = JSObject()..['ideal'] = 1920.toJS;
    final height = JSObject()..['ideal'] = 1080.toJS;
    final video = JSObject()
      ..['facingMode'] = (front ? 'user' : 'environment').toJS
      ..['width'] = width
      ..['height'] = height;
    return JSObject()
      ..['video'] = video
      ..['audio'] = false.toJS;
  }

  static void _stopMediaStream(web.MediaStream? stream) {
    if (stream == null) return;
    for (final track in stream.getTracks().toDart) {
      track.stop();
    }
  }

  void _stopStream() {
    _stopMediaStream(_currentStream);
    _currentStream = null;
  }

  static Future<void> _waitForVideoData(web.HTMLVideoElement video) async {
    if (video.readyState >= 2 &&
        video.videoWidth > 0 &&
        video.videoHeight > 0) {
      return;
    }
    final completer = Completer<void>();
    late final JSFunction onLoaded;
    onLoaded = ((JSAny? _) {
      video.removeEventListener('loadeddata', onLoaded);
      if (!completer.isCompleted) completer.complete();
    }).toJS;
    video.addEventListener('loadeddata', onLoaded);
    await completer.future;
  }

  CapturedPhoto _captureFromVideo(
    web.HTMLVideoElement video,
    PhotoOptions options,
  ) {
    if (options.quality < 0 || options.quality > 100) {
      throw RangeError.range(options.quality, 0, 100);
    }
    final width =
        options.width ?? (video.videoWidth > 0 ? video.videoWidth : 1);
    final height =
        options.height ?? (video.videoHeight > 0 ? video.videoHeight : 1);
    if (width < 1 || height < 1) {
      throw ArgumentError('Invalid photo dimensions');
    }

    final canvas = web.HTMLCanvasElement()
      ..width = width
      ..height = height;
    final ctx = canvas.getContext('2d') as web.CanvasRenderingContext2D?;
    if (ctx == null) {
      throw StateError(
        t(
          'camera.error.canvasContext',
          defaultValue: 'Could not get canvas context',
        ),
      );
    }

    if (_front) {
      ctx.translate(width, 0);
      ctx.scale(-1, 1);
    }

    ctx.drawImage(video, 0, 0, width, height);

    final mimeType = 'image/${options.format.name}';
    final quality = options.quality / 100.0;
    final dataUrl = (canvas.callMethod(
      'toDataURL'.toJS,
      mimeType.toJS,
      quality.toJS,
    ) as JSString).toDart;
    final comma = dataUrl.indexOf(',');
    final bytes = comma >= 0
        ? base64Decode(dataUrl.substring(comma + 1))
        : Uint8List(0);
    return CapturedPhoto(bytes, options.format);
  }

  static Future<Uint8List> _readFileBytes(web.File file) async {
    final completer = Completer<Uint8List>();
    final reader = web.FileReader();
    reader.onload = ((JSAny? _) {
      final dataUrl = (reader.result as JSString?)?.toDart ?? '';
      final comma = dataUrl.indexOf(',');
      if (!completer.isCompleted) {
        completer.complete(
          comma >= 0
              ? base64Decode(dataUrl.substring(comma + 1))
              : Uint8List(0),
        );
      }
    }).toJS;
    reader.onerror = ((JSAny? _) {
      if (!completer.isCompleted) {
        completer.completeError(
          StateError(
            t(
              'camera.error.failedToReadFile',
              defaultValue: 'Failed to read file',
            ),
          ),
        );
      }
    }).toJS;
    reader.readAsDataURL(file);
    return completer.future;
  }

  Future<List<web.File>> _selectFiles({required bool multiple}) async {
    if (_pickFiles != null) {
      return _pickFiles(multiple: multiple);
    }
    final completer = Completer<List<web.File>>();
    final input = web.HTMLInputElement()
      ..type = 'file'
      ..accept = 'image/*'
      ..multiple = multiple;
    input.onchange = ((JSAny? _) {
      final fileList = input.files;
      final out = <web.File>[];
      if (fileList != null) {
        for (var i = 0; i < fileList.length; i++) {
          final item = fileList.item(i);
          if (item != null) out.add(item);
        }
      }
      if (!completer.isCompleted) completer.complete(out);
    }).toJS;
    input.click();
    return completer.future;
  }

  static PhotoFormat _formatFromMime(String mime, PhotoFormat fallback) {
    final lower = mime.toLowerCase();
    if (lower.contains('png')) return PhotoFormat.png;
    if (lower.contains('webp')) return PhotoFormat.webp;
    if (lower.contains('jpeg') || lower.contains('jpg')) {
      return PhotoFormat.jpeg;
    }
    return fallback;
  }

  Future<CameraAccess> checkPermission() async {
    if (_queryPermission != null) {
      return _queryPermission();
    }
    if (!web.window.navigator.has('permissions')) {
      return CameraAccess.prompt;
    }
    try {
      final descriptor = JSObject()..['name'] = 'camera'.toJS;
      final promise = web.window.navigator.permissions.callMethod(
        'query'.toJS,
        descriptor,
      ) as JSPromise<web.PermissionStatus>;
      final status = await promise.toDart;
      return switch (status.state) {
        'granted' => CameraAccess.granted,
        'denied' => CameraAccess.denied,
        _ => CameraAccess.prompt,
      };
    } catch (_) {
      return CameraAccess.prompt;
    }
  }

  Future<CameraAccess> requestPermission() async {
    try {
      final constraints = JSObject()..['video'] = true.toJS;
      final stream = await _getUserMedia(constraints);
      _stopMediaStream(stream);
      return CameraAccess.granted;
    } catch (e) {
      if (e is JSObject &&
          (e['name'] as JSString?)?.toDart == 'NotAllowedError') {
        return CameraAccess.denied;
      }
      if (e.toString().contains('NotAllowedError')) {
        return CameraAccess.denied;
      }
      return CameraAccess.prompt;
    }
  }

  @override
  Future<CameraAccess> permission({bool request = false}) =>
      request ? requestPermission() : checkPermission();

  @override
  Future<CapturedPhoto?> getPhoto({
    ImageSource source = ImageSource.camera,
    bool front = false,
    PhotoOptions options = const PhotoOptions(),
  }) async {
    _checkDisposed();
    final useGallery =
        source == ImageSource.gallery || options.source == CameraSource.photos;
    if (useGallery) {
      final files = await _selectFiles(multiple: false);
      if (files.isEmpty) {
        throw StateError(
          t('camera.error.noFileSelected', defaultValue: 'No file selected'),
        );
      }
      final file = files.first;
      final raw = await _readFileBytes(file);
      final edited = options.edit == null ? raw : await options.edit!(raw);
      if (edited == null) return null;
      return CapturedPhoto(
        edited,
        _formatFromMime(file.type, options.format),
        sourcePath: file.name,
      );
    }

    final stream = await _getUserMedia(_constraints(front: front));
    _front = front;
    final video = web.HTMLVideoElement()
      ..muted = true
      ..srcObject = stream;
    video.setAttribute('playsinline', 'true');
    try {
      await video.play().toDart;
      await _waitForVideoData(video);
      final captured = _captureFromVideo(video, options);
      if (options.edit != null) {
        final edited = await options.edit!(captured.bytes);
        if (edited == null) return null;
        return CapturedPhoto(edited, options.format);
      }
      return captured;
    } finally {
      _stopMediaStream(stream);
      video.srcObject = null;
    }
  }

  @override
  Future<List<CapturedPhoto>> pickPhotos({
    int? limit,
    PhotoOptions options = const PhotoOptions(),
  }) async {
    _checkDisposed();
    if (limit != null && limit < 1) throw RangeError.value(limit);
    final files = await _selectFiles(multiple: (limit ?? 2) > 1);
    if (files.isEmpty) {
      throw StateError(
        t('camera.error.noFilesSelected', defaultValue: 'No files selected'),
      );
    }
    final photos = <CapturedPhoto>[];
    for (final file in files.take(limit ?? files.length)) {
      final raw = await _readFileBytes(file);
      final edited = options.edit == null ? raw : await options.edit!(raw);
      if (edited != null) {
        photos.add(
          CapturedPhoto(
            edited,
            _formatFromMime(file.type, options.format),
            sourcePath: file.name,
          ),
        );
      }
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
    throw UnsupportedError(
      t(
        'camera.error.videoNotSupported',
        defaultValue: 'Video recording not supported in web provider. Use native provider.',
      ),
    );
  }

  @override
  Future<void> startPreview({
    bool front = false,
    ResolutionPreset resolution = ResolutionPreset.high,
    web.HTMLElement? parent,
    int? width,
    int? height,
    ({int x, int y})? position,
  }) async {
    _checkDisposed();
    await stopPreview();
    _front = front;
    final stream = await _getUserMedia(_constraints(front: front));
    _currentStream = stream;

    final video = web.HTMLVideoElement()
      ..muted = true
      ..srcObject = stream;
    video.setAttribute('playsinline', 'true');
    video.setAttribute('autoplay', 'true');
    video.style.width = width != null ? '${width}px' : '100%';
    video.style.height = height != null ? '${height}px' : 'auto';
    video.style.objectFit = 'cover';
    if (front) {
      video.style.transform = 'scaleX(-1)';
    }
    if (position != null) {
      video.style.position = 'absolute';
      video.style.left = '${position.x}px';
      video.style.top = '${position.y}px';
    }

    final host = parent ?? _defaultPreviewParent ?? web.document.body;
    host?.append(video);
    _previewVideo = video;
    await video.play().toDart;
    await _waitForVideoData(video);
  }

  @override
  Widget preview() {
    if (_previewVideo == null) {
      throw StateError(
        t(
          'camera.error.previewNotStarted',
          defaultValue: 'Preview not started',
        ),
      );
    }
    return const SizedBox.shrink();
  }

  @override
  Future<void> stopPreview() async {
    _stopStream();
    final video = _previewVideo;
    _previewVideo = null;
    if (video != null) {
      video.srcObject = null;
      video.remove();
    }
  }

  @override
  Future<CapturedPhoto?> capturePreview({
    PhotoOptions options = const PhotoOptions(),
  }) async {
    final video = _previewVideo;
    if (video == null) {
      throw StateError(
        t(
          'camera.error.previewNotStarted',
          defaultValue: 'Preview not started',
        ),
      );
    }
    final captured = _captureFromVideo(video, options);
    if (options.edit != null) {
      final edited = await options.edit!(captured.bytes);
      if (edited == null) return null;
      return CapturedPhoto(edited, options.format);
    }
    return captured;
  }

  @override
  Future<void> flipCamera() async {
    final video = _previewVideo;
    if (video == null || _currentStream == null) {
      throw StateError(
        t(
          'camera.error.previewNotStarted',
          defaultValue: 'Preview not started',
        ),
      );
    }
    if (video.parentElement == null) {
      throw StateError(
        t(
          'camera.error.previewNoParent',
          defaultValue: 'Preview has no parent',
        ),
      );
    }
    final nextFront = !_front;
    _stopStream();
    _currentStream = await _getUserMedia(_constraints(front: nextFront));
    _front = nextFront;
    video.srcObject = _currentStream;
    video.style.transform = nextFront ? 'scaleX(-1)' : '';
    await video.play().toDart;
    await _waitForVideoData(video);
  }

  @override
  Future<bool> hasTorch() async {
    final stream = _currentStream;
    if (stream == null) return false;
    final tracks = stream.getVideoTracks().toDart;
    if (tracks.isEmpty) return false;
    final track = tracks.first;
    if (!track.has('getCapabilities')) return false;
    try {
      final caps = track.callMethod('getCapabilities'.toJS) as JSObject?;
      return (caps?['torch'] as JSBoolean?)?.toDart == true;
    } catch (_) {
      return false;
    }
  }

  @override
  Future<void> toggleTorch(bool enabled) async {
    final stream = _currentStream;
    if (stream == null) {
      throw StateError(
        t(
          'camera.error.previewNotStarted',
          defaultValue: 'Preview not started',
        ),
      );
    }
    final tracks = stream.getVideoTracks().toDart;
    if (tracks.isEmpty) {
      throw StateError(
        t('camera.error.noVideoTrack', defaultValue: 'No video track'),
      );
    }
    final entry = JSObject()..['torch'] = enabled.toJS;
    final constraints = JSObject()..['advanced'] = <JSAny>[entry].toJS;
    final promise = tracks.first.callMethod(
      'applyConstraints'.toJS,
      constraints,
    ) as JSPromise<JSAny?>;
    await promise.toDart;
  }

  void destroy() {
    _disposed = true;
    _stopStream();
    final video = _previewVideo;
    _previewVideo = null;
    if (video != null) {
      video.srcObject = null;
      video.remove();
    }
  }

  @override
  Future<void> dispose() async {
    destroy();
  }
}
