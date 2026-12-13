import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

extension LayoutTokens on MoleculeTheme {
  double get tablet =>
      (spec ?? createLightTheme()).pixels('breakpoints', 'tablet');
  double spacing(String name) =>
      (spec ?? createLightTheme()).pixels('spacing', name);
}

class AppShellLayout extends StatelessWidget {
  const AppShellLayout({
    super.key,
    required this.child,
    this.header,
    this.footer,
    this.maxWidth,
  });
  final Widget child;
  final Widget? header, footer;
  final double? maxWidth;
  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.stretch,
    children: [
      ?header,
      Expanded(
        child: Align(
          alignment: Alignment.topCenter,
          child: ConstrainedBox(
            constraints: BoxConstraints(
              maxWidth: maxWidth ?? MoleculeTheme.of(context).contentWidth,
            ),
            child: child,
          ),
        ),
      ),
      ?footer,
    ],
  );
}

class NavItem {
  const NavItem(this.id, this.to, this.label, {this.icon});
  final String id, to, label;
  final Widget? icon;
}

bool navItemActive(String pathname, String to) {
  final p = pathname.toLowerCase(), target = to.toLowerCase();
  return p == target ||
      (target != '/' &&
          p.startsWith(target.endsWith('/') ? target : '$target/'));
}

class TopNavLayout extends StatelessWidget {
  const TopNavLayout({
    super.key,
    required this.appName,
    required this.navItems,
    required this.pathname,
    required this.onNavigate,
    required this.child,
    this.logoTo = '/',
    this.userMenu,
    this.navAriaLabel,
  });
  final String appName, pathname, logoTo;
  final String? navAriaLabel;
  final List<NavItem> navItems;
  final ValueChanged<String> onNavigate;
  final Widget child;
  final Widget? userMenu;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return LayoutBuilder(
      builder: (context, c) {
        final compact = c.maxWidth < theme.tablet;
        return Column(
          children: [
            SafeArea(
              bottom: false,
              child: Row(
                children: [
                  Flexible(
                    child: TextButton(
                      onPressed: () => onNavigate(logoTo),
                      child: Text(appName, overflow: TextOverflow.ellipsis),
                    ),
                  ),
                  Expanded(
                    flex: 3,
                    child: Semantics(
                      container: true,
                      explicitChildNodes: true,
                      label:
                          navAriaLabel ??
                          t(
                            'topNavLayout.aria.primaryNavigation',
                            defaultValue: 'Primary navigation',
                          ),
                      child: SingleChildScrollView(
                        scrollDirection: Axis.horizontal,
                        child: Row(
                          children: [
                            for (final item in navItems)
                              Semantics(
                                link: true,
                                selected: navItemActive(pathname, item.to),
                                child: TextButton(
                                  key: ValueKey(item.id),
                                  onPressed: () => onNavigate(item.to),
                                  style: TextButton.styleFrom(
                                    backgroundColor:
                                        navItemActive(pathname, item.to)
                                        ? Theme.of(context)
                                              .colorScheme
                                              .secondaryContainer
                                        : null,
                                  ),
                                  child: Row(
                                    spacing: theme.smallGap,
                                    children: [
                                      if (item.icon != null)
                                        ExcludeSemantics(child: item.icon!),
                                      if (!compact || item.icon == null)
                                        Text(item.label)
                                      else
                                        Semantics(
                                          label: item.label,
                                          child: const SizedBox.shrink(),
                                        ),
                                    ],
                                  ),
                                ),
                              ),
                          ],
                        ),
                      ),
                    ),
                  ),
                  ?userMenu,
                ],
              ),
            ),
            Expanded(child: child),
          ],
        );
      },
    );
  }
}

class SidebarLayout extends StatelessWidget {
  const SidebarLayout({
    super.key,
    required this.appName,
    required this.navItems,
    required this.pathname,
    required this.onNavigate,
    required this.child,
    this.logoTo = '/',
    this.userMenu,
    this.themeToggle,
    this.navAriaLabel,
    this.width,
  });
  final String appName, pathname, logoTo;
  final String? navAriaLabel;
  final List<NavItem> navItems;
  final ValueChanged<String> onNavigate;
  final Widget child;
  final Widget? userMenu, themeToggle;
  final double? width;
  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context);
    NavItem? active;
    for (final item in navItems) {
      if ((pathname == item.to || pathname.startsWith('${item.to}/')) &&
          (active == null || item.to.length > active.to.length))
        active = item;
    }
    return LayoutBuilder(
      builder: (context, c) {
        final drawer = c.maxWidth < tokens.tablet;
        Widget sidebar(BuildContext inner) {
          void go(String path) {
            if (drawer) Navigator.of(inner).pop();
            onNavigate(
              path == pathname || path == '$pathname/'
                  ? '${path.replaceFirst(RegExp(r"/$"), "")}#top'
                  : path,
            );
          }

          return SafeArea(
            child: Column(
              children: [
                TextButton(onPressed: () => go(logoTo), child: Text(appName)),
                Expanded(
                  child: Semantics(
                    container: true,
                    explicitChildNodes: true,
                    label:
                        navAriaLabel ??
                        t(
                          'sidebarLayout.aria.primaryNavigation',
                          defaultValue: 'Primary navigation',
                        ),
                    child: ListView(
                      children: [
                        for (final item in navItems)
                          ListTile(
                            key: ValueKey(item.id),
                            selected: item == active,
                            title: Text(item.label),
                            leading: item.icon,
                            onTap: () => go(item.to),
                          ),
                      ],
                    ),
                  ),
                ),
                if (userMenu != null || themeToggle != null)
                  Wrap(children: [?userMenu, ?themeToggle]),
              ],
            ),
          );
        }

        if (drawer)
          return Scaffold(
            appBar: AppBar(title: Text(appName)),
            drawer: Drawer(child: Builder(builder: sidebar)),
            body: child,
          );
        return Row(
          children: [
            SizedBox(
              width: width ?? tokens.spacing('md') * 15,
              child: sidebar(context),
            ),
            Expanded(child: child),
          ],
        );
      },
    );
  }
}

