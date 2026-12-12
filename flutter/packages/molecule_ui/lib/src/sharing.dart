import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart' hide Card;
import 'package:molecule_core/molecule_core.dart';
import 'package:url_launcher/url_launcher.dart';

import 'controls.dart';

typedef ClipboardWriter = Future<void> Function(String);
Future<void> _write(String value) =>
    Clipboard.setData(ClipboardData(text: value));

class CopyButton extends StatefulWidget {
  const CopyButton(
    this.value, {
    super.key,
    this.onCopy,
    this.write = _write,
    this.feedback = const Duration(milliseconds: 1500),
    this.prefix = 'copyLink',
    this.small = true,
  });
  final String value, prefix;
  final VoidCallback? onCopy;
  final Duration feedback;
  final ClipboardWriter write;
  final bool small;
  @override
  State<CopyButton> createState() => CopyButtonState();
}

class CopyButtonState extends State<CopyButton> {
  bool copied = false;
  Timer? timer;
  int revision = 0;
  @override
  void didUpdateWidget(CopyButton oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.value != widget.value) {
      revision++;
      timer?.cancel();
      copied = false;
    }
  }

  @override
  void dispose() {
    timer?.cancel();
    super.dispose();
  }

  Future<void> copy() async {
    final id = ++revision;
    try {
      await widget.write(widget.value);
    } catch (_) {
      if (mounted && id == revision) setState(() => copied = false);
      return;
    }
    if (!mounted || id != revision) return;
    timer?.cancel();
    setState(() => copied = true);
    timer = Timer(widget.feedback, () {
      if (mounted) setState(() => copied = false);
    });
    widget.onCopy?.call();
  }

  @override
  Widget build(BuildContext context) => Semantics(
    liveRegion: true,
    child: OutlinedButton(
      onPressed: copy,
      style: OutlinedButton.styleFrom(
        visualDensity: widget.small
            ? VisualDensity.compact
            : VisualDensity.standard,
      ),
      child: Text(
        copied
            ? t('${widget.prefix}.copied', defaultValue: 'Copied!')
            : t('${widget.prefix}.copy', defaultValue: 'Copy'),
      ),
    ),
  );
}

class CopyLinkField extends StatefulWidget {
  const CopyLinkField(
    this.value, {
    super.key,
    this.label,
    this.write = _write,
    this.onCopy,
    this.small = true,
    this.feedback = const Duration(milliseconds: 1500),
  });
  final String value;
  final String? label;
  final ClipboardWriter write;
  final VoidCallback? onCopy;
  final Duration feedback;
  final bool small;
  @override
  State<CopyLinkField> createState() => _LinkFieldState();
}

class _LinkFieldState extends State<CopyLinkField> {
  late final controller = TextEditingController(text: widget.value);
  @override
  void didUpdateWidget(CopyLinkField oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.value != oldWidget.value) controller.text = widget.value;
  }

  @override
  void dispose() {
    controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Row(
    spacing: MoleculeTheme.of(context).smallGap,
    children: [
      Expanded(
        child: TextField(
          controller: controller,
          readOnly: true,
          decoration: InputDecoration(
            labelText:
                widget.label ?? t('copyLink.field', defaultValue: 'Link'),
            isDense: widget.small,
          ),
          onTap: () {
            controller.selection = TextSelection(
              baseOffset: 0,
              extentOffset: controller.text.length,
            );
          },
        ),
      ),
      CopyButton(
        widget.value,
        onCopy: widget.onCopy,
        write: widget.write,
        small: widget.small,
        feedback: widget.feedback,
      ),
    ],
  );
}

