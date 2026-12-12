import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class ShellNavItem {
  const ShellNavItem(
    this.id,
    this.label, {
    this.to,
    this.icon,
    this.badge,
    this.disabled = false,
  });
  final String id;
  final Widget label;
  final Widget? icon, badge;
  final String? to;
  final bool disabled;
}

class NavGroup {
  const NavGroup(this.id, this.items, {this.heading});
  final String id;
  final Widget? heading;
  final List<ShellNavItem> items;
}

enum NavPlacement { top, side, bottom }

class AppShellNav extends StatelessWidget {
  const AppShellNav({
    super.key,
    required this.placement,
    this.items = const [],
    this.groups = const [],
    this.activeId,
    this.onItemClick,
    this.start,
    this.end,
  });
  final NavPlacement placement;
  final List<ShellNavItem> items;
  final List<NavGroup> groups;
  final String? activeId;
  final ValueChanged<ShellNavItem>? onItemClick;
  final Widget? start, end;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final gap = MoleculeTheme.of(context).smallGap;
      final (key, title) = switch (placement) {
        NavPlacement.top => ('main', 'Main'),
        NavPlacement.side => ('sidebar', 'Sidebar'),
        NavPlacement.bottom => ('bottom', 'Bottom'),
      };
      Widget button(ShellNavItem item) {
        final active = item.id == activeId;
        final children = [?item.icon, item.label, ?item.badge];
        final label = placement == NavPlacement.bottom
            ? Column(mainAxisSize: MainAxisSize.min, children: children)
            : Wrap(
                spacing: gap,
                crossAxisAlignment: WrapCrossAlignment.center,
                children: children,
              );
        final action = item.disabled || onItemClick == null
            ? null
            : () => onItemClick!(item);
        return Semantics(
          selected: active,
          key: ValueKey(item.id),
          child: active
              ? FilledButton.tonal(onPressed: action, child: label)
              : TextButton(onPressed: action, child: label),
        );
      }

      final content = placement == NavPlacement.side
          ? Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              spacing: gap,
              children: [
                ?start,
                ...items.map(button),
                for (final group in groups)
                  Column(
                    key: ValueKey(group.id),
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (group.heading != null)
                        Semantics(header: true, child: group.heading),
                      ...group.items.map(button),
                    ],
                  ),
                ?end,
              ],
            )
          : Row(
              children: [
                ?start,
                Expanded(
                  child: SingleChildScrollView(
                    scrollDirection: Axis.horizontal,
                    child: Row(children: items.map(button).toList()),
                  ),
                ),
                ?end,
              ],
            );
      return Semantics(
        container: true,
        label: t('navChrome.aria.$key', defaultValue: title),
        child: content,
      );
    },
  );
}

class ShellLink {
  const ShellLink(this.to, this.label, {this.active = false, this.key});
  final String to;
  final Widget label;
  final bool active;
  final Key? key;
  Widget build(ValueChanged<String> navigate) => Semantics(
    link: true,
    key: key,
    selected: active,
    child: TextButton(onPressed: () => navigate(to), child: label),
  );
}

class AppShellFooter extends StatelessWidget {
  const AppShellFooter({
    super.key,
    this.logo,
    this.copyright,
    this.right,
    this.links = const [],
    required this.navigate,
  });
  final Widget? logo, copyright, right;
  final List<ShellLink> links;
  final ValueChanged<String> navigate;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) => Semantics(
      container: true,
      label: t('navChrome.aria.footer', defaultValue: 'Footer'),
      child: Wrap(
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          ?logo,
          ?copyright,
          for (final l in links) l.build(navigate),
          ?right,
        ],
      ),
    ),
  );
}

class StorefrontAnnouncementBar extends StatelessWidget {
  const StorefrontAnnouncementBar({
    super.key,
    required this.message,
    this.cta,
    required this.navigate,
  });
  final Widget message;
  final ShellLink? cta;
  final ValueChanged<String> navigate;
  @override
  Widget build(BuildContext context) => Semantics(
    liveRegion: true,
    child: Wrap(
      crossAxisAlignment: WrapCrossAlignment.center,
      children: [message, ?cta?.build(navigate)],
    ),
  );
}

