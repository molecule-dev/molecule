import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_auth/molecule_auth.dart';
import 'package:molecule_core/molecule_core.dart';
import 'package:molecule_http/molecule_http.dart';

import 'presentation.dart';
import 'push.dart';
import 'routes.dart';
import 'routing_widgets.dart';
import 'theme_controller.dart';

export 'billing.dart' show TiersUpgradeSection;

// ---------------------------------------------------------------------------
// 1. SettingsContainer & SettingsPanelScope
// ---------------------------------------------------------------------------

/// Inherited context publishing [SettingsContainer.onClose] to descendant
/// settings sections without prop threading.
class SettingsPanelScope extends InheritedWidget {
  const SettingsPanelScope({
    super.key,
    required this.onClose,
    required super.child,
  });

  final VoidCallback onClose;

  static SettingsPanelScope? maybeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<SettingsPanelScope>();

  @override
  bool updateShouldNotify(SettingsPanelScope oldWidget) =>
      oldWidget.onClose != onClose;
}

/// Outer settings-panel layout hosting composable section widgets and
/// providing [onClose] through [SettingsPanelScope].
class SettingsContainer extends StatelessWidget {
  const SettingsContainer({
    super.key,
    required this.onClose,
    required this.children,
    this.padding,
  });

  final VoidCallback onClose;
  final List<Widget> children;
  final EdgeInsetsGeometry? padding;

  static VoidCallback? onCloseOf(BuildContext context) =>
      SettingsPanelScope.maybeOf(context)?.onClose;

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return SettingsPanelScope(
      onClose: onClose,
      child: SingleChildScrollView(
        padding: padding ?? EdgeInsets.all(theme.largeGap),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          spacing: theme.largeGap,
          children: children,
        ),
      ),
    );
  }
}

void _navigateTo(
  BuildContext context,
  String path, {
  ValueChanged<String>? onNavigate,
}) {
  if (onNavigate != null) {
    onNavigate(path);
    return;
  }
  final scoped = RouterScope.maybeOf(context);
  if (scoped != null) {
    unawaited(scoped.navigate(path));
    return;
  }
  final bonded = get(navigationBond);
  if (bonded != null) {
    unawaited(bonded.navigate(path));
  }
}

final _emailPattern = RegExp(r'^[^\s@]+@[^\s@]+\.[^\s@]+$');

// ---------------------------------------------------------------------------
// 2. AccountSection
// ---------------------------------------------------------------------------

/// Editable profile section (name + optional email) backed by [AuthProvider].
/// Email is validated only when non-empty; blank email is omitted so name-only
/// accounts can save without touching a stored address.
class AccountSection extends StatefulWidget {
  const AccountSection({super.key, this.auth, this.onSaved});

  final AuthProvider? auth;
  final VoidCallback? onSaved;

  @override
  State<AccountSection> createState() => _AccountSectionState();
}

class _AccountSectionState extends State<AccountSection> {
  late final TextEditingController _nameController;
  late final TextEditingController _emailController;
  late final FocusNode _nameFocus;
  late final FocusNode _emailFocus;
  AuthProvider? _boundAuth;
  bool _submitting = false;
  String? _emailError;
  String? _submitError;
  String _lastSyncedName = '';
  String _lastSyncedEmail = '';

  AuthProvider get _auth => widget.auth ?? getAuthClient();

  @override
  void initState() {
    super.initState();
    _nameController = TextEditingController();
    _emailController = TextEditingController();
    _nameFocus = FocusNode()..addListener(_handleBlur);
    _emailFocus = FocusNode()..addListener(_handleBlur);
    _attachAuth();
  }

  void _attachAuth() {
    final auth = _auth;
    if (identical(_boundAuth, auth)) return;
    _boundAuth?.state.removeListener(_syncFromAuth);
    _boundAuth = auth;
    auth.state.addListener(_syncFromAuth);
    _syncFromAuth();
    unawaited(
      auth.restore().catchError((Object _) {
        // Best-effort background validation; mutation errors surface inline.
      }),
    );
  }

  void _syncFromAuth() {
    final user = _boundAuth?.user;
    if (user == null) return;
    final nextName = user.name ?? '';
    final nextEmail = user.email ?? '';
    if (_nameController.text == _lastSyncedName) {
      _nameController.text = nextName;
    }
    if (_emailController.text == _lastSyncedEmail) {
      _emailController.text = nextEmail;
    }
    _lastSyncedName = nextName;
    _lastSyncedEmail = nextEmail;
  }

  void _handleBlur() {
    if (!_nameFocus.hasFocus && !_emailFocus.hasFocus) {
      final dirty =
          _nameController.text != _lastSyncedName ||
          _emailController.text != _lastSyncedEmail;
      if (dirty) {
        unawaited(_submit());
      }
    }
  }

