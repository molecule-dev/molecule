import 'dart:typed_data';

import 'package:flutter/services.dart' show Clipboard, ClipboardData;
import 'package:molecule_core/molecule_core.dart';

class ClipboardContent {
  const ClipboardContent({
    this.text,
    this.html,
    this.image,
    this.imageType = 'image/png',
    this.url,
  });
  final String? text, html;
  final Uint8List? image;
  final String imageType;
  final Uri? url;
  String get plain =>
      text ?? url?.toString() ?? html?.replaceAll(RegExp(r'<[^>]+>'), '') ?? '';
  bool get hasContent =>
      plain.isNotEmpty || html?.isNotEmpty == true || image?.isNotEmpty == true;
  Uri? get imageUri =>
      image == null ? null : Uri.dataFromBytes(image!, mimeType: imageType);
}

class ClipboardCapabilities {
  const ClipboardCapabilities({
    required this.canRead,
    required this.canWrite,
    this.canReadImage = false,
    this.canWriteImage = false,
    this.canReadHtml = false,
  });
  final bool canRead, canWrite, canReadImage, canWriteImage, canReadHtml;
  bool get supported => canRead || canWrite;
}

abstract class ClipboardProvider {
  ClipboardCapabilities get capabilities;
  Future<void> write(ClipboardContent content);
  Future<ClipboardContent> read({Set<String>? preferredTypes});
  Future<Set<String>> getAvailableTypes();
  Future<void> writeText(String text) => write(ClipboardContent(text: text));
  Future<void> writeHtml(String html, {String? fallbackText}) =>
      write(ClipboardContent(html: html, text: fallbackText));
  Future<void> writeImage(Uint8List image, {String type = 'image/png'}) =>
      write(ClipboardContent(image: image, imageType: type));
  Future<String> readText() async =>
      (await read(preferredTypes: {'text/plain'})).plain;
  Future<String?> readHtml() async =>
      (await read(preferredTypes: {'text/html'})).html;
  Future<Uri?> readImage() async =>
      (await read(preferredTypes: {'image/jpeg', 'image/png'})).imageUri;
  Future<void> clear() => writeText('');
  Future<bool> hasContent() async => (await read()).hasContent;
}

const clipboardBond = Bond<ClipboardProvider>('clipboard');

class SystemClipboard extends ClipboardProvider {
  @override
  ClipboardCapabilities get capabilities =>
      const ClipboardCapabilities(canRead: true, canWrite: true);
  @override
  Future<void> write(ClipboardContent content) {
    if (content.image != null && content.plain.isEmpty)
      throw UnsupportedError(
        'Image clipboard requires a rich clipboard provider',
      );
    return Clipboard.setData(ClipboardData(text: content.plain));
  }

  @override
  Future<ClipboardContent> read({Set<String>? preferredTypes}) async {
    if (preferredTypes != null && !preferredTypes.contains('text/plain'))
      return const ClipboardContent();
    return ClipboardContent(
      text: (await Clipboard.getData(Clipboard.kTextPlain))?.text,
    );
  }

  @override
  Future<Set<String>> getAvailableTypes() async => {
    if (await Clipboard.hasStrings()) 'text/plain',
  };
}