class StorefrontAction {
  const StorefrontAction(
    this.to,
    this.icon,
    this.label, {
    this.badgeCount = 0,
    this.key,
  });
  final String to, label;
  final Widget icon;
  final int badgeCount;
  final Key? key;
}

class StorefrontTopNav extends StatelessWidget {
  const StorefrontTopNav({
    super.key,
    required this.brand,
    required this.navigate,
    required this.isAuthenticated,
    this.brandTo = '/',
    this.links = const [],
    this.actions = const [],
    this.authedMenu = const [],
    this.unauthedMenu = const [],
    this.profileImage,
    this.profileImageAlt,
    this.profileInitials,
    this.accountMenuLabel,
    this.onSignOut,
    this.signOutLabel,
  });
  final Widget brand;
  final String brandTo;
  final bool isAuthenticated;
  final List<ShellLink> links, authedMenu, unauthedMenu;
  final List<StorefrontAction> actions;
  final ValueChanged<String> navigate;
  final ImageProvider? profileImage;
  final String? profileImageAlt, profileInitials, accountMenuLabel;
  final VoidCallback? onSignOut;
  final Widget? signOutLabel;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final menu = isAuthenticated ? authedMenu : unauthedMenu;
      final initials = profileInitials?.trim();
      return Wrap(
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          ShellLink(brandTo, brand).build(navigate),
          for (final link in links) link.build(navigate),
          for (final action in actions)
            IconButton(
              key: action.key,
              tooltip: action.label,
              onPressed: () => navigate(action.to),
              icon: action.badgeCount > 0
                  ? Badge(
                      label: Text(action.badgeCount.toString()),
                      child: action.icon,
                    )
                  : action.icon,
            ),
          PopupMenuButton<int>(
            tooltip:
                accountMenuLabel ??
                t(
                  'storefrontChrome.nav.accountMenu',
                  defaultValue: 'Account menu',
                ),
            icon: Semantics(
              label:
                  profileImageAlt ??
                  t(
                    'storefrontChrome.nav.profileImageAlt',
                    defaultValue: 'User profile',
                  ),
              child: CircleAvatar(
                foregroundImage: profileImage,
                onForegroundImageError: profileImage == null ? null : (_, _) {},
                child: initials == null || initials.isEmpty
                    ? const Icon(Icons.person)
                    : Text(initials),
              ),
            ),
            itemBuilder: (context) => [
              for (final (i, link) in menu.indexed)
                PopupMenuItem(key: link.key, value: i, child: link.label),
              if (isAuthenticated && onSignOut != null)
                PopupMenuItem(
                  value: -1,
                  child:
                      signOutLabel ??
                      Text(
                        t(
                          'storefrontChrome.nav.signOut',
                          defaultValue: 'Sign Out',
                        ),
                      ),
                ),
            ],
            onSelected: (index) {
              if (index < 0) {
                onSignOut?.call();
              } else {
                navigate(menu[index].to);
              }
            },
          ),
        ],
      );
    },
  );
}

class StorefrontColumn {
  const StorefrontColumn(this.heading, this.links);
  final Widget heading;
  final List<ShellLink> links;
}

class StorefrontFooter extends StatelessWidget {
  const StorefrontFooter({
    super.key,
    required this.brand,
    required this.copyright,
    required this.navigate,
    this.tagline,
    this.columns = const [],
  });
  final Widget brand, copyright;
  final Widget? tagline;
  final List<StorefrontColumn> columns;
  final ValueChanged<String> navigate;
  @override
  Widget build(BuildContext context) => Column(
    mainAxisSize: MainAxisSize.min,
    crossAxisAlignment: CrossAxisAlignment.start,
    children: [
      brand,
      ?tagline,
      Wrap(
        spacing: MoleculeTheme.of(context).largeGap,
        children: [
          for (final col in columns)
            Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Semantics(header: true, child: col.heading),
                for (final link in col.links) link.build(navigate),
              ],
            ),
        ],
      ),
      copyright,
    ],
  );
}
