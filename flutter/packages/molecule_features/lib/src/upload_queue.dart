import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:file_picker/file_picker.dart';
import 'package:http/http.dart' as http;
import 'package:image/image.dart' as image;
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart' show getMimeType;

import 'upload.dart';

enum FileUploadStatus {
  idle,
  preparing,
  uploading,
  processing,
  complete,
  error,
  cancelled,
}

enum UploadMethod { post, put, patch }

/// A fresh stream per attempt allows previews and retries without buffering
/// ordinary uploads in memory.
class UploadSource {
  const UploadSource(this.name, this.size, this.type, this.open);
  final String name, type;
  final int size;
  final Stream<List<int>> Function() open;
  static Future<UploadSource> fromFile(PlatformFile file) async {
    final size = await file.length();
    if (size == null) throw ArgumentError('Unknown file length');
    return UploadSource(
      file.name,
      size,
      getMimeType(file.name),
      () => file.readAsByteStream(),
    );
  }

  factory UploadSource.bytes(String name, Uint8List bytes, {String? type}) =>
      UploadSource(
        name,
        bytes.length,
        type ?? getMimeType(name),
        () => Stream.value(bytes),
      );
}

class UploadFile {
  UploadFile._(this.source)
    : id = 'fp-${DateTime.now().microsecondsSinceEpoch}-${_next++}';
  static int _next = 0;
  final UploadSource source;
  final String id;
  String get name => source.name;
  int get size => source.size;
  String get type => source.type;
  FileUploadStatus _status = FileUploadStatus.idle;
  FileUploadStatus get status => _status;
  int _progress = 0;
  int get progress => _progress;
  String? _error, _result, _preview;
  String? get error => _error;
  String? get result => _result;
  String? get preview => _preview;
}

class FileValidation {
  const FileValidation({
    this.maxSize,
    this.minSize,
    this.maxFiles,
    this.acceptedTypes = const [],
    this.acceptedExtensions = const [],
    this.custom,
  });
  final int? maxSize, minSize, maxFiles;
  final List<String> acceptedTypes, acceptedExtensions;
  final String? Function(UploadFile)? custom;
  List<String> validate(UploadFile file, int count) {
    final dot = file.name.lastIndexOf('.');
    final ext = dot < 0 ? '' : file.name.substring(dot).toLowerCase();
    return [
      if (maxSize != null && file.size > maxSize!)
        t('fileUpload.error.maxSize', values: {'maxSize': maxSize}),
      if (file.size < (minSize ?? 0))
        t('fileUpload.error.minSize', values: {'minSize': minSize ?? 0}),
      if (acceptedTypes.isNotEmpty &&
          !acceptedTypes.any(
            (s) => s.endsWith('/*')
                ? file.type.startsWith(s.substring(0, s.length - 1))
                : file.type == s,
          ))
        t('fileUpload.error.typeNotAccepted', values: {'type': file.type}),
      if (acceptedExtensions.isNotEmpty && !acceptedExtensions.contains(ext))
        t('fileUpload.error.extensionNotAccepted', values: {'extension': ext}),
      if (maxFiles != null && count >= maxFiles!)
        t('fileUpload.error.maxFiles', values: {'maxFiles': maxFiles}),
      if (custom?.call(file) case final String error when error.isNotEmpty)
        error,
    ];
  }
}

class UploadDestination {
  const UploadDestination(
    this.url, {
    this.method = UploadMethod.post,
    this.headers = const {},
    this.fieldName = 'file',
    this.additionalData = const {},
    this.parseResponse,
  });
  final Uri url;
  final UploadMethod method;
  final Map<String, String> headers, additionalData;
  final String fieldName;
  final String Function(Object? response)? parseResponse;
}

class FileUploadEvents {
  const FileUploadEvents({
    this.onFilesAdded,
    this.onFileRemoved,
    this.onProgress,
    this.onComplete,
    this.onError,
    this.onAllComplete,
    this.onValidationError,
    this.onPreview,
  });
  final void Function(List<UploadFile>)? onFilesAdded, onAllComplete;
  final void Function(UploadFile)? onFileRemoved, onComplete, onPreview;
  final void Function(UploadFile, int)? onProgress;
  final void Function(UploadFile, String)? onError;
  final void Function(UploadFile, List<String>)? onValidationError;
}