  @override
  void didUpdateWidget(covariant AccountSection oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.auth != widget.auth) {
      _attachAuth();
    }
  }

  @override
  void dispose() {
    _boundAuth?.state.removeListener(_syncFromAuth);
    _nameFocus.removeListener(_handleBlur);
    _emailFocus.removeListener(_handleBlur);
    _nameFocus.dispose();
    _emailFocus.dispose();
    _nameController.dispose();
    _emailController.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_submitting) return;
    final name = _nameController.text.trim();
    final email = _emailController.text.trim();
    if (email.isNotEmpty && !_emailPattern.hasMatch(email)) {
      setState(() {
        _emailError = t(
          'settings.invalidEmail',
          defaultValue: 'Please enter a valid email address',
        );
      });
      return;
    }
    setState(() {
      _submitting = true;
      _emailError = null;
      _submitError = null;
    });
    try {
      await _auth.updateProfile(
        name: name,
        email: email.isEmpty ? null : email,
      );
      if (!mounted) return;
      _lastSyncedName = name;
      if (email.isNotEmpty) _lastSyncedEmail = email;
      setState(() => _submitting = false);
      widget.onSaved?.call();
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _submitting = false;
        _submitError = error is RequestFailure && error.message != null
            ? error.message
            : t(
                'settings.failedToUpdateProfile',
                defaultValue: 'Failed to update profile',
              );
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: theme.smallGap,
      children: [
        Row(
          spacing: theme.smallGap,
          children: [
            Semantics(
              header: true,
              child: Text(
                t('settings.account', defaultValue: 'Account'),
                style: Theme.of(context).textTheme.titleMedium,
              ),
            ),
            if (_submitting)
              const SizedBox(
                width: 14,
                height: 14,
                child: CircularProgressIndicator(strokeWidth: 2),
              ),
          ],
        ),
        TextField(
          key: const ValueKey('settings-name'),
          controller: _nameController,
          focusNode: _nameFocus,
          decoration: InputDecoration(
            labelText: t('settings.name', defaultValue: 'Name'),
          ),
          textInputAction: TextInputAction.next,
          onSubmitted: (_) => unawaited(_submit()),
        ),
        TextField(
          key: const ValueKey('settings-email'),
          controller: _emailController,
          focusNode: _emailFocus,
          keyboardType: TextInputType.emailAddress,
          decoration: InputDecoration(
            labelText: t('settings.email', defaultValue: 'Email'),
          ),
          onSubmitted: (_) => unawaited(_submit()),
        ),
        if (_emailError != null)
          Semantics(
            liveRegion: true,
            child: Text(
              _emailError!,
              key: const ValueKey('settings-email-error'),
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            ),
          ),
        if (_submitError != null)
          Semantics(
            liveRegion: true,
            child: Text(
              _submitError!,
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            ),
          ),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// 3. AppearanceSection
// ---------------------------------------------------------------------------

/// Appearance section with a dark-mode switch wired to [ThemeController].
class AppearanceSection extends StatelessWidget {
  const AppearanceSection({super.key, this.controller});

  final ThemeController? controller;

  ThemeController _resolveController() {
    if (controller != null) return controller!;
    final bonded = get(themeBond);
    if (bonded is ThemeController) return bonded;
    throw StateError('ThemeController not provided or bonded on themeBond');
  }

  @override
  Widget build(BuildContext context) {
    final active = _resolveController();
    final theme = MoleculeTheme.of(context);
    return ListenableBuilder(
      listenable: active,
      builder: (context, _) {
        final isDark = active.getTheme().brightness == Brightness.dark;
        return Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          spacing: theme.smallGap,
          children: [
            Semantics(
              header: true,
              child: Text(
                t('settings.appearance', defaultValue: 'Appearance'),
                style: Theme.of(context).textTheme.titleMedium,
              ),
            ),
            Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                Text(t('settings.darkMode', defaultValue: 'Dark mode')),
                Semantics(
                  label: t('theme.toggle', defaultValue: 'Toggle theme'),
                  toggled: isDark,
                  child: Switch(
                    key: const ValueKey('settings-theme-toggle'),
                    value: isDark,
                    onChanged: (_) => unawaited(active.toggleMode()),
                  ),
                ),
              ],
            ),
          ],
        );
      },
    );
  }
}

// ---------------------------------------------------------------------------
// 4. AuthSection
// ---------------------------------------------------------------------------

/// Authentication section providing password change and two-factor (TOTP)
/// enrollment/disable flows. Auto-hides for OAuth-only users.
class AuthSection extends StatefulWidget {
  const AuthSection({super.key, this.auth, this.http, this.twoFactor = true});

  final AuthProvider? auth;
  final HttpProvider? http;
  final bool twoFactor;

