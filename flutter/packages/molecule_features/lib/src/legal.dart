import 'dart:async';
import 'dart:convert';

import 'package:html/dom.dart' as dom;
import 'package:html/parser.dart' show parseFragment;
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum LegalKind {
  privacy('privacyPolicy', 'Privacy Policy'),
  terms('termsOfService', 'Terms of Service');

  const LegalKind(this.module, this.fallback);
  final String module, fallback;
  String get title => t('footer.$module', defaultValue: fallback);
}

typedef LegalLoader = FutureOr<void> Function(String key);

class LegalPageSection extends StatelessWidget {
  const LegalPageSection({
    super.key,
    required this.title,
    required this.child,
    this.gap,
  });
  final Widget title, child;
  final double? gap;
  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    mainAxisSize: MainAxisSize.min,
    spacing: gap ?? MoleculeTheme.of(context).gap,
    children: [
      Semantics(
        header: true,
        child: DefaultTextStyle.merge(
          style: Theme.of(context).textTheme.titleLarge,
          child: title,
        ),
      ),
      child,
    ],
  );
}

class ContentPageShell extends StatelessWidget {
  const ContentPageShell({
    super.key,
    this.eyebrow,
    this.title,
    this.subtitle,
    this.header,
    this.footer,
    required this.child,
    this.bare = false,
    this.maxWidth,
    this.gap,
  });
  final Widget? eyebrow, title, subtitle, header, footer;
  final Widget child;
  final bool bare;
  final double? maxWidth, gap;
  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context),
        styles = Theme.of(context).textTheme;
    final body = Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      mainAxisSize: MainAxisSize.min,
      spacing: gap ?? tokens.gap,
      children: [
        if (eyebrow != null)
          DefaultTextStyle.merge(style: styles.labelMedium, child: eyebrow!),
        if (title != null)
          Semantics(
            header: true,
            child: DefaultTextStyle.merge(
              style: styles.headlineLarge,
              child: title!,
            ),
          ),
        if (subtitle != null)
          DefaultTextStyle.merge(style: styles.titleMedium, child: subtitle!),
        child,
      ],
    );
    return SingleChildScrollView(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          ?header,
          Center(
            child: ConstrainedBox(
              constraints: BoxConstraints(
                maxWidth: maxWidth ?? tokens.contentWidth,
              ),
              child: Padding(
                padding: EdgeInsets.all(tokens.gap),
                child: bare
                    ? body
                    : Card(
                        child: Padding(
                          padding: EdgeInsets.all(tokens.gap),
                          child: body,
                        ),
                      ),
              ),
            ),
          ),
          ?footer,
        ],
      ),
    );
  }
}

class LegalPageLayout extends StatelessWidget {
  const LegalPageLayout({
    super.key,
    required this.kind,
    this.titleKey,
    this.titleDefault,
    this.introKey,
    this.introDefault,
    this.child,
    this.gap,
    this.maxWidth,
  });
  final LegalKind kind;
  final String? titleKey, titleDefault, introKey, introDefault;
  final Widget? child;
  final double? gap, maxWidth;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final title = t(
        titleKey ?? '${kind.name}.title',
        defaultValue:
            titleDefault ?? (kind == LegalKind.privacy ? 'Privacy' : 'Terms'),
      );
      return ContentPageShell(
        bare: true,
        title: Text(title),
        gap: gap,
        maxWidth: maxWidth,
        child:
            child ??
            Text(
              t(
                introKey ?? '${kind.name}.intro',
                defaultValue:
                    introDefault ??
                    t(
                      'footer.legalNotConfigured',
                      defaultValue: 'This content has not been configured yet. The app owner must provide it.',
                    ),
              ),
            ),
      );
    },
  );
}

class PrivacyPage extends LegalPageLayout {
  const PrivacyPage({
    super.key,
    super.titleKey,
    super.titleDefault,
    super.introKey,
    super.introDefault,
    super.child,
    super.gap,
    super.maxWidth,
  }) : super(kind: LegalKind.privacy);
}

