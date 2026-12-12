import 'dart:ui' show Rect;

import 'package:flutter/foundation.dart';
import 'package:mime/mime.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:share_plus/share_plus.dart' as native;

enum SocialDestination {
  twitter,
  facebook,
  linkedin,
  whatsapp,
  telegram,
  email,
  reddit,
}

Uri socialUrl(
  SocialDestination target, {
  String text = '',
  String? url,
  String subject = '',
}) {
  final (base, query) = switch (target) {
    SocialDestination.twitter => (
      'https://twitter.com/intent/tweet',
      {'text': text, if (url != null && url.isNotEmpty) 'url': url},
    ),
    SocialDestination.facebook => (
      'https://www.facebook.com/sharer/sharer.php',
      {'u': url ?? ''},
    ),
    SocialDestination.linkedin => (
      'https://www.linkedin.com/sharing/share-offsite/',
      {'url': url ?? ''},
    ),
    SocialDestination.whatsapp => ('https://wa.me/', {'text': text}),
    SocialDestination.telegram => (
      'https://t.me/share/url',
      {'url': url ?? '', if (text.isNotEmpty) 'text': text},
    ),
    SocialDestination.reddit => (
      'https://www.reddit.com/submit',
      {'url': url ?? '', 'title': text},
    ),
    SocialDestination.email => ('mailto:', {'subject': subject, 'body': text}),
  };
  return Uri.parse(base).replace(queryParameters: query);
}

String shareMimeType(String filename) => filename.toLowerCase().endsWith('.xml')
    ? 'application/xml'
    : lookupMimeType(filename.toLowerCase()) ?? 'application/octet-stream';

class ShareFile {
  const ShareFile(this.path, {this.mimeType, this.name});
  final String path;
  final String? mimeType, name;
}

class ShareOptions {
  const ShareOptions({
    this.title,
    this.text,
    this.url,
    this.dialogTitle,
    this.files = const [],
    this.origin,
  });
  final String? title, text, dialogTitle;
  final Uri? url;
  final List<ShareFile> files;
  final Rect? origin;
}

typedef ShareCapabilities = ({
  bool supported,
  bool fileSharing,
  bool multipleFiles,
});
typedef ShareResult = ({bool completed, String? activityType, String? error});

abstract interface class ShareProvider {
  Future<ShareResult> share(ShareOptions options);
  ShareCapabilities get capabilities;
}

abstract interface class TitleShareProvider implements ShareProvider {}

const shareBond = Bond<ShareProvider>('share');

extension ShareActions on ShareProvider {
  bool get canShare => capabilities.supported;
  bool canShareContent(ShareOptions options) {
    final files = options.files;
    return canShare &&
        ((options.title?.isNotEmpty == true && this is TitleShareProvider) ||
            options.text?.isNotEmpty == true ||
            options.url != null ||
            files.isNotEmpty) &&
        (files.isEmpty || capabilities.fileSharing) &&
        (files.length <= 1 || capabilities.multipleFiles) &&
        files.every((f) => f.path.isNotEmpty);
  }

  Future<ShareResult> shareText(String text, {String? title, Rect? origin}) =>
      share(ShareOptions(text: text, title: title, origin: origin));
  Future<ShareResult> shareUrl(Uri url, {String? title, Rect? origin}) =>
      share(ShareOptions(url: url, title: title, origin: origin));
  Future<ShareResult> shareFiles(
    List<ShareFile> files, {
    String? text,
    String? title,
    String? dialogTitle,
    Uri? url,
    Rect? origin,
  }) => share(
    ShareOptions(
      files: files,
      text: text,
      title: title,
      dialogTitle: dialogTitle,
      url: url,
      origin: origin,
    ),
  );
}

class NativeShare implements ShareProvider {
  NativeShare({Future<native.ShareResult> Function(native.ShareParams)? send})
    : _send = send ?? native.SharePlus.instance.share;
  final Future<native.ShareResult> Function(native.ShareParams) _send;
  @override
  ShareCapabilities get capabilities {
    final supported = kIsWeb || defaultTargetPlatform != TargetPlatform.fuchsia;
    final files =
        supported && (kIsWeb || defaultTargetPlatform != TargetPlatform.linux);
    return (supported: supported, fileSharing: files, multipleFiles: files);
  }

  @override
  Future<ShareResult> share(ShareOptions options) async {
    if (!canShareContent(options))
      return (
        completed: false,
        activityType: null,
        error: t(
          'share.error.unsupported',
          defaultValue: 'This content cannot be shared.',
        ),
      );
    final files = options.files;
    final uriOnly =
        options.url != null &&
        options.text?.isNotEmpty != true &&
        files.isEmpty;
    final text = [
      if (options.text?.isNotEmpty == true) options.text!,
      if (options.url != null && !uriOnly) options.url.toString(),
    ].join('\n');
    try {
      final result = await _send(
        native.ShareParams(
          title: options.dialogTitle ?? options.title,
          subject: options.title,
          sharePositionOrigin: options.origin,
          uri: uriOnly ? options.url : null,
          text: text.isEmpty ? null : text,
          files: files.isEmpty
              ? null
              : [
                  for (final f in files)
                    native.XFile(
                      f.path,
                      mimeType: f.mimeType ?? shareMimeType(f.path),
                      name: f.name,
                    ),
                ],
          fileNameOverrides: files.any((f) => f.name != null)
              ? [
                  for (final f in files)
                    f.name ?? f.path.split(RegExp(r'[/\\]')).last,
                ]
              : null,
        ),
      );
      final done = result.status == native.ShareResultStatus.success;
      return (
        completed: done,
        activityType: done && result.raw.isNotEmpty ? result.raw : null,
        error: result.status == native.ShareResultStatus.unavailable
            ? t(
                'share.error.unavailable',
                defaultValue: 'Sharing result unavailable.',
              )
            : null,
      );
    } catch (e) {
      return (
        completed: false,
        activityType: null,
        error: t(
          'share.error.failed',
          defaultValue: 'Could not share content.',
        ),
      );
    }
  }
}