  @override
  State<AuthSection> createState() => _AuthSectionState();
}

class _AuthSectionState extends State<AuthSection> {
  bool _twoFactorEnabled = false;
  int _epoch = 0;

  AuthProvider get _auth => widget.auth ?? getAuthClient();
  HttpProvider? get _http => widget.http ?? get(httpBond);

  @override
  void initState() {
    super.initState();
    _twoFactorEnabled = _auth.user?.twoFactorEnabled == true;
    _loadTwoFactorStatus();
  }

  @override
  void didUpdateWidget(covariant AuthSection oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.auth != widget.auth ||
        oldWidget.http != widget.http ||
        oldWidget.twoFactor != widget.twoFactor) {
      _twoFactorEnabled = _auth.user?.twoFactorEnabled == true;
      _loadTwoFactorStatus();
    }
  }

  void _loadTwoFactorStatus() {
    if (!widget.twoFactor) return;
    final client = _http;
    if (client == null) return;
    final ticket = ++_epoch;
    unawaited(
      client
          .get('users/me')
          .then((res) {
            if (!mounted || ticket != _epoch) return;
            final data = res.data;
            if (data is Map) {
              final nested = data['props'] is Map ? data['props'] as Map : data;
              setState(() {
                _twoFactorEnabled = nested['twoFactorEnabled'] == true;
              });
            }
          })
          .catchError((Object _) {
            // Status read is best-effort; retain user profile default.
          }),
    );
  }

  Future<void> _openPasswordDialog() => showDialog<void>(
    context: context,
    builder: (_) => _ChangePasswordDialog(auth: _auth),
  );

  Future<void> _openTwoFactorDialog({required bool enable}) async {
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (_) =>
          _TwoFactorDialog(auth: _auth, http: _http, enable: enable),
    );
    if (confirmed == true && mounted) {
      setState(() => _twoFactorEnabled = enable);
    }
  }

  @override
  Widget build(BuildContext context) {
    final oauthServer = _auth.user?.oauthServer;
    if (oauthServer != null && oauthServer.isNotEmpty) {
      return const SizedBox.shrink();
    }
    final theme = MoleculeTheme.of(context);
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: theme.smallGap,
      children: [
        Semantics(
          header: true,
          child: Text(
            t('settings.authentication', defaultValue: 'Authentication'),
            style: Theme.of(context).textTheme.titleMedium,
          ),
        ),
        OutlinedButton(
          key: const ValueKey('change-password-trigger'),
          onPressed: _openPasswordDialog,
          child: Text(
            t('settings.changePassword', defaultValue: 'Change password'),
          ),
        ),
        if (widget.twoFactor)
          Row(
            mainAxisAlignment: MainAxisAlignment.spaceBetween,
            children: [
              Row(
                mainAxisSize: MainAxisSize.min,
                spacing: theme.smallGap,
                children: [
                  Text(
                    t(
                      'settings.twoFactor',
                      defaultValue: 'Two-factor authentication',
                    ),
                  ),
                  if (_twoFactorEnabled)
                    Text(
                      t('settings.twoFactorOn', defaultValue: 'On'),
                      style: Theme.of(context).textTheme.bodySmall,
                    ),
                ],
              ),
              OutlinedButton(
                key: ValueKey(
                  _twoFactorEnabled
                      ? 'two-factor-disable'
                      : 'two-factor-enable',
                ),
                onPressed: () =>
                    _openTwoFactorDialog(enable: !_twoFactorEnabled),
                child: Text(
                  _twoFactorEnabled
                      ? t('settings.twoFactorDisable', defaultValue: 'Disable')
                      : t('settings.twoFactorEnable', defaultValue: 'Enable'),
                ),
              ),
            ],
          ),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// 5. NotificationsSection
// ---------------------------------------------------------------------------

/// Push-notification toggle wired to [readCurrentDevicePushEnabled],
/// [enablePushNotifications], and [disablePushNotifications].
class NotificationsSection extends StatefulWidget {
  const NotificationsSection({super.key, this.http, this.push});

  final HttpProvider? http;
  final PushProvider? push;

  @override
  State<NotificationsSection> createState() => _NotificationsSectionState();
}

class _NotificationsSectionState extends State<NotificationsSection> {
  bool _enabled = false;
  bool _busy = false;
  String? _error;
  int _epoch = 0;

  HttpProvider get _http => widget.http ?? getProvider(httpBond);
  PushProvider? get _push =>
      widget.push ?? (hasPushProvider() ? getPushProvider() : null);

  @override
  void initState() {
    super.initState();
    _loadInitial();
  }

  @override
  void didUpdateWidget(covariant NotificationsSection oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.http != widget.http) {
      _loadInitial();
    }
  }

  void _loadInitial() {
    final ticket = ++_epoch;
    unawaited(
      readCurrentDevicePushEnabled(_http).then((serverEnabled) {
        if (!mounted || ticket != _epoch) return;
        if (serverEnabled) setState(() => _enabled = true);
      }),
    );
  }

  String _failureMessage(PushToggleResult result) => switch (result.reason) {
    PushFailure.permissionDenied => t(
      'settings.pushPermissionDenied',
      defaultValue: 'Notification permission was denied.',
    ),
    PushFailure.serverUnconfigured => t(
      'settings.pushServerUnavailable',
      defaultValue: 'Push notifications are not configured on this server.',
    ),
    PushFailure.registerFailed =>
      (result.message != null && result.message!.isNotEmpty)
          ? result.message!
          : t(
              'settings.pushUpdateFailed',
              defaultValue: 'Could not update push notification settings.',
            ),
    PushFailure.persistFailed || null => t(
      'settings.pushUpdateFailed',
      defaultValue: 'Could not update push notification settings.',
    ),
  };

  Future<void> _toggle(bool next) async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      if (next) {
        final result = await enablePushNotifications(
          http: _http,
          provider: _push,
        );
        if (!mounted) return;
        if (result.ok) {
          setState(() => _enabled = true);
        } else {
          setState(() => _error = _failureMessage(result));
        }
      } else {
        final result = await disablePushNotifications(
          http: _http,
          provider: _push,
        );
        if (!mounted) return;
        setState(() {
          _enabled = false;
          if (!result.ok) _error = _failureMessage(result);
        });
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final label = t(
      'settings.pushNotifications',
      defaultValue: 'Push notifications',
    );
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: theme.smallGap,
      children: [
        Semantics(
          header: true,
          child: Text(
            t('settings.notifications', defaultValue: 'Notifications'),
            style: Theme.of(context).textTheme.titleMedium,
          ),
        ),
        Row(
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: [
            Text(label),
            Semantics(
              label: label,
              toggled: _enabled,
              child: Switch(
                key: const ValueKey('settings-push-toggle'),
                value: _enabled,
                onChanged: _busy ? null : _toggle,
              ),
            ),
          ],
        ),
        if (_error != null)
          Semantics(
            liveRegion: true,
            child: Text(
              _error!,
              key: const ValueKey('settings-push-error'),
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            ),
          ),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// 6. BillingSection
// ---------------------------------------------------------------------------

/// Compact billing section showing the live plan name from `/billing/status`
/// (with [plan] fallback) and an optional Upgrade button routing to [upgradeTo].
class BillingSection extends StatefulWidget {
  const BillingSection({
    super.key,
    this.plan,
    this.upgradeTo,
    this.http,
    this.onNavigate,
    this.closeOnUpgrade = false,
  });

  final String? plan;
  final String? upgradeTo;
  final HttpProvider? http;
  final ValueChanged<String>? onNavigate;
  final bool closeOnUpgrade;

  @override
  State<BillingSection> createState() => _BillingSectionState();
}

class _BillingSectionState extends State<BillingSection> {
  String? _livePlan;
  int _epoch = 0;

  HttpProvider? get _http => widget.http ?? get(httpBond);

  @override
  void initState() {
    super.initState();
    _loadStatus();
  }

  @override
  void didUpdateWidget(covariant BillingSection oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.http != widget.http) {
      _loadStatus();
    }
  }

  void _loadStatus() {
    final client = _http;
    if (client == null) return;
    final ticket = ++_epoch;
    unawaited(
      client
          .get('billing/status')
          .then((res) {
            if (!mounted || ticket != _epoch) return;
            final data = res.data;
            if (data is Map && data['name'] is String) {
              final name = data['name'] as String;
              if (name.isNotEmpty) setState(() => _livePlan = name);
            }
          })
          .catchError((Object _) {
            // Fall back to widget.plan or default Free label.
          }),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final displayPlan =
        _livePlan ??
        widget.plan ??
        t('settings.billing.freePlan', defaultValue: 'Free');
    final target = widget.upgradeTo;

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: theme.smallGap,
      children: [
        Semantics(
          header: true,
          child: Text(
            t('settings.billing', defaultValue: 'Billing'),
            style: Theme.of(context).textTheme.titleMedium,
          ),
        ),
        Row(
          mainAxisAlignment: MainAxisAlignment.spaceBetween,
          children: [
            Text.rich(
              TextSpan(
                children: [
                  TextSpan(text: t('settings.plan', defaultValue: 'Plan: ')),
                  TextSpan(
                    text: displayPlan,
                    style: const TextStyle(fontWeight: FontWeight.bold),
                  ),
                ],
              ),
            ),
            if (target != null && target.isNotEmpty)
              OutlinedButton(
                key: const ValueKey('settings-billing-upgrade'),
                onPressed: () {
                  if (widget.closeOnUpgrade) {
                    SettingsContainer.onCloseOf(context)?.call();
                  }
                  _navigateTo(context, target, onNavigate: widget.onNavigate);
                },
                child: Text(t('settings.upgrade', defaultValue: 'Upgrade')),
              ),
          ],
        ),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// 7. TiersUpgradeSection (re-exported from billing.dart above)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// 8. DevicesSection
// ---------------------------------------------------------------------------

/// A registered session device returned by `GET /devices`.
class SettingsDevice {
  const SettingsDevice({
    required this.id,
    required this.name,
    required this.platform,
    this.lastSeen,
    this.isCurrent = false,
  });

  factory SettingsDevice.fromJson(Map<String, dynamic> row) => SettingsDevice(
    id: row['id'].toString(),
    name: row['name'] as String? ?? '',
    platform: row['platform'] as String? ?? '',
    lastSeen: row['lastSeen'] as String?,
    isCurrent: row['isCurrent'] == true,
  );

  final String id;
  final String name;
  final String platform;
  final String? lastSeen;
  final bool isCurrent;
}

/// Lists registered devices and lets the user confirm and revoke remote
/// sessions while protecting the current device.
class DevicesSection extends StatefulWidget {
  const DevicesSection({super.key, this.http, this.trailingBuilder});

  final HttpProvider? http;
  final Widget Function(SettingsDevice device)? trailingBuilder;

  @override
  State<DevicesSection> createState() => _DevicesSectionState();
}

class _DevicesSectionState extends State<DevicesSection> {
  List<SettingsDevice> _devices = const [];
  bool _loading = true;
  String? _confirmingId;
  String? _revokingId;
  int _epoch = 0;

  HttpProvider get _http => widget.http ?? getProvider(httpBond);

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void didUpdateWidget(covariant DevicesSection oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.http != widget.http) {
      unawaited(_load());
    }
  }

  Future<void> _load() async {
    final ticket = ++_epoch;
    try {
      final rows = await DeviceSessions(_http).list();
      if (!mounted || ticket != _epoch) return;
      setState(() {
        _devices = [for (final row in rows) SettingsDevice.fromJson(row)];
        _loading = false;
      });
    } catch (_) {
      if (!mounted || ticket != _epoch) return;
      setState(() => _loading = false);
    }
  }

  Future<void> _revoke(String id) async {
    setState(() => _revokingId = id);
    try {
      await DeviceSessions(_http).revoke(id);
      if (!mounted) return;
      setState(() => _confirmingId = null);
      await _load();
    } catch (_) {
      // Keep the row so the user can retry.
    } finally {
      if (mounted) setState(() => _revokingId = null);
    }
  }

  Widget _trailing(SettingsDevice device) {
    if (widget.trailingBuilder != null) {
      return widget.trailingBuilder!(device);
    }
    if (device.isCurrent) {
      return const Icon(Icons.chevron_right, size: 18);
    }
    if (_confirmingId == device.id) {
      final revoking = _revokingId == device.id;
      return Row(
        mainAxisSize: MainAxisSize.min,
        spacing: MoleculeTheme.of(context).smallGap,
        children: [
          TextButton(
            onPressed: revoking
                ? null
                : () => setState(() => _confirmingId = null),
            child: Text(t('common.cancel', defaultValue: 'Cancel')),
          ),
          FilledButton(
            key: ValueKey('device-revoke-confirm-${device.id}'),
            onPressed: revoking ? null : () => unawaited(_revoke(device.id)),
            child: Text(t('settings.signOutDevice', defaultValue: 'Sign out')),
          ),
        ],
      );
    }
    return TextButton(
      key: ValueKey('device-revoke-${device.id}'),
      onPressed: () => setState(() => _confirmingId = device.id),
      child: Text(t('settings.signOutDevice', defaultValue: 'Sign out')),
    );
  }

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: theme.smallGap,
      children: [
        Row(
          spacing: theme.smallGap,
          children: [
            Semantics(
              header: true,
              child: Text(
                t('settings.devices', defaultValue: 'Devices'),
                style: Theme.of(context).textTheme.titleMedium,
              ),
            ),
            if (_loading)
              const SizedBox(
                width: 14,
                height: 14,
                child: CircularProgressIndicator(strokeWidth: 2),
              ),
          ],
        ),
        if (_devices.isNotEmpty)
          Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            spacing: theme.smallGap,
            children: [
              for (final device in _devices)
                Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Row(
                      mainAxisAlignment: MainAxisAlignment.spaceBetween,
                      children: [
                        Row(
                          mainAxisSize: MainAxisSize.min,
                          spacing: theme.smallGap,
                          children: [
                            Text(
                              device.name.isNotEmpty
                                  ? device.name
                                  : device.platform,
                            ),
                            if (device.isCurrent)
                              Text(
                                t(
                                  'settings.thisDevice',
                                  defaultValue: 'This Device',
                                ),
                                style: Theme.of(context).textTheme.bodySmall,
                              ),
                          ],
                        ),
                        _trailing(device),
                      ],
                    ),
                    if (_confirmingId == device.id)
                      Padding(
                        padding: EdgeInsets.only(top: theme.smallGap / 2),
                        child: Text(
                          t(
                            'settings.revokeDeviceWarning',
                            defaultValue: "This device's access will be revoked shortly. Sign it out?",
                          ),
                          style: Theme.of(context).textTheme.bodySmall,
                        ),
                      ),
                  ],
                ),
            ],
          )
        else if (!_loading)
          Text(t('settings.noDevices', defaultValue: 'No devices found')),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// 9. ThisDeviceSection
// ---------------------------------------------------------------------------

/// Snapshot of runtime environment metadata displayed by [ThisDeviceSection].
class DeviceEnvironmentInfo {
  const DeviceEnvironmentInfo({
    this.osName = '',
    this.browserName = '',
    this.online = true,
  });

  final String osName;
  final String browserName;
  final bool online;
}

/// Detail strip displaying current device OS, browser/runtime, and network
/// connectivity status.
class ThisDeviceSection extends StatelessWidget {
  const ThisDeviceSection({super.key, this.info});

  final DeviceEnvironmentInfo? info;

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final resolved =
        info ??
        DeviceEnvironmentInfo(
          osName: defaultTargetPlatform.name,
          browserName: kIsWeb ? 'Web' : 'Flutter',
          online: true,
        );
    final unknown = t('settings.unknown', defaultValue: 'Unknown');

    Widget row(String label, String value) => Row(
      mainAxisAlignment: MainAxisAlignment.spaceBetween,
      children: [Text(label), Text(value)],
    );

    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: theme.smallGap,
      children: [
        Semantics(
          header: true,
          child: Text(
            t('settings.thisDevice', defaultValue: 'This Device'),
            style: Theme.of(context).textTheme.titleMedium,
          ),
        ),
        row(
          t('settings.platform', defaultValue: 'Platform'),
          resolved.osName.isNotEmpty ? resolved.osName : unknown,
        ),
        row(
          t('settings.browser', defaultValue: 'Browser'),
          resolved.browserName.isNotEmpty ? resolved.browserName : unknown,
        ),
        row(
          t('settings.network', defaultValue: 'Network'),
          resolved.online
              ? t('settings.online', defaultValue: 'Online')
              : t('settings.offline', defaultValue: 'Offline'),
        ),
      ],
    );
  }
}

// ---------------------------------------------------------------------------
// 10. LogOutDeleteSection
// ---------------------------------------------------------------------------

/// Bottom actions section separating sign-out from password-confirmed account
/// deletion, dismissing [SettingsContainer] via context and navigating to
/// [loginPath].
class LogOutDeleteSection extends StatefulWidget {
  const LogOutDeleteSection({
    super.key,
    this.auth,
    this.http,
    this.onClose,
    this.onNavigate,
    this.loginPath = '/login',
  });

  final AuthProvider? auth;
  final HttpProvider? http;
  final VoidCallback? onClose;
  final ValueChanged<String>? onNavigate;
  final String loginPath;

  @override
  State<LogOutDeleteSection> createState() => _LogOutDeleteSectionState();
}

class _LogOutDeleteSectionState extends State<LogOutDeleteSection> {
  AuthProvider get _auth => widget.auth ?? getAuthClient();
  HttpProvider? get _http => widget.http ?? get(httpBond);

  Future<void> _handleLogout() async {
    await _auth.logout();
    if (!mounted) return;
    (widget.onClose ?? SettingsContainer.onCloseOf(context))?.call();
    _navigateTo(context, widget.loginPath, onNavigate: widget.onNavigate);
  }

  Future<void> _openDeleteDialog() async {
    final deleted = await showDialog<bool>(
      context: context,
      builder: (_) => _DeleteAccountDialog(auth: _auth, http: _http),
    );
    if (deleted == true && mounted) {
      (widget.onClose ?? SettingsContainer.onCloseOf(context))?.call();
      _navigateTo(context, widget.loginPath, onNavigate: widget.onNavigate);
    }
  }

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: theme.smallGap,
      children: [
        FilledButton(
          key: const ValueKey('user-menu-logout'),
          onPressed: _handleLogout,
          child: Text(t('settings.logOut', defaultValue: 'Sign out')),
        ),
        TextButton(
          key: const ValueKey('user-menu-delete-account'),
          onPressed: _openDeleteDialog,
          child: Text(
            t('settings.deleteAccount', defaultValue: 'Delete account'),
          ),
        ),
      ],
    );
  }
}

class _ChangePasswordDialog extends StatefulWidget {
  const _ChangePasswordDialog({required this.auth});
  final AuthProvider auth;

  @override
  State<_ChangePasswordDialog> createState() => _ChangePasswordDialogState();
}

class _ChangePasswordDialogState extends State<_ChangePasswordDialog> {
  final _currentCtrl = TextEditingController();
  final _nextCtrl = TextEditingController();
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _currentCtrl.dispose();
    _nextCtrl.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      await widget.auth.changePassword(
        currentPassword: _currentCtrl.text,
        newPassword: _nextCtrl.text,
      );
      if (mounted) Navigator.of(context).pop();
    } catch (err) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = err is RequestFailure && err.message != null
            ? err.message
            : t(
                'settings.changePasswordModal.error',
                defaultValue: 'Failed to change password.',
              );
      });
    }
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: Text(
      t('settings.changePasswordModal.title', defaultValue: 'Change Password'),
    ),
    content: Column(
      mainAxisSize: MainAxisSize.min,
      spacing: MoleculeTheme.of(context).smallGap,
      children: [
        if (_error != null)
          Semantics(
            liveRegion: true,
            child: Text(
              _error!,
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            ),
          ),
        TextField(
          key: const ValueKey('current-pw'),
          controller: _currentCtrl,
          obscureText: true,
          decoration: InputDecoration(
            labelText: t(
              'settings.changePasswordModal.currentPassword',
              defaultValue: 'Current Password',
            ),
          ),
        ),
        TextField(
          key: const ValueKey('new-pw'),
          controller: _nextCtrl,
          obscureText: true,
          decoration: InputDecoration(
            labelText: t(
              'settings.changePasswordModal.newPassword',
              defaultValue: 'New Password',
            ),
          ),
        ),
      ],
    ),
    actions: [
      TextButton(
        onPressed: _busy ? null : () => Navigator.of(context).pop(),
        child: Text(t('common.cancel', defaultValue: 'Cancel')),
      ),
      FilledButton(
        key: const ValueKey('change-password-submit'),
        onPressed: _busy ? null : _submit,
        child: Text(
          _busy
              ? t(
                  'settings.changePasswordModal.changing',
                  defaultValue: 'Changing...',
                )
              : t('settings.changePassword', defaultValue: 'Change password'),
        ),
      ),
    ],
  );
}

