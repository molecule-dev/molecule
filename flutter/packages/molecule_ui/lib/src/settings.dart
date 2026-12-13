import 'package:material_ui/material_ui.dart' hide Card;
import 'package:molecule_core/molecule_core.dart';

import 'controls.dart';

typedef SettingsSidebarItem = ({String id, Widget label, Widget? icon});

class SettingsSidebar extends StatelessWidget {
  const SettingsSidebar({
    super.key,
    required this.items,
    required this.activeId,
    required this.onSelect,
    this.footer,
    this.ariaLabel,
  });
  final List<SettingsSidebarItem> items;
  final String activeId;
  final ValueChanged<String> onSelect;
  final Widget? footer;
  final String? ariaLabel;
  @override
  Widget build(BuildContext context) => Semantics(
    container: true,
    explicitChildNodes: true,
    label:
        ariaLabel ??
        t('settingsContainer.aria.settings', defaultValue: 'Settings'),
    child: Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        for (final item in items)
          ListTile(
            leading: item.icon,
            title: item.label,
            selected: activeId == item.id,
            onTap: () => onSelect(item.id),
          ),
        ?footer,
      ],
    ),
  );
}

class SettingsSection extends StatelessWidget {
  const SettingsSection({
    super.key,
    required this.title,
    required this.child,
    this.description,
    this.footer,
  });
  final Widget title, child;
  final Widget? description, footer;
  @override
  Widget build(BuildContext context) => Card(
    child: Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      spacing: MoleculeTheme.of(context).gap,
      children: [
        Semantics(
          header: true,
          child: DefaultTextStyle.merge(
            style: Theme.of(context).textTheme.titleMedium,
            child: title,
          ),
        ),
        ?description,
        child,
        ?footer,
      ],
    ),
  );
}

class SettingsLayout extends StatelessWidget {
  const SettingsLayout({
    super.key,
    required this.sidebar,
    required this.child,
    this.header,
    this.actions,
  });
  final Widget sidebar, child;
  final Widget? header;
  final SettingsActionsBar? actions;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return Column(
      children: [
        ?header,
        Expanded(
          child: SingleChildScrollView(
            padding: EdgeInsets.all(theme.gap),
            child: LayoutBuilder(
              builder: (context, c) {
                final content = Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  spacing: theme.gap,
                  children: [child, if (actions?.sticky == false) actions!],
                );
                if (c.maxWidth < theme.formWidth * 2)
                  return Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    spacing: theme.gap,
                    children: [sidebar, content],
                  );
                return Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  spacing: theme.gap,
                  children: [
                    Expanded(child: sidebar),
                    Expanded(flex: 3, child: content),
                  ],
                );
              },
            ),
          ),
        ),
        if (actions?.sticky == true) actions!,
      ],
    );
  }
}

String _shortAge(Duration age) {
  final s = age.inSeconds;
  if (s < 5) return t('settingsActions.justNow', defaultValue: 'just now');
  final (value, unit) = s < 60
      ? (s, 's')
      : s < 3600
      ? (age.inMinutes, 'm')
      : s < 86400
      ? (age.inHours, 'h')
      : (age.inDays, 'd');
  return t(
    'settingsActions.ago.$unit',
    values: {'value': value},
    defaultValue: '{{value}}${unit} ago',
  );
}

class SettingsActionsBar extends StatelessWidget {
  const SettingsActionsBar({
    super.key,
    required this.onSave,
    this.onCancel,
    this.loading = false,
    this.disabled = false,
    this.savedAt,
    this.clock,
    this.error,
    this.leading,
    this.sticky = true,
  });
  final VoidCallback onSave;
  final VoidCallback? onCancel;
  final bool loading, disabled, sticky;
  final DateTime? savedAt;
  final DateTime Function()? clock;
  final Widget? error, leading;
  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context);
    return Material(
      color: Theme.of(context).colorScheme.surface,
      child: Padding(
        padding: EdgeInsets.all(tokens.gap),
        child: Wrap(
          spacing: tokens.smallGap,
          runSpacing: tokens.smallGap,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            ?leading,
            if (savedAt != null)
              Text(
                t(
                  'settingsActions.saved',
                  values: {
                    'at': _shortAge(
                      (clock ?? DateTime.now)().difference(savedAt!),
                    ),
                  },
                  defaultValue: 'Saved {{at}}',
                ),
              ),
            if (error != null) Semantics(liveRegion: true, child: error!),
            if (onCancel != null)
              Button(
                label: t('settingsActions.cancel', defaultValue: 'Cancel'),
                variant: ButtonVariant.text,
                onPressed: loading ? null : onCancel,
              ),
            Button(
              label: loading
                  ? t('settingsActions.saving', defaultValue: 'Saving…')
                  : t('settingsActions.save', defaultValue: 'Save changes'),
              onPressed: disabled || loading ? null : onSave,
            ),
          ],
        ),
      ),
    );
  }
}

