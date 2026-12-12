import 'package:file_picker/file_picker.dart';
import 'package:http/http.dart' as http;
import 'package:molecule_core/molecule_core.dart';

const filePicker = Bond<FileSelection>('file-picker');
const fileUpload = Bond<UploadProvider>('file-upload');

abstract interface class FileSelection {
  Future<List<PlatformFile>> pick({List<String>? extensions});
}

class NativeFileSelection implements FileSelection {
  @override
  Future<List<PlatformFile>> pick({List<String>? extensions}) =>
      FilePicker.pickFiles(
        type: extensions == null ? FileType.any : FileType.custom,
        allowedExtensions: extensions,
      );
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