class _TwoFactorDialog extends StatefulWidget {
  const _TwoFactorDialog({
    required this.auth,
    required this.http,
    required this.enable,
  });

  final AuthProvider auth;
  final HttpProvider? http;
  final bool enable;

  @override
  State<_TwoFactorDialog> createState() => _TwoFactorDialogState();
}

class _TwoFactorDialogState extends State<_TwoFactorDialog> {
  final _tokenCtrl = TextEditingController();
  Map<String, dynamic>? _setup;
  String? _error;
  late bool _busy = widget.enable;

  @override
  void initState() {
    super.initState();
    if (widget.enable) {
      unawaited(_runSetup());
    }
  }

  @override
  void dispose() {
    _tokenCtrl.dispose();
    super.dispose();
  }

  Future<void> _runSetup() async {
    try {
      final client = widget.http;
      final userId = widget.auth.user?.id;
      final Map<String, dynamic> data;
      if (client != null && userId != null) {
        final res = await client.post(
          'users/${Uri.encodeComponent(userId)}/verify-two-factor',
          {'action': 'setup'},
        );
        data = res.data is Map
            ? Map<String, dynamic>.from(res.data as Map)
            : <String, dynamic>{};
      } else {
        data = await widget.auth.setupTwoFactor();
      }
      if (!mounted) return;
      setState(() {
        _setup = data;
        _busy = false;
      });
    } catch (err) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = err is RequestFailure && err.message != null
            ? err.message
            : t(
                'settings.twoFactorUnavailable',
                defaultValue:
                    'Two-factor authentication is not available for this app.',
              );
      });
    }
  }

  Future<void> _submit() async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final token = _tokenCtrl.text.trim();
      final client = widget.http;
      final userId = widget.auth.user?.id;
      if (client != null && userId != null) {
        await client.post(
          'users/${Uri.encodeComponent(userId)}/verify-two-factor',
          {'action': widget.enable ? 'enable' : 'disable', 'token': token},
        );
      } else {
        await widget.auth.setTwoFactor(enabled: widget.enable, token: token);
      }
      if (mounted) Navigator.of(context).pop(true);
    } catch (err) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = err is RequestFailure && err.message != null
            ? err.message
            : t('settings.twoFactorInvalidCode', defaultValue: 'Invalid code');
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final secret = _setup?['secret'] as String?;
    return AlertDialog(
      title: Text(
        widget.enable
            ? t(
                'settings.twoFactorEnableTitle',
                defaultValue: 'Enable two-factor authentication',
              )
            : t(
                'settings.twoFactorDisableTitle',
                defaultValue: 'Disable two-factor authentication',
              ),
      ),
      content: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.start,
        spacing: MoleculeTheme.of(context).smallGap,
        children: [
          if (_error != null)
            Semantics(
              liveRegion: true,
              child: Text(
                _error!,
                style: TextStyle(color: Theme.of(context).colorScheme.error),
              ),
            ),
          if (widget.enable && _setup != null) ...[
            Text(
              t(
                'settings.twoFactorScan',
                defaultValue: 'Scan this QR code with your authenticator app, then enter the 6-digit code.',
              ),
            ),
            if (secret != null && secret.isNotEmpty)
              SelectableText(secret, key: const ValueKey('tf-secret')),
          ],
          if (!widget.enable || _setup != null)
            TextField(
              key: const ValueKey('tf-token'),
              controller: _tokenCtrl,
              decoration: InputDecoration(
                labelText: t(
                  'settings.twoFactorCode',
                  defaultValue: 'Authentication code',
                ),
              ),
            ),
        ],
      ),
      actions: [
        TextButton(
          onPressed: _busy ? null : () => Navigator.of(context).pop(false),
          child: Text(t('common.cancel', defaultValue: 'Cancel')),
        ),
        if (!widget.enable || _setup != null)
          FilledButton(
            key: const ValueKey('tf-submit'),
            onPressed: _busy ? null : _submit,
            child: Text(
              widget.enable
                  ? t(
                      'settings.twoFactorVerify',
                      defaultValue: 'Verify & enable',
                    )
                  : t('settings.twoFactorDisable', defaultValue: 'Disable'),
            ),
          ),
      ],
    );
  }
}

