import 'dart:typed_data';

import 'package:mime/mime.dart';
import 'package:molecule_core/molecule_core.dart';

enum FileArea { documents, data, cache, external, library, temp }

enum FileEncoding { utf8, ascii, base64 }

typedef FileInfo = ({
  String name,
  String path,
  Uri uri,
  int size,
  DateTime modifiedAt,
  bool isDirectory,
  bool isFile,
  String? mimeType,
});
typedef FileCapabilities = ({
  bool supported,
  Set<FileArea> directories,
  bool hasExternalStorage,
  bool hasPicker,
  int? maxFileSize,
});
typedef SelectedFile = ({String name, int size, String type});

({List<SelectedFile> accepted, List<SelectedFile> rejected}) filterPickedFiles(
  Iterable<SelectedFile> files, {
  String? accept,
  bool multiple = false,
  int? maxSize,
}) {
  final tokens = (accept ?? '')
      .toLowerCase()
      .split(',')
      .map((s) => s.trim())
      .where((s) => s.isNotEmpty)
      .toList();
  final accepted = <SelectedFile>[], rejected = <SelectedFile>[];
  for (final file in files) {
    final mime = file.type.toLowerCase();
    final matches =
        tokens.isEmpty ||
        tokens.any(
          (s) =>
              s == '*' ||
              (s.startsWith('.')
                  ? file.name.toLowerCase().endsWith(s)
                  : s == '*/*'
                  ? mime.contains('/')
                  : s.endsWith('/*')
                  ? mime.startsWith(s.substring(0, s.length - 1))
                  : mime == s),
        );
    if (!matches || maxSize != null && file.size > maxSize) {
      rejected.add(file);
    } else if (multiple || accepted.isEmpty) {
      accepted.add(file);
    }
  }
  return (accepted: accepted, rejected: rejected);
}

String formatFileSize(num bytes) {
  if (!bytes.isFinite || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  var index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index++;
  }
  return '${bytes.toStringAsFixed(index == 0 ? 0 : 1)} ${units[index]}';
}

String getExtension(String path) =>
    path.contains('.') ? path.split('.').last.toLowerCase() : '';
String getBasename(String path) {
  final name = path.split('/').last;
  final dot = name.lastIndexOf('.');
  return dot > 0 ? name.substring(0, dot) : name;
}

String getDirname(String path) {
  final slash = path.lastIndexOf('/');
  return slash <= 0 ? '/' : path.substring(0, slash);
}

String joinPath(Iterable<String> segments) {
  final path = segments
      .join('/')
      .replaceAll(RegExp('/+'), '/')
      .replaceFirst(RegExp(r'/$'), '');
  return path.isEmpty ? '/' : path;
}

String getMimeType(String path) => switch (getExtension(path)) {
  'ts' => 'text/typescript',
  'js' => 'application/javascript',
  'xml' => 'application/xml',
  'ogg' => 'audio/ogg',
  'wav' => 'audio/wav',
  'gz' => 'application/gzip',
  _ => lookupMimeType(path) ?? 'application/octet-stream',
};

const filesystemBond = Bond<FilesystemProvider>('filesystem');

/// All paths are relative to the selected application directory.
abstract interface class FilesystemProvider {
  Future<String> readFile(String path, {FileArea area, FileEncoding encoding});
  Future<Uint8List> readFileAsBlob(String path, {FileArea area});
  Future<void> writeFile(
    String path,
    String data, {
    FileArea area,
    FileEncoding encoding,
    bool recursive,
    bool append,
  });
  Future<void> writeFileFromBlob(
    String path,
    List<int> data, {
    FileArea area,
    bool recursive,
    bool append,
  });
  Future<void> appendFile(
    String path,
    String data, {
    FileArea area,
    FileEncoding encoding,
    bool recursive,
  });
  Future<void> deleteFile(String path, {FileArea area});
  Future<void> mkdir(String path, {FileArea area, bool recursive});
  Future<void> rmdir(String path, {FileArea area, bool recursive});
  Future<List<FileInfo>> readdir(
    String path, {
    FileArea area,
    bool includeHidden,
  });
  Future<FileInfo> stat(String path, {FileArea area});
  Future<bool> exists(String path, {FileArea area});
  Future<void> copy(
    String from,
    String to, {
    FileArea fromArea,
    FileArea toArea,
    bool overwrite,
  });
  Future<void> move(
    String from,
    String to, {
    FileArea fromArea,
    FileArea toArea,
    bool overwrite,
  });
  Future<Uri> getUri(String path, {FileArea area});
  Future<int> getAvailableSpace({FileArea area});
  Future<FileCapabilities> getCapabilities();
}
