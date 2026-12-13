import 'dart:typed_data';

import 'package:flutter/foundation.dart' show ValueChanged, VoidCallback;
import 'package:flutter/services.dart' show Clipboard, ClipboardData;
import 'package:molecule_core/molecule_core.dart';

/// Raw clipboard payload with an explicit MIME type.
class ClipboardRawData {
  const ClipboardRawData({required this.type, required this.value});
  final String type;

  /// Raw payload value (`String` or `Uint8List`).
  final Object value;
}

/// Optional metadata passed to clipboard writes.
class WriteOptions {
  const WriteOptions({this.label, this.showConfirmation = false});
  final String? label;
  final bool showConfirmation;
}

typedef ClipboardChangeEvent = ({bool hasContent, Set<String> types});

class ClipboardContent {
  const ClipboardContent({
    this.text,
    this.html,
    this.image,
    this.imageType = 'image/png',
    this.url,
    this.data,
  });
  final String? text, html;
  final Uint8List? image;
  final String imageType;
  final Uri? url;
  final ClipboardRawData? data;
  String get plain =>
      text ?? url?.toString() ?? html?.replaceAll(RegExp(r'<[^>]+>'), '') ?? '';
  bool get hasContent =>
      plain.isNotEmpty ||
      html?.isNotEmpty == true ||
      image?.isNotEmpty == true ||
      data != null;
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
    this.availableTypes,
  });
  final bool canRead, canWrite, canReadImage, canWriteImage, canReadHtml;
  final Set<String>? availableTypes;
  bool get supported => canRead || canWrite;
}

abstract class ClipboardProvider {
  ClipboardCapabilities get capabilities;
  Future<void> write(ClipboardContent content, {WriteOptions? options});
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
  VoidCallback onChange(ValueChanged<ClipboardChangeEvent> callback) => () {};
}

const clipboardBond = Bond<ClipboardProvider>('clipboard');

/// Copies [text] using [provider] (or the bonded [clipboardBond] provider when
/// available), falling back to [fallback] if the provider is missing or throws.
/// Never throws; returns `true` if either path succeeded.
Future<bool> copyTextWithFallback(
  String text, {
  ClipboardProvider? provider,
  bool Function(String text)? fallback,
}) async {
  final target =
      provider ?? (isBonded(clipboardBond) ? getProvider(clipboardBond) : null);
  if (target != null) {
    try {
      await target.writeText(text);
      return true;
    } catch (_) {
      // Fall through to legacy/fallback copy below.
    }
  }
  if (fallback != null) {
    try {
      return fallback(text);
    } catch (_) {
      return false;
    }
  }
  return false;
}

/// Returns `true` when the clipboard's plain text exactly equals [text].
/// Returns `false` if reading fails or no provider is bonded.
Future<bool> isTextInClipboard(
  String text, {
  ClipboardProvider? provider,
}) async {
  final target =
      provider ?? (isBonded(clipboardBond) ? getProvider(clipboardBond) : null);
  if (target == null) return false;
  try {
    return (await target.readText()) == text;
  } catch (_) {
    return false;
  }
}

class SystemClipboard extends ClipboardProvider {
  @override
  ClipboardCapabilities get capabilities => const ClipboardCapabilities(
    canRead: true,
    canWrite: true,
    availableTypes: {'text/plain'},
  );
  @override
  Future<void> write(ClipboardContent content, {WriteOptions? options}) {
    if (content.image != null && content.plain.isEmpty)
      throw UnsupportedError(
        'Image clipboard requires a rich clipboard provider',
      );
    final raw = content.data;
    final text = content.plain.isNotEmpty
        ? content.plain
        : (raw != null && raw.value is String ? raw.value as String : '');
    return Clipboard.setData(ClipboardData(text: text));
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