class PageHeader extends StatelessWidget {
  const PageHeader({
    super.key,
    required this.title,
    this.subtitle,
    this.icon,
    this.breadcrumbs,
    this.actions,
    this.meta,
    this.extraBold = false,
    this.status,
  });
  final Widget title;
  final Widget? subtitle, icon, breadcrumbs, actions, meta, status;
  final bool extraBold;
  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context);
    final styles = Theme.of(context).textTheme;
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: tokens.smallGap,
      children: [
        ?breadcrumbs,
        Wrap(
          spacing: tokens.gap,
          runSpacing: tokens.smallGap,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            ?icon,
            Semantics(
              header: true,
              child: DefaultTextStyle.merge(
                style: styles.headlineMedium?.copyWith(
                  fontWeight: extraBold ? FontWeight.w800 : null,
                ),
                child: title,
              ),
            ),
            ?status,
            ?actions,
          ],
        ),
        ?subtitle,
        ?meta,
      ],
    );
  }
}

class HeroSection extends StatelessWidget {
  const HeroSection({
    super.key,
    required this.title,
    this.eyebrow,
    this.description,
    this.primaryAction,
    this.secondaryAction,
    this.media,
    this.center = false,
  });
  final Widget title;
  final Widget? eyebrow, description, primaryAction, secondaryAction, media;
  final bool center;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final content = Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: center
          ? CrossAxisAlignment.center
          : CrossAxisAlignment.start,
      spacing: theme.gap,
      children: [
        ?eyebrow,
        Semantics(
          header: true,
          child: DefaultTextStyle.merge(
            textAlign: center ? TextAlign.center : TextAlign.start,
            style: Theme.of(context).textTheme.displayMedium,
            child: title,
          ),
        ),
        ?description,
        if (primaryAction != null || secondaryAction != null)
          Wrap(
            spacing: theme.smallGap,
            children: [?primaryAction, ?secondaryAction],
          ),
      ],
    );
    return LayoutBuilder(
      builder: (context, c) {
        if (media != null && !center && c.maxWidth >= theme.tablet)
          return Row(
            spacing: theme.largeGap,
            children: [
              Expanded(child: content),
              Expanded(child: media!),
            ],
          );
        return Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: center
              ? CrossAxisAlignment.center
              : CrossAxisAlignment.start,
          spacing: theme.largeGap,
          children: [content, ?media],
        );
      },
    );
  }
}

class DetailHeader extends StatelessWidget {
  const DetailHeader({
    super.key,
    required this.title,
    this.subtitle,
    this.leading,
    this.status,
    this.actions,
    this.meta,
    this.search,
    this.sticky = false,
  });
  final Widget title;
  final Widget? subtitle, leading, status, actions, meta, search;
  final bool sticky;
  @override
  Widget build(BuildContext context) => Material(
    color: Theme.of(context).colorScheme.surface,
    child: Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: MoleculeTheme.of(context).smallGap,
      children: [
        PageHeader(
          title: title,
          subtitle: subtitle,
          icon: leading,
          status: status,
          actions: actions,
          meta: meta,
        ),
        ?search,
      ],
    ),
  );
}

class DetailPageLayout extends StatelessWidget {
  const DetailPageLayout({
    super.key,
    required this.main,
    this.breadcrumb,
    this.topBar,
    this.sidebar,
    this.sidebarLeft = false,
    this.sidebarWidth,
  });
  final Widget main;
  final Widget? breadcrumb, topBar, sidebar;
  final bool sidebarLeft;
  final double? sidebarWidth;
  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context);
    final sticky = topBar is DetailHeader && (topBar as DetailHeader).sticky;
    final content = SingleChildScrollView(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        spacing: tokens.gap,
        children: [
          ?breadcrumb,
          if (!sticky && topBar != null) topBar!,
          LayoutBuilder(
            builder: (context, c) {
              if (sidebar == null) return main;
              final width = sidebarWidth ?? tokens.spacing('md') * 20;
              if (c.maxWidth < tokens.tablet ||
                  width + tokens.formWidth > c.maxWidth)
                return Column(
                  mainAxisSize: MainAxisSize.min,
                  spacing: tokens.gap,
                  children: [main, sidebar!],
                );
              final side = SizedBox(width: width, child: sidebar);
              return Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                spacing: tokens.largeGap,
                children: [
                  if (sidebarLeft) side,
                  Expanded(child: main),
                  if (!sidebarLeft) side,
                ],
              );
            },
          ),
        ],
      ),
    );
    return sticky
        ? Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              topBar!,
              Expanded(child: content),
            ],
          )
        : content;
  }
}