class TermsPage extends LegalPageLayout {
  const TermsPage({
    super.key,
    super.titleKey,
    super.titleDefault,
    super.introKey,
    super.introDefault,
    super.child,
    super.gap,
    super.maxWidth,
  }) : super(kind: LegalKind.terms);
}

/// The locale packs use paragraphs, strong emphasis, headings and lists.
/// Render those as native text. Never execute embedded HTML or load media.
class LegalDocument extends StatefulWidget {
  const LegalDocument({
    super.key,
    required this.kind,
    this.appName = '',
    this.loader,
  });
  final LegalKind kind;
  final String appName;
  final LegalLoader? loader;
  @override
  State<LegalDocument> createState() => _LegalDocumentState();
}

class _LegalDocumentState extends State<LegalDocument> {
  late Future<void> ready = load();
  Future<void> load() =>
      Future.sync(() => (widget.loader ?? loadContent)(widget.kind.module));
  @override
  void didUpdateWidget(LegalDocument oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.kind != widget.kind || oldWidget.loader != widget.loader)
      ready = load();
  }

  @override
  Widget build(BuildContext context) => FutureBuilder(
    future: ready,
    builder: (context, snapshot) {
      if (snapshot.connectionState != ConnectionState.done)
        return const Center(child: CircularProgressIndicator());
      return ListenableBuilder(
        listenable: translations,
        builder: (context, _) {
          final html = t(
            'content.${widget.kind.module}',
            module: widget.kind.module,
            values: {'appName': htmlEscape.convert(widget.appName)},
            defaultValue: '',
          );
          final tree = parseFragment(html);
          for (final el in tree.querySelectorAll(
            'script,style,template,iframe,object',
          )) {
            el.remove();
          }
          if (tree.text?.trim().isEmpty != false && !html.contains('&nbsp;'))
            return Text(
              t(
                'footer.legalNotConfigured',
                defaultValue: 'This content has not been configured yet. The app owner must provide it.',
              ),
            );
          final tokens = MoleculeTheme.of(context),
              styles = Theme.of(context).textTheme;
          InlineSpan span(dom.Node node) {
            if (node is dom.Text) return TextSpan(text: node.data);
            if (node is! dom.Element) return const TextSpan();
            if (node.localName == 'br') return const TextSpan(text: '\n');
            return TextSpan(
              style: switch (node.localName) {
                'strong' || 'b' => styles.titleMedium,
                'i' || 'em' => styles.bodyMedium?.copyWith(
                  fontStyle: FontStyle.italic,
                ),
                _ => null,
              },
              children: node.nodes.map(span).toList(),
            );
          }

          Iterable<Widget> blocks(dom.Node parent) sync* {
            for (final node in parent.nodes) {
              if (node is dom.Text && node.data.trim().isEmpty) continue;
              final tag = node is dom.Element ? node.localName : null;
              if ({'ul', 'ol', 'section', 'div'}.contains(tag)) {
                yield* blocks(node);
                continue;
              }
              final heading = {
                'h1',
                'h2',
                'h3',
                'h4',
                'h5',
                'h6',
              }.contains(tag);
              final text = Text.rich(
                span(node),
                style: heading ? styles.titleLarge : styles.bodyMedium,
              );
              yield heading
                  ? Semantics(header: true, child: text)
                  : tag == 'li'
                  ? Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      spacing: tokens.smallGap,
                      children: [
                        const Text('•'),
                        Expanded(child: text),
                      ],
                    )
                  : text;
            }
          }

          return SelectionArea(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              spacing: tokens.gap,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: blocks(tree).toList(),
            ),
          );
        },
      );
    },
  );
}

