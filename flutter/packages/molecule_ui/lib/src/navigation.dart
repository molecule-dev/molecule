import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class AppHeader extends StatelessWidget implements PreferredSizeWidget {
  const AppHeader({
    super.key,
    required this.title,
    this.actions = const [],
    this.leading,
  });
  final String title;
  final List<Widget> actions;
  final Widget? leading;

  @override
  Size get preferredSize => const Size.fromHeight(kToolbarHeight);

  @override
  Widget build(BuildContext context) =>
      AppBar(title: Text(title), leading: leading, actions: actions);
}

class UserMenu extends StatelessWidget {
  const UserMenu({
    super.key,
    required this.name,
    required this.onSettings,
    required this.onSignOut,
  });
  final String name;
  final VoidCallback onSettings;
  final VoidCallback onSignOut;

  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) => PopupMenuButton<VoidCallback>(
        tooltip: i18n.translate(
          'userMenu.open',
          defaultValue: 'Open user menu',
        ),
        icon: const Icon(Icons.account_circle_outlined),
        onSelected: (action) => action(),
        itemBuilder: (context) => [
          PopupMenuItem(enabled: false, child: Text(name)),
          PopupMenuItem(
            value: onSettings,
            child: Text(
              i18n.translate('nav.settings', defaultValue: 'Settings'),
            ),
          ),
          PopupMenuItem(
            value: onSignOut,
            child: Text(
              i18n.translate('settings.logOut', defaultValue: 'Sign out'),
            ),
          ),
        ],
      ),
    );
  }
}
