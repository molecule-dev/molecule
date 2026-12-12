import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:molecule_auth/molecule_auth.dart';
import 'package:molecule_core/molecule_core.dart';

import 'presentation.dart';
import 'routes.dart';
import 'routing_widgets.dart';
import 'theme_controller.dart';

// ---------------------------------------------------------------------------
// AuthGuard
// ---------------------------------------------------------------------------

Iterable<String> _defaultExtractRoles(User user) {
  final rawRoles = user.fields['roles'];
  if (rawRoles is Iterable) {
    return rawRoles.map((r) => r.toString());
  }
  final single = user.fields['role'];
  if (single is String && single.isNotEmpty) return [single];
  return const [];
}

/// Bonded authentication and role guard widget wired to [AuthProvider]
/// (e.g. [AuthClient] via [authBond]). Waits while session status is
/// [AuthStatus.loading], authorizes optional [roles] / [allow] checks, renders
/// [fallback] when denied, and fires [redirectTo] only once status settles to
/// [AuthStatus.unauthenticated].
class AuthGuard extends StatefulWidget {
  const AuthGuard({
    super.key,
    required this.child,
    this.auth,
    this.loading,
    this.fallback,
    this.redirectTo,
    this.onRedirect,
    this.roles = const [],
    this.extractRoles,
    this.allow,
  });

  final Widget child;
  final AuthProvider? auth;
  final WidgetBuilder? loading;
  final WidgetBuilder? fallback;
  final String? redirectTo;
  final ValueChanged<String>? onRedirect;
  final List<String> roles;
  final Iterable<String> Function(User user)? extractRoles;
  final bool Function(User user)? allow;

  @override
  State<AuthGuard> createState() => _AuthGuardState();
}

class _AuthGuardState extends State<AuthGuard> {
  AuthProvider? _boundAuth;
  bool _redirectedForSession = false;

  AuthProvider get _auth => widget.auth ?? getAuthClient();

  @override
  void initState() {
    super.initState();
    _attach();
  }

  void _attach() {
    final next = _auth;
    if (identical(_boundAuth, next)) return;
    _boundAuth?.state.removeListener(_onStateChanged);
    _boundAuth = next;
    next.state.addListener(_onStateChanged);
    _scheduleRedirectIfNeeded(next.state.value);
  }

  @override
  void didUpdateWidget(covariant AuthGuard oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.auth != widget.auth ||
        oldWidget.redirectTo != widget.redirectTo) {
      _redirectedForSession = false;
      _attach();
    }
  }

  @override
  void dispose() {
    _boundAuth?.state.removeListener(_onStateChanged);
    super.dispose();
  }

  void _onStateChanged() {
    final current = _boundAuth?.state.value;
    if (current == null) return;
    if (current.status == AuthStatus.authenticated) {
      _redirectedForSession = false;
    }
    _scheduleRedirectIfNeeded(current);
    if (mounted) setState(() {});
  }

  void _scheduleRedirectIfNeeded(AuthState<User> state) {
    final target = widget.redirectTo;
    if (target == null ||
        target.isEmpty ||
        _redirectedForSession ||
        state.status != AuthStatus.unauthenticated) {
      return;
    }
    _redirectedForSession = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      if (widget.onRedirect != null) {
        widget.onRedirect!(target);
        return;
      }
      final scoped = RouterScope.maybeOf(context);
      if (scoped != null) {
        unawaited(scoped.navigate(target, replace: true));
        return;
      }
      final bonded = get(navigationBond);
      if (bonded != null) {
        unawaited(bonded.navigate(target, replace: true));
      }
    });
  }

  bool _isAuthorized(User user) {
    if (widget.roles.isNotEmpty) {
      final userRoles = (widget.extractRoles ?? _defaultExtractRoles)(user)
          .toSet();
      if (!widget.roles.any(userRoles.contains)) return false;
    }
    if (widget.allow != null && !widget.allow!(user)) return false;
    return true;
  }

  @override
  Widget build(BuildContext context) {
    final authState = _auth.state.value;
    if (authState.status == AuthStatus.loading) {
      return widget.loading?.call(context) ??
          const Center(child: CircularProgressIndicator());
    }
    final user = authState.user;
    if (authState.status != AuthStatus.authenticated ||
        user == null ||
        !_isAuthorized(user)) {
      return widget.fallback?.call(context) ?? const SizedBox.shrink();
    }
    return widget.child;
  }
}