class ShareLinkCard extends StatelessWidget {
  const ShareLinkCard({
    super.key,
    required this.url,
    this.title,
    this.description,
    this.qr,
    this.showQR = false,
    this.protected = false,
    this.onProtect,
    this.protectLabel,
    this.write = _write,
  });
  final String url;
  final Widget? title, description, qr, protectLabel;
  final bool showQR, protected;
  final ValueChanged<bool>? onProtect;
  final ClipboardWriter write;
  @override
  Widget build(BuildContext context) {
    final fallback = t(
      'shareLink.passwordProtect',
      defaultValue: 'Password protect',
    );
    final label = protectLabel;
    return Card(
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        spacing: MoleculeTheme.of(context).gap,
        children: [
          if (title != null) Semantics(header: true, child: title!),
          ?description,
          CopyLinkField(
            url,
            write: write,
            label: t('shareLinkCard.aria.url', defaultValue: 'Share link'),
          ),
          if (showQR && qr != null) Center(child: qr),
          if (onProtect != null)
            SwitchListTile.adaptive(
              title:
                  label == null ||
                      label is Text && (label.data?.trim().isEmpty ?? false)
                  ? Text(fallback)
                  : label,
              value: protected,
              onChanged: onProtect,
            ),
        ],
      ),
    );
  }
}

enum SocialPlatform { twitter, x, linkedin, facebook, reddit, email, copy }

Uri socialShareUri(SocialPlatform platform, String url, [String title = '']) {
  final u = Uri.encodeComponent(url), s = Uri.encodeComponent(title);
  return Uri.parse(switch (platform) {
    SocialPlatform.twitter ||
    SocialPlatform.x => 'https://twitter.com/intent/tweet?url=$u&text=$s',
    SocialPlatform.linkedin =>
      'https://www.linkedin.com/sharing/share-offsite/?url=$u',
    SocialPlatform.facebook =>
      'https://www.facebook.com/sharer/sharer.php?u=$u',
    SocialPlatform.reddit => 'https://www.reddit.com/submit?url=$u&title=$s',
    SocialPlatform.email => 'mailto:?subject=$s&body=$u',
    SocialPlatform.copy => url,
  });
}

class SocialShareButtons extends StatelessWidget {
  const SocialShareButtons(
    this.url, {
    super.key,
    this.title = '',
    this.platforms = const [
      SocialPlatform.twitter,
      SocialPlatform.linkedin,
      SocialPlatform.facebook,
      SocialPlatform.copy,
    ],
    this.small = true,
    this.write = _write,
    this.open,
  });
  final String url, title;
  final List<SocialPlatform> platforms;
  final bool small;
  final ClipboardWriter write;
  final ValueChanged<Uri>? open;
  @override
  Widget build(BuildContext context) => Wrap(
    spacing: MoleculeTheme.of(context).smallGap,
    children: [
      for (final platform in platforms)
        if (platform == SocialPlatform.copy)
          CopyButton(url, prefix: 'share', write: write, small: small)
        else
          OutlinedButton(
            style: OutlinedButton.styleFrom(
              visualDensity: small
                  ? VisualDensity.compact
                  : VisualDensity.standard,
            ),
            onPressed: () async {
              final uri = socialShareUri(platform, url, title);
              if (open != null) {
                open!(uri);
              } else {
                await launchUrl(uri, mode: LaunchMode.externalApplication);
              }
            },
            child: Text(
              t(
                'share.${platform.name}',
                defaultValue: const [
                  'Twitter',
                  'X',
                  'LinkedIn',
                  'Facebook',
                  'Reddit',
                  'Email',
                  'Copy',
                ][platform.index],
              ),
            ),
          ),
    ],
  );
}

class SafeLink extends StatelessWidget {
  const SafeLink({
    super.key,
    required this.to,
    required this.child,
    required this.onNavigate,
    this.currentPath,
  });
  final String to;
  final String? currentPath;
  final Widget child;
  final ValueChanged<String> onNavigate;
  @override
  Widget build(BuildContext context) {
    final path = currentPath ?? ModalRoute.of(context)?.settings.name;
    final destination = path != null && (to == path || to == '$path/')
        ? '${to.replaceFirst(RegExp(r"/$"), "")}#top'
        : to;
    return Semantics(
      link: true,
      child: TextButton(onPressed: () => onNavigate(destination), child: child),
    );
  }
}

