import 'package:flutter_markdown_plus/flutter_markdown_plus.dart' as fm;
import 'package:material_ui/material_ui.dart';

import 'markdown.dart';

/// Native Flutter widget equivalent to `@molecule/app-markdown-react-markdown`'s `<MarkdownContent>`.
/// Safely filters link URLs through [isSafeMarkdownUrl] and renders using Flutter typography
/// without interpreting raw HTML.
class MarkdownContent extends StatelessWidget {
  const MarkdownContent(
    this.content, {
    super.key,
    this.gfm = true,
    this.breaks = false,
    this.linkTarget,
    this.onTapLink,
    this.selectable = false,
  });

  final String content;
  final bool gfm;
  final bool breaks;
  final LinkTarget? linkTarget;
  final void Function(String url, String? title)? onTapLink;
  final bool selectable;

  @override
  Widget build(BuildContext context) {
    final normalized = breaks ? content.replaceAll('\n', '  \n') : content;
    return fm.MarkdownBody(
      data: normalized,
      selectable: selectable,
      softLineBreak: breaks,
      onTapLink: (text, href, title) {
        if (href == null || !isSafeMarkdownUrl(href)) return;
        onTapLink?.call(href, title);
      },
    );
  }
}
