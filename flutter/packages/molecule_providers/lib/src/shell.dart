import 'package:go_router/go_router.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_auth/molecule_auth.dart';
import 'package:molecule_core/molecule_core.dart';

import 'presentation.dart';
import 'theme_controller.dart';

class HomePage extends StatelessWidget {
  const HomePage({super.key, this.session});
  final SessionProvider<User>? session;
  @override
  Widget build(BuildContext context) {
    final source = session ?? get(authBond);
    return ListenableBuilder(
      listenable: Listenable.merge([source, translations]),
      builder: (context, _) {
        final user = source?.user;
        final name =
            [
              user?.name,
              user?.email,
            ].whereType<String>().where((s) => s.isNotEmpty).firstOrNull ??
            t('home.world', defaultValue: 'World');
        return Semantics(
          header: true,
          child: Center(
            child: Padding(
              padding: EdgeInsets.symmetric(
                vertical: MoleculeTheme.of(context).largeGap,
              ),
              child: Text(
                "${t('home.greeting', defaultValue: 'Hello, ')}$name!",
                textAlign: TextAlign.center,
                style: Theme.of(context).textTheme.headlineLarge,
              ),
            ),
          ),
        );
      },
    );
  }
}

class HeaderNavigation {
  const HeaderNavigation(this.label, this.links);
  final String label;
  final Map<String, Widget?> links;
}

/// Use as Scaffold.appBar for fixed placement or as a sliver with [asSliver].
class ShellHeader extends StatelessWidget implements PreferredSizeWidget {
  const ShellHeader({
    super.key,
    required this.appName,
    this.logo,
    this.brandTo = '/',
    this.navigation,
    this.onNavigate,
    this.userMenu,
    this.themeToggle,
    this.showThemeToggle = true,
    this.extraActions = const [],
    this.asSliver = false,
    this.fixed = true,
  });
  final String appName, brandTo;
  final Widget? logo, userMenu, themeToggle;
  final HeaderNavigation? navigation;
  final ValueChanged<String>? onNavigate;
  final bool showThemeToggle, asSliver, fixed;
  final List<Widget> extraActions;
  @override
  Size get preferredSize => Size.fromHeight(
    kToolbarHeight + (navigation == null ? 0 : kMinInteractiveDimension),
  );
  void go(BuildContext context, String path) {
    if (onNavigate != null) {
      onNavigate!(path);
    } else {
      context.go(path);
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final theme = get(themeBond);
      final brand = Semantics(
        link: true,
        child: InkWell(
          onTap: () => go(context, brandTo),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            spacing: MoleculeTheme.of(context).smallGap,
            children: [
              if (logo != null) ExcludeSemantics(child: logo!),
              Flexible(child: Text(appName, overflow: TextOverflow.ellipsis)),
            ],
          ),
        ),
      );
      final actions = <Widget>[
        if (showThemeToggle) ...[
          if (themeToggle != null)
            themeToggle!
          else if (theme is ThemeController)
            ListenableBuilder(
              listenable: theme,
              builder: (context, _) => IconButton(
                tooltip: t('theme.toggle', defaultValue: 'Toggle theme'),
                onPressed: theme.toggleMode,
                icon: Icon(
                  theme.getTheme().brightness == Brightness.dark
                      ? Icons.light_mode
                      : Icons.dark_mode,
                ),
              ),
            ),
        ],
        ...extraActions,
        ?userMenu,
      ];
      final nav = navigation;
      final bottom = nav == null
          ? null
          : PreferredSize(
              preferredSize: const Size.fromHeight(kMinInteractiveDimension),
              child: Semantics(
                container: true,
                label: nav.label,
                child: SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  child: Row(
                    children: [
                      for (final link in nav.links.entries)
                        if (link.value != null)
                          Semantics(
                            link: true,
                            child: TextButton(
                              onPressed: () => go(context, link.key),
                              child: link.value!,
                            ),
                          ),
                    ],
                  ),
                ),
              ),
            );
      if (asSliver)
        return SliverAppBar(
          pinned: fixed,
          title: brand,
          actions: actions,
          bottom: bottom,
        );
      return AppBar(title: brand, actions: actions, bottom: bottom);
    },
  );
}