enum EmbedLanguage { html, react, iframe }

String substituteTemplate(String template, Map<String, Object?> values) =>
    template.replaceAllMapped(RegExp(r'\{\{\s*(width|height|theme)\s*\}\}'), (
      m,
    ) {
      final value = values[m[1]];
      return value is String
          ? value
          : value is num && m[1] != 'theme'
          ? '${value}px'
          : '';
    });

class EmbedSnippet extends StatelessWidget {
  const EmbedSnippet(
    this.template, {
    super.key,
    this.values = const {},
    this.onChange,
    this.language = EmbedLanguage.html,
    this.heading,
    this.eyebrow,
    this.onCopy,
    this.feedback = const Duration(milliseconds: 1500),
    this.width = false,
    this.height = false,
    this.theme = false,
    this.options,
    this.write = _write,
  });
  final String template;
  final Map<String, Object?> values;
  final ValueChanged<Map<String, Object?>>? onChange;
  final EmbedLanguage language;
  final String? heading, eyebrow;
  final ValueChanged<String>? onCopy;
  final Duration feedback;
  final bool width, height, theme;
  final Map<String, String>? options;
  final ClipboardWriter write;
  @override
  Widget build(BuildContext context) {
    final code = substituteTemplate(template, values);
    final choices =
        options ??
        {
          for (final label in ['Light', 'Dark', 'Auto'])
            label.toLowerCase(): t(
              'embedSnippet.theme.${label.toLowerCase()}',
              defaultValue: label,
            ),
        };
    void update(String field, String? value) =>
        onChange?.call({...values, field: value});
    return Semantics(
      container: true,
      explicitChildNodes: true,
      label: t(
        'embedSnippet.aria.region',
        values: {'language': language.name},
        defaultValue: 'Embed code ({{language}})',
      ),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        spacing: MoleculeTheme.of(context).smallGap,
        children: [
          Text(
            eyebrow ??
                t('embedSnippet.eyebrow', defaultValue: 'Copy embed code'),
            style: Theme.of(context).textTheme.labelSmall,
          ),
          Semantics(
            header: true,
            child: Text(
              heading ?? t('embedSnippet.heading', defaultValue: 'Embed code'),
              style: Theme.of(context).textTheme.titleMedium,
            ),
          ),
          for (final key in [if (width) 'width', if (height) 'height'])
            _DimensionField(
              key: ValueKey(key),
              label: t(
                'embedSnippet.controls.$key',
                defaultValue: key == 'width' ? 'Width' : 'Height',
              ),
              value: values[key]?.toString() ?? '',
              onChanged: (v) => update(key, v),
            ),
          if (theme || options != null)
            DropdownButton<String>(
              hint: Text(
                t('embedSnippet.controls.theme', defaultValue: 'Theme'),
              ),
              value: choices.containsKey(values['theme'])
                  ? values['theme'] as String
                  : null,
              items: [
                for (final option in choices.entries)
                  DropdownMenuItem(
                    value: option.key,
                    child: Text(option.value),
                  ),
              ],
              onChanged: (v) => update('theme', v),
            ),
          SelectableText(code),
          CopyButton(
            code,
            write: write,
            feedback: feedback,
            prefix: 'embedSnippet',
            onCopy: () => onCopy?.call(code),
          ),
        ],
      ),
    );
  }
}

class _DimensionField extends StatefulWidget {
  const _DimensionField({
    super.key,
    required this.value,
    required this.onChanged,
    required this.label,
  });
  final String value, label;
  final ValueChanged<String> onChanged;
  @override
  State<_DimensionField> createState() => _DimensionState();
}

class _DimensionState extends State<_DimensionField> {
  late final controller = TextEditingController(text: widget.value);
  @override
  void didUpdateWidget(_DimensionField oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (controller.text != widget.value) controller.text = widget.value;
  }

  @override
  void dispose() {
    controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => TextField(
    controller: controller,
    decoration: InputDecoration(labelText: widget.label),
    onChanged: widget.onChanged,
  );
}
