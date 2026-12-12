import 'package:file_picker/file_picker.dart';
import 'package:http/http.dart' as http;
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart'
    show filterPickedFiles, getMimeType;

const filePicker = Bond<FileSelection>('file-picker');
const fileUpload = Bond<UploadProvider>('file-upload');

abstract interface class FileSelection {
  Future<List<PlatformFile>> pick({List<String>? extensions});
}

typedef OpenFiles = Future<List<PlatformFile>> Function(
  FileType type,
  List<String>? extensions,
  bool multiple,
);

class NativeFileSelection implements FileSelection {
  NativeFileSelection({OpenFiles? open}) : _open = open ?? _dialog;
  final OpenFiles _open;
  static Future<List<PlatformFile>> _dialog(
    FileType type,
    List<String>? extensions,
    bool multiple,
  ) async {
    if (multiple)
      return FilePicker.pickFiles(type: type, allowedExtensions: extensions);
    final single = await FilePicker.pickFile(
      type: type,
      allowedExtensions: extensions,
    );
    return [?single];
  }

  @override
  Future<List<PlatformFile>> pick({List<String>? extensions}) => _open(
    extensions == null ? FileType.any : FileType.custom,
    extensions,
    true,
  );
}

extension PortablePicker on FileSelection {
  Future<List<PlatformFile>> pickFiles({
    String? accept,
    bool multiple = false,
    bool includeRejected = false,
  }) async {
    final rules =
        accept
            ?.split(',')
            .map((rule) => rule.trim().toLowerCase())
            .where((rule) => rule.isNotEmpty)
            .toSet() ??
        {};
    final extensions =
        rules.isNotEmpty &&
            rules.every((rule) => RegExp(r'^\.[a-z0-9]+$').hasMatch(rule))
        ? rules.map((rule) => rule.substring(1)).toList()
        : null;
    final type = extensions != null
        ? FileType.custom
        : rules.length == 1
        ? switch (rules.first) {
            'image/*' => FileType.image,
            'video/*' => FileType.video,
            'audio/*' => FileType.audio,
            _ => FileType.any,
          }
        : FileType.any;
    try {
      final source = this;
      final files = source is NativeFileSelection
          ? await source._open(type, extensions, multiple)
          : await source.pick(extensions: extensions);
      if (includeRejected) return List.unmodifiable(files);
      final accepted = <PlatformFile>[];
      for (final file in files) {
        final mime = file.xFile.mimeType;
        final match = filterPickedFiles([
          (
            name: file.name,
            size: 0,
            type: mime == null || mime.isEmpty ? getMimeType(file.name) : mime,
          ),
        ], accept: accept);
        if (match.accepted.isEmpty) continue;
        accepted.add(file);
        if (!multiple) break;
      }
      return List.unmodifiable(accepted);
    } catch (e) {
      throw I18nError(
        'filePicker.error.failed',
        fallback: 'Could not select files',
        cause: e,
      );
    }
  }
}

abstract interface class UploadProvider {
  Future<http.Response> send(
    Uri target,
    PlatformFile file, {
    String field,
    Map<String, String> headers,
    void Function(int, int)? onProgress,
  });
}

class MultipartUpload implements UploadProvider {
  MultipartUpload(this.client, {required this.maxBytes});
  final http.Client client;
  final int maxBytes;
  @override
  Future<http.Response> send(
    Uri target,
    PlatformFile file, {
    String field = 'file',
    Map<String, String> headers = const {},
    void Function(int, int)? onProgress,
  }) async {
    final size = await file.length();
    if (size == null || size > maxBytes)
      throw ArgumentError.value(size, 'size');
    int sent = 0;
    final stream = file.readAsByteStream().map((chunk) {
      sent += chunk.length;
      if (sent > size) throw StateError('File changed during upload');
      onProgress?.call(sent, size);
      return chunk;
    });
    final request = http.MultipartRequest('POST', target)
      ..headers.addAll(headers)
      ..files.add(http.MultipartFile(field, stream, size, filename: file.name));
    final response = await http.Response.fromStream(await client.send(request));
    if (response.statusCode < 200 || response.statusCode >= 300)
      throw http.ClientException(
        'Upload failed (${response.statusCode})',
        target,
      );
    return response;
  }
}
