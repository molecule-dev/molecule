part of 'account.dart';

class SecuritySetup {
  const SecuritySetup({this.qr, this.secret, this.keyUrl});
  final Widget? qr;
  final String? secret, keyUrl;
}

class TwoFactorSection extends StatefulWidget {
  const TwoFactorSection({
    super.key,
    required this.enabled,
    required this.setup,
    required this.verify,
    this.errorLabel = _failure,
  });
  final bool enabled;
  final Future<SecuritySetup> Function() setup;
  final Future<void> Function(bool enable, String code) verify;
  final ErrorLabel errorLabel;
  @override
  State<TwoFactorSection> createState() => _TwoFactorState();
}

class _TwoFactorState extends State<TwoFactorSection> {
  bool pending = false;
  late bool enabled = widget.enabled;
  Object? failure;
  @override
  void didUpdateWidget(TwoFactorSection old) {
    super.didUpdateWidget(old);
    if (widget.enabled != old.enabled) enabled = widget.enabled;
  }

  Future<void> change() async {
    if (pending) return;
    setState(() {
      pending = true;
      failure = null;
    });
    try {
      final enable = !enabled;
      final setup = enable ? await widget.setup() : null;
      if (!mounted) return;
      final done = await showDialog<bool>(
        context: context,
        builder: (ctx) => AlertDialog(
          scrollable: true,
          title: Text(
            enable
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
            children: [
              if (setup?.qr != null)
                Semantics(
                  label: t(
                    'settings.twoFactorQR',
                    defaultValue: 'Two-factor QR code',
                  ),
                  child: setup!.qr,
                ),
              if (setup?.secret != null) SelectableText(setup!.secret!),
              if (setup?.keyUrl != null) SelectableText(setup!.keyUrl!),
              _AccountForm(
                fields: const [_Field.token],
                action: (read) async {
                  await widget.verify(enable, read(_Field.token));
                  if (ctx.mounted) Navigator.pop(ctx, true);
                  return true;
                },
                submit: enable
                    ? t(
                        'settings.twoFactorVerify',
                        defaultValue: 'Verify & enable',
                      )
                    : t('settings.twoFactorDisable', defaultValue: 'Disable'),
                errorLabel: widget.errorLabel,
              ),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx),
              child: Text(t('common.cancel', defaultValue: 'Cancel')),
            ),
          ],
        ),
      );
      if (done == true) enabled = enable;
    } catch (error) {
      failure = error;
    } finally {
      if (mounted) setState(() => pending = false);
    }
  }

  @override
  Widget build(BuildContext context) => ListTile(
    title: Text(
      t('settings.twoFactor', defaultValue: 'Two-factor authentication'),
    ),
    subtitle: failure == null
        ? (enabled ? Text(t('settings.twoFactorOn', defaultValue: 'On')) : null)
        : Text(widget.errorLabel(failure!)),
    trailing: TextButton(
      onPressed: pending ? null : change,
      child: Text(
        enabled
            ? t('settings.twoFactorDisable', defaultValue: 'Disable')
            : t('settings.twoFactorEnable', defaultValue: 'Enable'),
      ),
    ),
  );
}

class SessionDevice {
  const SessionDevice(
    this.id,
    this.name,
    this.platform, {
    this.current = false,
    this.lastSeen,
  });
  final String id, name, platform;
  final bool current;
  final String? lastSeen;
  factory SessionDevice.fromJson(Map<String, dynamic> value) => SessionDevice(
    value['id'] as String,
    value['name'] as String? ?? '',
    value['platform'] as String? ?? '',
    current: value['isCurrent'] == true,
    lastSeen: value['lastSeen'] as String?,
  );
}

class DevicesSection extends StatefulWidget {
  const DevicesSection({
    super.key,
    required this.load,
    required this.revoke,
    this.icon,
    this.errorLabel = _failure,
  });
  final Future<List<SessionDevice>> Function() load;
  final Future<void> Function(String) revoke;
  final Widget Function(SessionDevice)? icon;
  final ErrorLabel errorLabel;
  @override
  State<DevicesSection> createState() => _DevicesState();
}

class _DevicesState extends State<DevicesSection> {
  late Future<List<SessionDevice>> fetch = widget.load();
  bool busy = false;
  Object? failure;
  String get signOut => t('settings.signOutDevice', defaultValue: 'Sign out');
  Future<void> revoke(SessionDevice row) async {
    if (busy || row.current) return;
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => AlertDialog(
        title: Text(row.name),
        content: Text(
          t(
            'settings.revokeDevice',
            defaultValue:
                "This device's access will be revoked shortly. Sign it out?",
          ),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.pop(ctx),
            child: Text(t('common.cancel', defaultValue: 'Cancel')),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(ctx, true),
            child: Text(signOut),
          ),
        ],
      ),
    );
    if (ok != true || !mounted) return;
    setState(() {
      busy = true;
      failure = null;
    });
    try {
      await widget.revoke(row.id);
      if (mounted) fetch = widget.load();
    } catch (e) {
      failure = e;
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => Card(
    title: t('settings.devices', defaultValue: 'Devices'),
    child: FutureBuilder(
      future: fetch,
      builder: (context, snapshot) {
        if (snapshot.hasError)
          return TextButton(
            onPressed: () => setState(() => fetch = widget.load()),
            child: Text(widget.errorLabel(snapshot.error!)),
          );
        if (!snapshot.hasData) return const LinearProgressIndicator();
        if (snapshot.data!.isEmpty)
          return Text(
            t('settings.noDevices', defaultValue: 'No devices found'),
          );
        return Column(
          children: [
            if (failure != null) Text(widget.errorLabel(failure!)),
            for (final row in snapshot.data!)
              ListTile(
                leading: widget.icon?.call(row),
                title: Text(row.name),
                subtitle: Text([row.platform, ?row.lastSeen].join(' · ')),
                trailing: row.current
                    ? Text(
                        t('settings.thisDevice', defaultValue: 'This Device'),
                      )
                    : TextButton(
                        onPressed: busy ? null : () => revoke(row),
                        child: Text(signOut),
                      ),
              ),
          ],
        );
      },
    ),
  );
}