class FileUploadOptions {
  const FileUploadOptions(
    this.destination, {
    this.validation = const FileValidation(),
    this.events = const FileUploadEvents(),
    this.multiple = true,
    this.autoUpload = false,
    this.maxConcurrent = 3,
    this.imagePreview = false,
    this.imagePreviewMaxSize = 200,
  });
  final UploadDestination destination;
  final FileValidation validation;
  final FileUploadEvents events;
  final bool multiple, autoUpload, imagePreview;
  final int maxConcurrent, imagePreviewMaxSize;
}

abstract interface class FileUploadProvider implements UploadProvider {
  FileUploadInstance createUploader(FileUploadOptions options);
}

class FilepondProvider extends MultipartUpload implements FileUploadProvider {
  FilepondProvider(
    super.client, {
    super.maxBytes = 9007199254740991,
    this.timeout = Duration.zero,
  }) {
    if (timeout.isNegative) throw ArgumentError.value(timeout);
  }
  final Duration timeout;
  @override
  FileUploadInstance createUploader(FileUploadOptions options) =>
      FileUploadInstance._(client, options, timeout, maxBytes);
}

class FileUploadInstance {
  FileUploadInstance._(
    this._client,
    this.options,
    this._timeout,
    this._maxBytes,
  ) {
    if (options.maxConcurrent < 1 || options.imagePreviewMaxSize < 1)
      throw ArgumentError('Expected positive limits');
  }
  final http.Client _client;
  final FileUploadOptions options;
  final Duration _timeout;
  final int _maxBytes;
  final _files = <String, UploadFile>{};
  final _active = <String, Completer<void>>{};
  bool _closed = false, _running = false;
  FileUploadEvents get _events => options.events;
  List<UploadFile> getFiles() => List.unmodifiable(_files.values);
  UploadFile? getFile(String id) => _files[id];
  bool get isUploading => _active.isNotEmpty;
  int get totalProgress => _files.isEmpty
      ? 0
      : (_files.values.fold<int>(0, (n, f) => n + f.progress) / _files.length)
            .round();
  List<UploadFile> addFiles(Iterable<UploadSource> incoming) {
    if (_closed) throw StateError('Uploader destroyed');
    final added = <UploadFile>[];
    for (final source in options.multiple ? incoming : incoming.take(1)) {
      final f = UploadFile._(source);
      final errors = options.validation.validate(f, _files.length);
      if (f.size > _maxBytes)
        errors.add(
          t('fileUpload.error.maxSize', values: {'maxSize': _maxBytes}),
        );
      if (errors.isNotEmpty) {
        _events.onValidationError?.call(f, errors);
        continue;
      }
      _files[f.id] = f;
      added.add(f);
      if (options.imagePreview && source.type.startsWith('image/'))
        unawaited(_preview(f));
    }
    if (added.isNotEmpty) {
      _events.onFilesAdded?.call(List.unmodifiable(added));
      if (options.autoUpload) upload();
    }
    return added;
  }

  Future<void> _preview(UploadFile file) async {
    try {
      final bytes = BytesBuilder();
      await for (final part in file.source.open()) {
        if (bytes.length + part.length > file.size ||
            !_files.containsKey(file.id))
          return;
        bytes.add(part);
      }
      final decoded = image.decodeImage(bytes.takeBytes());
      if (decoded == null || !_files.containsKey(file.id)) return;
      final side = options.imagePreviewMaxSize;
      final scaled = decoded.width <= side && decoded.height <= side
          ? decoded
          : decoded.width >= decoded.height
          ? image.copyResize(decoded, width: side)
          : image.copyResize(decoded, height: side);
      file._preview =
          'data:image/png;base64,${base64Encode(image.encodePng(scaled))}';
    } on Exception {
      return;
    }
    _events.onPreview?.call(file);
  }

  void upload() {
    if (_closed || _files.isEmpty) return;
    _running = true;
    _pump();
  }