// ---------------------------------------------------------------------------
// ThemeToggle
// ---------------------------------------------------------------------------

/// Bonded theme-mode toggle button wired to [ThemeController] (or the bonded
/// [themeBond] controller).
class ThemeToggle extends StatelessWidget {
  const ThemeToggle({
    super.key,
    this.controller,
    this.semanticsLabel,
    this.showLabel = false,
    this.lightIcon = Icons.light_mode,
    this.darkIcon = Icons.dark_mode,
    this.onChanged,
  });

  final ThemeController? controller;
  final String? semanticsLabel;
  final bool showLabel;
  final IconData lightIcon;
  final IconData darkIcon;
  final ValueChanged<ThemeSpec>? onChanged;

  ThemeController _resolveController() {
    if (controller != null) return controller!;
    final bonded = get(themeBond);
    if (bonded is ThemeController) return bonded;
    throw StateError('ThemeController not provided or bonded on themeBond');
  }

  @override
  Widget build(BuildContext context) {
    final active = _resolveController();
    return ListenableBuilder(
      listenable: active,
      builder: (context, _) {
        final spec = active.getTheme();
        final isDark = spec.brightness == Brightness.dark;
        final label =
            semanticsLabel ?? t('theme.toggle', defaultValue: 'Toggle theme');
        final modeLabel = isDark
            ? t('theme.dark', defaultValue: 'Dark')
            : t('theme.light', defaultValue: 'Light');

        Future<void> toggle() async {
          await active.toggleMode();
          onChanged?.call(active.getTheme());
        }

        return Semantics(
          button: true,
          toggled: isDark,
          label: label,
          child: showLabel
              ? TextButton.icon(
                  key: const ValueKey('bonded-theme-toggle'),
                  onPressed: toggle,
                  icon: Icon(isDark ? darkIcon : lightIcon),
                  label: Text(modeLabel),
                )
              : IconButton(
                  key: const ValueKey('bonded-theme-toggle'),
                  tooltip: label,
                  onPressed: toggle,
                  icon: Icon(isDark ? darkIcon : lightIcon),
                ),
        );
      },
    );
  }
}

// ---------------------------------------------------------------------------
// LanguagePicker
// ---------------------------------------------------------------------------

/// Bonded language selector wired to [Translations] (or the bonded [i18nBond]).
class LanguagePicker extends StatelessWidget {
  const LanguagePicker({
    super.key,
    this.translations,
    this.locales,
    this.label,
    this.showNativeName = true,
    this.onChanged,
  });

  final Translations? translations;
  final List<String>? locales;
  final String? label;
  final bool showNativeName;
  final ValueChanged<String>? onChanged;

  Translations _resolveTranslations() => translations ?? getProvider(i18nBond);

  String _displayName(LocaleConfig config) {
    if (showNativeName && config.nativeName?.isNotEmpty == true) {
      return config.nativeName!;
    }
    if (config.name?.isNotEmpty == true) return config.name!;
    return languageNames[config.code] ?? config.code;
  }

  @override
  Widget build(BuildContext context) {
    final active = _resolveTranslations();
    return ListenableBuilder(
      listenable: active,
      builder: (context, _) {
        final catalog = active.locales;
        final choices = locales == null
            ? catalog
            : [
                for (final code in locales!)
                  catalog.where((c) => c.code == code).firstOrNull ??
                      LocaleConfig(code, name: languageNames[code] ?? code),
              ];
        final current = choices.any((c) => c.code == active.locale)
            ? active.locale
            : (choices.isNotEmpty ? choices.first.code : null);
        final fieldLabel =
            label ?? t('i18n.language', defaultValue: 'Language');

        return Semantics(
          label: fieldLabel,
          child: DropdownButton<String>(
            key: const ValueKey('bonded-language-picker'),
            value: current,
            items: [
              for (final config in choices)
                DropdownMenuItem<String>(
                  value: config.code,
                  child: Text(_displayName(config)),
                ),
            ],
            onChanged: (next) {
              if (next == null || next == active.locale) return;
              unawaited(
                active.setLocale(next).then((_) {
                  onChanged?.call(next);
                }),
              );
            },
          ),
        );
      },
    );
  }
}
