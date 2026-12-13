import 'dart:convert';
import 'dart:typed_data';

import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_device/molecule_device.dart' show filterPickedFiles;

import 'expo_recording.dart' show ExpoMultipartFileDescriptor;

final _exactMime = RegExp(r'^[a-z0-9.+-]+/[a-z0-9.+-]+$');
final _broadMediaWildcard = RegExp(r'^(?:audio|image|text|video)/\*$');

/// Computes the MIME filter list passed to `expo-document-picker`.
/// Broadens to `['*/*']` when any token is an extension, `application/*`, `*`, or invalid.
List<String> expoChooserTypes(String? accept) {
  if (accept == null || accept.trim().isEmpty) return const ['*/*'];
  final tokens = accept
      .split(',')
      .map((part) => part.trim().toLowerCase())
      .where((part) => part.isNotEmpty)
      .toList();
  if (tokens.isEmpty) return const ['*/*'];
  for (final token in tokens) {
    if (!_exactMime.hasMatch(token) && !_broadMediaWildcard.hasMatch(token)) {
      return const ['*/*'];
    }
  }
  return List.unmodifiable(tokens);
}

/// Asset returned by `expo-document-picker`'s `getDocumentAsync`.
class ExpoDocumentAsset {
  const ExpoDocumentAsset({
    required this.uri,
    required this.name,
    this.size,
    this.mimeType,
  });

  final String uri;
  final String name;
  final int? size;
  final String? mimeType;
}

/// Result returned by `getDocumentAsync`.
class ExpoDocumentPickResult {
  const ExpoDocumentPickResult({this.canceled = false, this.assets = const []});

  final bool canceled;
  final List<ExpoDocumentAsset> assets;
}

/// Result returned by `expo-file-system`'s `getInfoAsync`.
class ExpoFileInfo {
  const ExpoFileInfo({
    required this.exists,
    this.isDirectory = false,
    this.size,
  });

  final bool exists;
  final bool isDirectory;
  final int? size;
}

/// Injectable backend mirroring `expo-document-picker` + `expo-file-system`.
abstract interface class ExpoDocumentBackend {
  Future<ExpoDocumentPickResult> getDocument({
    required List<String> type,
    required bool multiple,
    required bool copyToCacheDirectory,
  });
  Future<ExpoFileInfo> getInfo(String uri);
  Future<String> readBase64(String uri);
}

/// Portable picked file backed by a cached Expo URI with lazy Base64 decoding.
class ExpoPickedFile {
  ExpoPickedFile._({
    required this.name,
    required this.size,
    required this.type,
    required String uri,
    required ExpoDocumentBackend backend,
  }) : _uri = uri,
       _backend = backend;

  final String name;
  final int size;
  final String type;
  final String _uri;
  final ExpoDocumentBackend _backend;

  Future<Uint8List> readBytes() async {
    final encoded = await _backend.readBase64(_uri);
    return Uint8List.fromList(base64Decode(encoded));
  }

  /// Appends a native multipart file descriptor without reading bytes into memory.
  ExpoMultipartFileDescriptor multipartDescriptor() =>
      ExpoMultipartFileDescriptor(
        uri: _uri,
        name: name,
        type: type.isEmpty ? 'application/octet-stream' : type,
      );
}

class ExpoFilePicker {
  const ExpoFilePicker(this.backend);

  final ExpoDocumentBackend backend;

  Future<int> _resolveSize(ExpoDocumentAsset asset) async {
    final reported = asset.size;
    if (reported != null && reported >= 0) return reported;
    final info = await backend.getInfo(asset.uri);
    if (!info.exists ||
        info.isDirectory ||
        info.size == null ||
        info.size! < 0) {
      throw const I18nError(
        'filePicker.error.cachedFileUnavailable',
        fallback: 'Selected file could not be read from cache.',
      );
    }
    return info.size!;
  }

  Future<List<ExpoPickedFile>> pickFiles({
    String? accept,
    bool multiple = false,
    bool includeRejected = false,
  }) async {
    try {
      final types = expoChooserTypes(accept);
      final result = await backend.getDocument(
        type: types,
        multiple: multiple,
        copyToCacheDirectory: true,
      );
      if (result.canceled || result.assets.isEmpty) return const [];

      final acquired = <ExpoPickedFile>[];
      for (final asset in result.assets) {
        final size = await _resolveSize(asset);
        acquired.add(
          ExpoPickedFile._(
            name: asset.name,
            size: size,
            type: asset.mimeType ?? '',
            uri: asset.uri,
            backend: backend,
          ),
        );
      }

      if (includeRejected) return List.unmodifiable(acquired);

      final filtered = <ExpoPickedFile>[];
      for (final file in acquired) {
        final check = filterPickedFiles([
          (name: file.name, size: file.size, type: file.type),
        ], accept: accept);
        if (check.accepted.isEmpty) continue;
        filtered.add(file);
        if (!multiple) break;
      }
      return List.unmodifiable(filtered);
    } on I18nError {
      rethrow;
    } catch (error) {
      throw I18nError(
        'filePicker.error.pick',
        fallback: 'Could not pick files.',
        cause: error,
      );
    }
  }
}