  void _pump() {
    if (!_running || _closed) return;
    for (final file in getFiles()) {
      if (_active.length >= options.maxConcurrent) break;
      if (file.status != FileUploadStatus.idle) continue;
      final abort = Completer<void>();
      _active[file.id] = abort;
      file._status = FileUploadStatus.uploading;
      unawaited(_send(file, abort));
    }
    if (_active.isEmpty) {
      _running = false;
      if (_files.isNotEmpty) _events.onAllComplete?.call(getFiles());
    }
  }

  Future<void> _send(UploadFile file, Completer<void> abort) async {
    final dest = options.destination;
    bool current() => identical(_active[file.id], abort);
    Stream<List<int>> stream() async* {
      var loaded = 0;
      await for (final chunk in file.source.open()) {
        if (!current()) return;
        loaded += chunk.length;
        if (loaded > file.size) throw StateError('File length changed');
        file._progress = file.size == 0
            ? 100
            : (loaded * 100 / file.size).round();
        _events.onProgress?.call(file, file.progress);
        yield chunk;
      }
      if (loaded != file.size) throw StateError('File length changed');
    }

    try {
      final request =
          http.AbortableMultipartRequest(
              dest.method.name.toUpperCase(),
              dest.url,
              abortTrigger: abort.future,
            )
            ..followRedirects = false
            ..headers.addAll(dest.headers)
            ..fields.addAll(dest.additionalData)
            ..files.add(
              http.MultipartFile(
                dest.fieldName,
                stream(),
                file.size,
                filename: file.name,
                contentType: http.MediaType.parse(file.type),
              ),
            );
      final pending = _client.send(request).then(http.Response.fromStream);
      final response = await (_timeout == Duration.zero
          ? pending
          : pending.timeout(_timeout));
      if (!current()) return;
      if (response.statusCode < 200 || response.statusCode >= 300)
        throw http.ClientException('Upload failed', dest.url);
      file._status = FileUploadStatus.processing;
      Object? data = response.body;
      try {
        data = jsonDecode(response.body);
      } on FormatException {
        /* Plain-text server ID. */
      }
      final result =
          dest.parseResponse?.call(data) ??
          (data is String ? data : jsonEncode(data));
      if (!current()) return;
      file
        .._result = result
        .._progress = 100
        .._status = FileUploadStatus.complete;
    } catch (error) {
      if (!current()) return;
      if (!abort.isCompleted) abort.complete();
      file
        .._status = FileUploadStatus.error
        .._error = t(
          'fileUpload.error.uploadFailed',
          defaultValue: 'Upload failed',
        );
    } finally {
      if (current()) {
        _active.remove(file.id);
        try {
          if (file.status == FileUploadStatus.complete) {
            _events.onComplete?.call(file);
          } else {
            _events.onError?.call(file, file.error!);
          }
        } finally {
          _pump();
        }
      }
    }
  }

  void _cancel(UploadFile file) {
    final abort = _active.remove(file.id);
    if (abort == null) return;
    file._status = FileUploadStatus.cancelled;
    abort.complete();
  }

  void cancelUpload(String id) {
    final f = _files[id];
    if (f != null) {
      _cancel(f);
      _pump();
    }
  }

  void cancelAll() {
    for (final f in _files.values) {
      _cancel(f);
    }
    _running = false;
  }

  void removeFile(String id) {
    final file = _files.remove(id);
    if (file == null) return;
    _cancel(file);
    _events.onFileRemoved?.call(file);
    _pump();
  }

  void clearFiles() {
    cancelAll();
    _files.clear();
  }

  void _reset(UploadFile file) {
    if (file.status == FileUploadStatus.error ||
        file.status == FileUploadStatus.cancelled) {
      file
        .._status = FileUploadStatus.idle
        .._progress = 0
        .._error = null;
    }
  }

  void retry(String id) {
    final f = _files[id];
    if (f == null) return;
    _reset(f);
    if (options.autoUpload) upload();
  }

  void retryAll() {
    _files.values.forEach(_reset);
    if (options.autoUpload) upload();
  }

  void destroy() {
    _closed = true;
    clearFiles();
  }
}

FileUploadInstance createUploader(FileUploadOptions options) {
  final provider = getProvider(fileUpload);
  if (provider is! FileUploadProvider)
    throw StateError('The active upload provider does not support queues');
  return provider.createUploader(options);
}