class LegalContentPage extends StatelessWidget {
  const LegalContentPage({
    super.key,
    required this.kind,
    this.appName = '',
    this.header,
    this.footer,
    this.loader,
    this.eyebrowKey = 'nav.legal',
    this.eyebrowDefault = 'Legal',
  });
  final LegalKind kind;
  final String appName, eyebrowKey, eyebrowDefault;
  final Widget? header, footer;
  final LegalLoader? loader;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) => ContentPageShell(
      header: header,
      footer: footer,
      eyebrow: Text(t(eyebrowKey, defaultValue: eyebrowDefault)),
      title: Text(kind.title),
      child: LegalDocument(kind: kind, appName: appName, loader: loader),
    ),
  );
}

Future<void> showLegalModal(
  BuildContext context,
  LegalKind kind, {
  String appName = '',
  LegalLoader? loader,
}) => showDialog<void>(
  context: context,
  builder: (context) => AlertDialog(
    scrollable: true,
    title: Text(kind.title),
    content: LegalDocument(kind: kind, appName: appName, loader: loader),
    actions: [const CloseButton()],
  ),
);

class LegalModalLinks extends StatelessWidget {
  const LegalModalLinks({
    super.key,
    this.appName = '',
    this.loader,
    this.only,
    this.privacyLabel,
    this.termsLabel,
  });
  final String appName;
  final LegalKind? only;
  final Widget? privacyLabel, termsLabel;
  final LegalLoader? loader;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) => Wrap(
      children: [
        for (final kind in LegalKind.values)
          if (only == null || only == kind)
            TextButton(
              onPressed: () => showLegalModal(
                context,
                kind,
                appName: appName,
                loader: loader,
              ),
              child:
                  (kind == LegalKind.privacy ? privacyLabel : termsLabel) ??
                  Text(kind.title),
            ),
      ],
    ),
  );
}

class AppFooter extends StatelessWidget {
  const AppFooter({
    super.key,
    required this.appName,
    required this.aboutHref,
    required this.navigate,
    this.version = '1.0.0',
    this.legalRoutes = false,
    this.privacyTo = '/privacy',
    this.termsTo = '/terms',
    this.loader,
  });
  final String appName, aboutHref, version, privacyTo, termsTo;

  /// The host routes internal paths and delegates HTTPS links to its launcher.
  final ValueChanged<String> navigate;
  final bool legalRoutes;
  final LegalLoader? loader;
  Future<void> language(BuildContext context) async {
    final choices = translations.locales.toList()
      ..sort((a, b) => (a.name ?? a.code).compareTo(b.name ?? b.code));
    await showDialog<void>(
      context: context,
      builder: (context) => SimpleDialog(
        title: Text(t('footer.language', defaultValue: 'Language')),
        children: [
          for (final choice in choices)
            SimpleDialogOption(
              onPressed: () async {
                await setLocale(choice.code);
                if (context.mounted) Navigator.pop(context);
              },
              child: Semantics(
                selected: choice.code == translations.locale,
                child: Text(choice.name ?? choice.code),
              ),
            ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final locale = translations.locales
          .where((l) => l.code == translations.locale)
          .firstOrNull;
      return Semantics(
        container: true,
        child: Wrap(
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            TextButton(
              onPressed: () => navigate(aboutHref),
              child: Text(
                t(
                  'footer.about',
                  values: {'appName': appName},
                  defaultValue: 'About {{appName}}',
                ),
              ),
            ),
            if (legalRoutes)
              for (final kind in LegalKind.values)
                TextButton(
                  onPressed: () =>
                      navigate(kind == LegalKind.privacy ? privacyTo : termsTo),
                  child: Text(kind.title),
                )
            else
              LegalModalLinks(appName: appName, loader: loader),
            TextButton.icon(
              onPressed: () => language(context),
              icon: const Icon(Icons.language),
              label: Text(
                locale?.name ?? translations.locale,
                semanticsLabel: t('footer.language', defaultValue: 'Language'),
              ),
            ),
            Text(
              t(
                'footer.version',
                values: {'version': version.isEmpty ? '1.0.0' : version},
                defaultValue: 'v{{version}}',
              ),
            ),
          ],
        ),
      );
    },
  );
}
