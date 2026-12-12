import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum AnnouncementKind { info, success, warning, error, promo }

class AnnouncementBar extends StatefulWidget {
  const AnnouncementBar({
    super.key,
    required this.child,
    this.kind = AnnouncementKind.info,
    this.visible,
    this.dismissible = true,
    this.icon,
    this.actionLabel,
    this.href,
    this.onAction,
    this.navigate,
    this.onDismiss,
  });
  final Widget child;
  final Widget? icon, actionLabel;
  final String? href;
  final ValueChanged<String>? navigate;
  final AnnouncementKind kind;
  final bool? visible;
  final bool dismissible;
  final VoidCallback? onDismiss, onAction;
  @override
  State<AnnouncementBar> createState() => _AnnouncementState();
}

void _open(BuildContext context, String route, ValueChanged<String>? navigate) {
  if (navigate != null) {
    navigate(route);
  } else {
    Navigator.of(context).pushNamed(route);
  }
}

class _AnnouncementState extends State<AnnouncementBar> {
  bool visible = true;
  @override
  Widget build(BuildContext context) {
    if (!(widget.visible ?? visible)) return const SizedBox.shrink();
    final colors = Theme.of(context).colorScheme;
    final (background, foreground) = switch (widget.kind) {
      AnnouncementKind.info => (
        colors.secondaryContainer,
        colors.onSecondaryContainer,
      ),
      AnnouncementKind.success => (
        colors.tertiaryContainer,
        colors.onTertiaryContainer,
      ),
      AnnouncementKind.error => (colors.error, colors.onError),
      AnnouncementKind.warning => (
        colors.errorContainer,
        colors.onErrorContainer,
      ),
      AnnouncementKind.promo => (
        colors.primaryContainer,
        colors.onPrimaryContainer,
      ),
    };
    final gap = MoleculeTheme.of(context).smallGap;
    return Semantics(
      liveRegion: true,
      child: Material(
        color: background,
        child: Padding(
          padding: EdgeInsets.all(gap),
          child: DefaultTextStyle.merge(
            style: Theme.of(context).textTheme.bodyMedium
                ?.copyWith(color: foreground),
            child: IconTheme.merge(
              data: IconThemeData(color: foreground),
              child: Wrap(
                crossAxisAlignment: WrapCrossAlignment.center,
                spacing: gap,
                children: [
                  ?widget.icon,
                  widget.child,
                  if (widget.actionLabel != null)
                    TextButton(
                      style: TextButton.styleFrom(foregroundColor: foreground),
                      onPressed: () {
                        widget.onAction?.call();
                        if (widget.href != null && mounted)
                          _open(context, widget.href!, widget.navigate);
                      },
                      child: widget.actionLabel!,
                    ),
                  if (widget.dismissible)
                    IconButton(
                      color: foreground,
                      tooltip: t(
                        'announcement.dismiss',
                        defaultValue: 'Dismiss',
                      ),
                      onPressed: () {
                        if (widget.visible == null)
                          setState(() => visible = false);
                        widget.onDismiss?.call();
                      },
                      icon: const Icon(Icons.close),
                    ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class CookieCategory {
  const CookieCategory({
    required this.id,
    required this.label,
    this.description,
    this.required = false,
    this.defaultEnabled = false,
  });
  final String id;
  final Widget label;
  final Widget? description;
  final bool required, defaultEnabled;
}

class CookieBanner extends StatefulWidget {
  const CookieBanner({
    super.key,
    this.categories = const [],
    this.title,
    this.description,
    this.policyHref,
    this.navigate,
    this.visible = true,
    this.onAcceptAll,
    this.onRejectAll,
    this.onSave,
    this.onDismiss,
  });
  final List<CookieCategory> categories;
  final Widget? title, description;
  final String? policyHref;
  final ValueChanged<String>? navigate;
  final bool visible;
  final VoidCallback? onAcceptAll, onRejectAll, onDismiss;
  final ValueChanged<Map<String, bool>>? onSave;
  @override
  State<CookieBanner> createState() => _CookieState();
}

class _CookieState extends State<CookieBanner> {
  bool details = false;
  final choices = <String, bool>{};
  bool enabled(CookieCategory item) =>
      item.required || (choices[item.id] ?? item.defaultEnabled);
  void finish(VoidCallback? action) {
    action?.call();
    widget.onDismiss?.call();
  }

  @override
  Widget build(BuildContext context) {
    if (!widget.visible) return const SizedBox.shrink();
    final theme = MoleculeTheme.of(context);
    return Card(
      child: Padding(
        padding: EdgeInsets.all(theme.gap),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: theme.smallGap,
          children: [
            Semantics(
              header: true,
              child:
                  widget.title ??
                  Text(
                    t('cookieBanner.title', defaultValue: 'Cookie preferences'),
                    style: Theme.of(context).textTheme.titleMedium,
                  ),
            ),
            widget.description ??
                Text(
                  t(
                    'cookieBanner.description',
                    defaultValue: 'We use cookies to improve your experience and analyse traffic.',
                  ),
                ),
            if (widget.policyHref != null)
              TextButton(
                onPressed: () =>
                    _open(context, widget.policyHref!, widget.navigate),
                child: Text(
                  t('cookieBanner.learnMore', defaultValue: 'Learn more'),
                ),
              ),
            if (details)
              for (final c in widget.categories)
                SwitchListTile(
                  key: ValueKey(c.id),
                  title: c.label,
                  subtitle: c.description,
                  value: enabled(c),
                  onChanged: c.required
                      ? null
                      : (v) => setState(() => choices[c.id] = v),
                ),
            Wrap(
              spacing: theme.smallGap,
              children: [
                if (widget.categories.isNotEmpty)
                  TextButton(
                    onPressed: () => setState(() => details = !details),
                    child: Text(
                      details
                          ? t(
                              'cookieBanner.hideDetails',
                              defaultValue: 'Hide details',
                            )
                          : t(
                              'cookieBanner.customize',
                              defaultValue: 'Customize',
                            ),
                    ),
                  ),
                TextButton(
                  onPressed: () => finish(widget.onRejectAll),
                  child: Text(
                    t('cookieBanner.reject', defaultValue: 'Reject all'),
                  ),
                ),
                if (details &&
                    widget.categories.isNotEmpty &&
                    widget.onSave != null)
                  OutlinedButton(
                    onPressed: () => finish(
                      () => widget.onSave!({
                        for (final c in widget.categories) c.id: enabled(c),
                      }),
                    ),
                    child: Text(
                      t('cookieBanner.save', defaultValue: 'Save preferences'),
                    ),
                  ),
                FilledButton(
                  onPressed: () => finish(widget.onAcceptAll),
                  child: Text(
                    t('cookieBanner.accept', defaultValue: 'Accept all'),
                  ),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}