class DangerZoneSection extends StatelessWidget {
  const DangerZoneSection({
    super.key,
    required this.title,
    required this.description,
    required this.actionLabel,
    required this.onAction,
    this.child,
    this.loading = false,
    this.disabled = false,
  });
  final Widget title, description, actionLabel;
  final Widget? child;
  final VoidCallback onAction;
  final bool loading, disabled;
  @override
  Widget build(BuildContext context) => SettingsSection(
    title: title,
    description: description,
    child: Wrap(
      spacing: MoleculeTheme.of(context).gap,
      children: [
        ?child,
        FilledButton(
          style: _danger(context),
          onPressed: loading || disabled ? null : onAction,
          child: loading
              ? Text(t('common.loading', defaultValue: '…'))
              : actionLabel,
        ),
      ],
    ),
  );
}

ButtonStyle _danger(BuildContext context) {
  final scheme = Theme.of(context).colorScheme;
  return FilledButton.styleFrom(
    backgroundColor: scheme.error,
    foregroundColor: scheme.onError,
  );
}

/// The caller owns the route. Confirmation never dismisses a failed action.
class ConfirmDialog extends StatelessWidget {
  const ConfirmDialog({
    super.key,
    required this.title,
    required this.onConfirm,
    required this.onClose,
    this.description,
    this.child,
    this.confirmLabel,
    this.cancelLabel,
    this.loading = false,
    this.destructive = false,
  });
  final Widget title;
  final Widget? description, child;
  final String? confirmLabel, cancelLabel;
  final VoidCallback onConfirm, onClose;
  final bool loading, destructive;
  @override
  Widget build(BuildContext context) {
    final i18n = I18nScope.maybeOf(context) ?? translations;
    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) => PopScope(
        canPop: !loading,
        child: AlertDialog(
          title: title,
          content: Column(
            mainAxisSize: MainAxisSize.min,
            spacing: MoleculeTheme.of(context).gap,
            children: [?description, ?child],
          ),
          scrollable: true,
          actions: [
            TextButton(
              onPressed: loading ? null : onClose,
              child: Text(
                cancelLabel ??
                    i18n.translate('confirm.cancel', defaultValue: 'Cancel'),
              ),
            ),
            FilledButton(
              style: destructive ? _danger(context) : null,
              onPressed: loading ? null : onConfirm,
              child: Text(
                loading
                    ? i18n.translate('common.loading', defaultValue: '…')
                    : confirmLabel ??
                          i18n.translate(
                            'confirm.confirm',
                            defaultValue: 'Confirm',
                          ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}

enum FlagType { boolean, multivariate, percentage, string }

typedef FlagEnvironment = ({
  String id,
  Widget label,
  bool enabled,
  num? rolloutPct,
});

class FeatureFlagRow extends StatelessWidget {
  const FeatureFlagRow({
    super.key,
    required this.flagKey,
    required this.name,
    required this.type,
    required this.environments,
    required this.onToggle,
    this.description,
  });
  final String flagKey;
  final Widget name;
  final Widget? description;
  final FlagType type;
  final List<FlagEnvironment> environments;
  final void Function(String, String, bool) onToggle;
  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context);
    final typeLabel = t(
      'flagType.${type.name}',
      defaultValue: const [
        'Boolean',
        'Multivariate',
        'Percentage',
        'String',
      ][type.index],
    );
    return Wrap(
      spacing: tokens.gap,
      runSpacing: tokens.smallGap,
      children: [
        Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Wrap(
              spacing: tokens.smallGap,
              children: [
                name,
                Text(typeLabel, style: Theme.of(context).textTheme.labelSmall),
              ],
            ),
            Text(flagKey),
            ?description,
          ],
        ),
        for (final env in environments)
          Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              env.label,
              Wrap(
                crossAxisAlignment: WrapCrossAlignment.center,
                children: [
                  Semantics(
                    label: t(
                      'featureFlagRow.aria.flagInEnvironment',
                      values: {'flag': flagKey, 'environment': env.id},
                      defaultValue: '{{flag}} in {{environment}}',
                    ),
                    child: Switch(
                      value: env.enabled,
                      onChanged: (value) => onToggle(flagKey, env.id, value),
                    ),
                  ),
                  if (type == FlagType.percentage && env.rolloutPct != null)
                    Text('${env.rolloutPct}%'),
                ],
              ),
            ],
          ),
      ],
    );
  }
}
