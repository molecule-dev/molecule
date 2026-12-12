import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:disk_space_plus/disk_space_plus.dart';
import 'package:path/path.dart' as p;
import 'package:path_provider/path_provider.dart';

import 'src/filesystem.dart';

typedef AreaResolver = Future<Directory> Function();

/// Native file access under trusted application roots. Do not mount roots
/// writable by other applications. Symlink checks cannot prevent concurrent
/// replacement by an external writer.
class NativeFilesystem implements FilesystemProvider {
  NativeFilesystem({
    Map<FileArea, AreaResolver>? areas,
    Future<int> Function(String)? space,
  }) : _areas = Map.unmodifiable(
         areas ??
             {
               FileArea.data: getApplicationSupportDirectory,
               FileArea.documents: getApplicationDocumentsDirectory,
               FileArea.cache: getApplicationCacheDirectory,
               FileArea.temp: getTemporaryDirectory,
               if (Platform.isIOS || Platform.isMacOS)
                 FileArea.library: getLibraryDirectory,
               if (Platform.isAndroid)
                 FileArea.external: () async =>
                     (await getExternalStorageDirectory()) ??
                     (throw UnsupportedError('External storage unavailable')),
             },
       ),
       _space = space ?? _free;
  final Map<FileArea, AreaResolver> _areas;
  final Future<int> Function(String) _space;
  static Future<int> _free(String path) async {
    if (Platform.isAndroid || Platform.isIOS) {
      final mb = await DiskSpacePlus().getFreeDiskSpaceForPath(path);
      if (mb != null) return (mb * 1024 * 1024).floor();
    } else if (Platform.isMacOS || Platform.isLinux) {
      final result = await Process.run(
        '/bin/df',
        ['-Pk', path],
        environment: {'LC_ALL': 'C'},
      );
      if (result.exitCode == 0)
        return int.parse(
              (result.stdout as String)
                  .trim()
                  .split('\n')
                  .last
                  .split(RegExp(r'\s+'))[3],
            ) *
            1024;
    }
    throw UnsupportedError('Storage capacity unavailable');
  }

  Future<String> _resolve(
    FileArea area,
    String path, {
    bool root = false,
  }) async {
    final resolve = _areas[area];
    if (resolve == null) throw UnsupportedError(area.name);
    if (p.isAbsolute(path) ||
        p.windows.isAbsolute(path) ||
        path.contains('\\') ||
        path.contains(':') ||
        path.contains('\x00') ||
        path.split('/').contains('..'))
      throw ArgumentError.value(path, 'path');
    final parts = path.split('/').where((s) => s.isNotEmpty && s != '.');
    if (parts.isEmpty && !root)
      throw ArgumentError('Expected a relative file name');
    var current = await (await resolve()).resolveSymbolicLinks();
    for (final part in parts) {
      current = p.join(current, part);
      if (await FileSystemEntity.isLink(current))
        throw FileSystemException('Symbolic link in path', path);
    }
    return current;
  }

  @override
  Future<Uint8List> readFileAsBlob(
    String path, {
    FileArea area = FileArea.data,
  }) async => File(await _resolve(area, path)).readAsBytes();
  @override
  Future<String> readFile(
    String path, {
    FileArea area = FileArea.data,
    FileEncoding encoding = FileEncoding.utf8,
  }) async {
    final bytes = await readFileAsBlob(path, area: area);
    return switch (encoding) {
      FileEncoding.utf8 => utf8.decode(bytes),
      FileEncoding.ascii => ascii.decode(bytes),
      FileEncoding.base64 => base64.encode(bytes),
    };
  }

  @override
  Future<void> writeFileFromBlob(
    String path,
    List<int> data, {
    FileArea area = FileArea.data,
    bool recursive = false,
    bool append = false,
  }) async {
    final file = File(await _resolve(area, path));
    if (recursive) await file.parent.create(recursive: true);
    await file.writeAsBytes(
      data,
      mode: append ? FileMode.append : FileMode.write,
      flush: true,
    );
  }