class _DeleteAccountDialog extends StatefulWidget {
  const _DeleteAccountDialog({required this.auth, required this.http});
  final AuthProvider auth;
  final HttpProvider? http;

  @override
  State<_DeleteAccountDialog> createState() => _DeleteAccountDialogState();
}

class _DeleteAccountDialogState extends State<_DeleteAccountDialog> {
  final _passwordCtrl = TextEditingController();
  bool _busy = false;
  String? _error;

  @override
  void dispose() {
    _passwordCtrl.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_busy) return;
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final client = widget.http;
      final userId = widget.auth.user?.id;
      if (client != null && userId != null) {
        await client.request(
          RequestConfig(
            HttpMethod.delete,
            'users/${Uri.encodeComponent(userId)}',
            data: {'password': _passwordCtrl.text},
          ),
        );
      } else {
        await widget.auth.deleteAccount();
      }
      await widget.auth.logout();
      if (mounted) Navigator.of(context).pop(true);
    } catch (err) {
      if (!mounted) return;
      setState(() {
        _busy = false;
        _error = err is RequestFailure && err.message != null
            ? err.message
            : t(
                'settings.failedToDeleteAccount',
                defaultValue: 'Failed to delete account.',
              );
      });
    }
  }

  @override
  Widget build(BuildContext context) => AlertDialog(
    title: Text(
      t('settings.deleteAccountModal.title', defaultValue: 'Delete Account'),
    ),
    content: Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: MoleculeTheme.of(context).smallGap,
      children: [
        Text(
          t(
            'settings.deleteAccountModal.warning',
            defaultValue: 'This action cannot be undone. Please enter your password to confirm.',
          ),
        ),
        if (_error != null)
          Semantics(
            liveRegion: true,
            child: Text(
              _error!,
              style: TextStyle(color: Theme.of(context).colorScheme.error),
            ),
          ),
        TextField(
          key: const ValueKey('delete-pw'),
          controller: _passwordCtrl,
          obscureText: true,
          decoration: InputDecoration(
            labelText: t(
              'settings.deleteAccountModal.password',
              defaultValue: 'Password',
            ),
          ),
        ),
      ],
    ),
    actions: [
      TextButton(
        onPressed: _busy ? null : () => Navigator.of(context).pop(false),
        child: Text(t('common.cancel', defaultValue: 'Cancel')),
      ),
      FilledButton(
        key: const ValueKey('delete-account-confirm'),
        onPressed: _busy ? null : _submit,
        child: Text(
          _busy
              ? t(
                  'settings.deleteAccountModal.deleting',
                  defaultValue: 'Deleting...',
                )
              : t('settings.deleteAccount', defaultValue: 'Delete account'),
        ),
      ),
    ],
  );
}