class ThisDeviceSection extends StatelessWidget {
  const ThisDeviceSection({
    super.key,
    this.platform,
    this.browser,
    required this.online,
  });
  final String? platform, browser;
  final bool online;
  @override
  Widget build(BuildContext context) {
    final unknown = t('settings.unknown', defaultValue: 'Unknown');
    return Card(
      title: t('settings.thisDevice', defaultValue: 'This Device'),
      child: Column(
        children: [
          ListTile(
            title: Text(t('settings.platform', defaultValue: 'Platform')),
            subtitle: Text(platform ?? unknown),
          ),
          ListTile(
            title: Text(t('settings.browser', defaultValue: 'Browser')),
            subtitle: Text(browser ?? unknown),
          ),
          ListTile(
            title: Text(t('settings.network', defaultValue: 'Network')),
            subtitle: Text(
              online
                  ? t('settings.online', defaultValue: 'Online')
                  : t('settings.offline', defaultValue: 'Offline'),
            ),
          ),
        ],
      ),
    );
  }
}

class AccountPreferences extends StatefulWidget {
  const AccountPreferences({
    super.key,
    required this.dark,
    required this.onTheme,
    required this.notifications,
    required this.onNotifications,
    this.errorLabel = _failure,
  });
  final bool dark, notifications;
  final ValueChanged<bool> onTheme;
  final Future<void> Function(bool) onNotifications;
  final ErrorLabel errorLabel;
  @override
  State<AccountPreferences> createState() => _PreferenceState();
}

class _PreferenceState extends State<AccountPreferences> {
  Object? failure;
  bool busy = false;
  late bool enabled = widget.notifications;
  @override
  void didUpdateWidget(AccountPreferences old) {
    super.didUpdateWidget(old);
    if (old.notifications != widget.notifications)
      enabled = widget.notifications;
  }

  Future<void> toggle(bool next) async {
    setState(() {
      busy = true;
      failure = null;
    });
    try {
      await widget.onNotifications(next);
      enabled = next;
    } catch (e) {
      failure = e;
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => Column(
    children: [
      SwitchListTile(
        title: Text(t('settings.darkMode', defaultValue: 'Dark mode')),
        value: widget.dark,
        onChanged: widget.onTheme,
      ),
      SwitchListTile(
        title: Text(
          t('settings.pushNotifications', defaultValue: 'Push notifications'),
        ),
        subtitle: failure == null ? null : Text(widget.errorLabel(failure!)),
        value: enabled,
        onChanged: busy ? null : toggle,
      ),
    ],
  );
}

class LogOutDeleteSection extends StatelessWidget {
  const LogOutDeleteSection({
    super.key,
    required this.onLogout,
    required this.onDelete,
    this.errorLabel = _failure,
  });
  final VoidCallback onLogout;
  final Future<void> Function(String password) onDelete;
  final ErrorLabel errorLabel;
  @override
  Widget build(BuildContext context) {
    final label = t('settings.deleteAccount', defaultValue: 'Delete account');
    return Wrap(
      children: [
        TextButton(
          onPressed: onLogout,
          child: Text(t('settings.logOut', defaultValue: 'Sign out')),
        ),
        TextButton(
          onPressed: () => showDialog<void>(
            context: context,
            builder: (ctx) => AlertDialog(
              scrollable: true,
              title: Text(label),
              content: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    t(
                      'settings.deleteAccountModal.description',
                      defaultValue: 'This action cannot be undone. Please enter your password to confirm.',
                    ),
                  ),
                  _AccountForm(
                    fields: const [_Field.password],
                    action: (read) async {
                      await onDelete(read(_Field.password));
                      if (ctx.mounted) Navigator.pop(ctx);
                      return true;
                    },
                    submit: label,
                    errorLabel: errorLabel,
                  ),
                ],
              ),
              actions: [
                TextButton(
                  onPressed: () => Navigator.pop(ctx),
                  child: Text(t('common.cancel', defaultValue: 'Cancel')),
                ),
              ],
            ),
          ),
          child: Text(label),
        ),
      ],
    );
  }
}

class SettingsContainer extends InheritedWidget {
  const SettingsContainer({
    super.key,
    required this.onClose,
    required super.child,
  });
  final VoidCallback onClose;
  static VoidCallback? closeOf(BuildContext context) =>
      context.dependOnInheritedWidgetOfExactType<SettingsContainer>()?.onClose;
  @override
  bool updateShouldNotify(SettingsContainer oldWidget) =>
      oldWidget.onClose != onClose;
}

class BillingSection extends StatelessWidget {
  const BillingSection({super.key, this.plan, required this.upgrade});
  final String? plan;
  final VoidCallback upgrade;
  @override
  Widget build(BuildContext context) => ListTile(
    title: Text(t('settings.billing', defaultValue: 'Billing')),
    subtitle: Text(
      t('settings.plan', defaultValue: 'Plan: ') +
          (plan ?? t('settings.billing.freePlan', defaultValue: 'Free')),
    ),
    trailing: TextButton(
      onPressed: () {
        SettingsContainer.closeOf(context)?.call();
        upgrade();
      },
      child: Text(t('settings.upgrade', defaultValue: 'Upgrade')),
    ),
  );
}