  @override
  Future<void> writeFile(
    String path,
    String data, {
    FileArea area = FileArea.data,
    FileEncoding encoding = FileEncoding.utf8,
    bool recursive = false,
    bool append = false,
  }) async {
    final bytes = switch (encoding) {
      FileEncoding.utf8 => utf8.encode(data),
      FileEncoding.ascii => ascii.encode(data),
      FileEncoding.base64 => base64.decode(data),
    };
    await writeFileFromBlob(
      path,
      bytes,
      area: area,
      recursive: recursive,
      append: append,
    );
  }

  @override
  Future<void> appendFile(
    String path,
    String data, {
    FileArea area = FileArea.data,
    FileEncoding encoding = FileEncoding.utf8,
    bool recursive = false,
  }) => writeFile(
    path,
    data,
    area: area,
    encoding: encoding,
    recursive: recursive,
    append: true,
  );
  @override
  Future<void> deleteFile(String path, {FileArea area = FileArea.data}) async {
    await File(await _resolve(area, path)).delete();
  }

  @override
  Future<void> mkdir(
    String path, {
    FileArea area = FileArea.data,
    bool recursive = false,
  }) async {
    await Directory(await _resolve(area, path)).create(recursive: recursive);
  }

  @override
  Future<void> rmdir(
    String path, {
    FileArea area = FileArea.data,
    bool recursive = false,
  }) async {
    final dir = Directory(await _resolve(area, path));
    if (!await dir.exists())
      throw FileSystemException('Expected directory', path);
    await dir.delete(recursive: recursive);
  }

  @override
  Future<FileInfo> stat(String path, {FileArea area = FileArea.data}) async {
    final full = await _resolve(area, path, root: true);
    final info = await FileStat.stat(full);
    if (info.type == FileSystemEntityType.notFound)
      throw FileSystemException('Missing entry', path);
    final file = info.type == FileSystemEntityType.file;
    return (
      name: p.basename(full),
      path: path,
      uri: Uri.file(full),
      size: info.size,
      modifiedAt: info.modified,
      isDirectory: info.type == FileSystemEntityType.directory,
      isFile: file,
      mimeType: file ? getMimeType(path) : null,
    );
  }

  @override
  Future<List<FileInfo>> readdir(
    String path, {
    FileArea area = FileArea.data,
    bool includeHidden = false,
  }) async {
    final entries = <FileInfo>[];
    final dir = Directory(await _resolve(area, path, root: true));
    await for (final child in dir.list(followLinks: false)) {
      final name = p.basename(child.path);
      if (child is Link || !includeHidden && name.startsWith('.')) continue;
      entries.add(await stat(p.posix.join(path, name), area: area));
    }
    return entries;
  }

  @override
  Future<bool> exists(String path, {FileArea area = FileArea.data}) async =>
      await FileSystemEntity.type(await _resolve(area, path, root: true)) !=
      FileSystemEntityType.notFound;
  @override
  Future<Uri> getUri(String path, {FileArea area = FileArea.data}) async =>
      Uri.file(await _resolve(area, path, root: true));
  @override
  Future<int> getAvailableSpace({FileArea area = FileArea.data}) async =>
      _space(await _resolve(area, '', root: true));
  @override
  Future<FileCapabilities> getCapabilities() async => (
    supported: true,
    directories: _areas.keys.toSet(),
    hasExternalStorage: _areas.containsKey(FileArea.external),
    hasPicker: false,
    maxFileSize: null,
  );
  @override
  Future<void> copy(
    String from,
    String to, {
    FileArea fromArea = FileArea.data,
    FileArea toArea = FileArea.data,
    bool overwrite = false,
  }) async {
    final source = File(await _resolve(fromArea, from));
    final target = File(await _resolve(toArea, to));
    if (!await source.exists())
      throw FileSystemException('Missing source file', from);
    if (await target.exists() &&
        await FileSystemEntity.identical(source.path, target.path))
      throw ArgumentError('Identical files');
    if (!overwrite) await target.create(exclusive: true);
    try {
      await source.copy(target.path);
    } catch (_) {
      if (!overwrite && await target.exists()) await target.delete();
      rethrow;
    }
  }

  @override
  Future<void> move(
    String from,
    String to, {
    FileArea fromArea = FileArea.data,
    FileArea toArea = FileArea.data,
    bool overwrite = false,
  }) async {
    await copy(
      from,
      to,
      fromArea: fromArea,
      toArea: toArea,
      overwrite: overwrite,
    );
    await deleteFile(from, area: fromArea);
  }
}
