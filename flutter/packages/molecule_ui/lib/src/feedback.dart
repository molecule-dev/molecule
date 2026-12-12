import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class Spinner extends StatelessWidget {
  const Spinner({super.key, this.label, this.value})
    : assert(value == null || (value >= 0 && value <= 1));
  final String? label;
  final double? value;
  @override
  Widget build(BuildContext context) => CircularProgressIndicator.adaptive(
    value: value,
    semanticsLabel: label ?? t('ui.spinner.loading', defaultValue: 'Loading'),
    semanticsValue: value == null
        ? null
        : t(
            'ui.progress.value',
            defaultValue: '{{value}}%',
            values: {'value': (value! * 100).round()},
          ),
  );
}

class Avatar extends StatelessWidget {
  const Avatar({super.key, required this.name, this.image, this.onImageError});
  final String name;
  final ImageProvider? image;
  final ImageErrorListener? onImageError;
  @override
  Widget build(BuildContext context) {
    final parts = name
        .trim()
        .split(RegExp(r'\s+'))
        .where((part) => part.isNotEmpty)
        .toList();
    final initials = parts.isEmpty
        ? t('ui.avatar.fallback', defaultValue: '?')
        : [
            parts.first,
            if (parts.length > 1) parts.last,
          ].map((part) => part.characters.first.toUpperCase()).join();
    return Semantics(
      image: true,
      label: parts.isEmpty ? t('ui.avatar.alt', defaultValue: 'Avatar') : name,
      excludeSemantics: true,
      child: CircleAvatar(
        foregroundImage: image,
        onForegroundImageError: image == null ? null : onImageError,
        child: Text(initials),
      ),
    );
  }
}

class Alert extends StatelessWidget {
  const Alert({
    super.key,
    required this.message,
    this.title,
    this.onDismiss,
    this.icon = Icons.info_outline,
  });
  final String message;
  final String? title;
  final VoidCallback? onDismiss;
  final IconData icon;
  @override
  Widget build(BuildContext context) => Semantics(
    liveRegion: true,
    child: ListTile(
      leading: Icon(icon),
      title: Text(title ?? message),
      subtitle: title == null ? null : Text(message),
      trailing: onDismiss == null
          ? null
          : IconButton(
              tooltip: t('ui.alert.dismiss', defaultValue: 'Dismiss'),
              onPressed: onDismiss,
              icon: const Icon(Icons.close),
            ),
    ),
  );
}

typedef EmptyView = ({String title, String? description, Widget action});

class EmptyState extends StatelessWidget {
  factory EmptyState.fromView(EmptyView view, {Key? key, IconData? icon}) =>
      EmptyState(
        key: key,
        title: view.title,
        description: view.description,
        action: view.action,
        icon: icon,
      );
  const EmptyState({
    super.key,
    required this.title,
    this.description,
    this.icon,
    this.action,
  });
  final String title;
  final String? description;
  final IconData? icon;
  final Widget? action;
  @override
  Widget build(BuildContext context) => EmptyContent(
    title: Text(title, textAlign: TextAlign.center),
    description: description == null
        ? null
        : Text(description!, textAlign: TextAlign.center),
    action: action,
    icon: icon == null ? null : Icon(icon!),
  );
}

typedef EmptyContentView = ({Widget title, Widget? description, Widget action});

class EmptyContent extends StatelessWidget {
  const EmptyContent({
    super.key,
    required this.title,
    this.description,
    this.icon,
    this.action,
  });
  factory EmptyContent.fromView(
    EmptyContentView view, {
    Key? key,
    Widget? icon,
  }) => EmptyContent(
    key: key,
    title: view.title,
    description: view.description,
    action: view.action,
    icon: icon,
  );
  final Widget title;
  final Widget? description, icon, action;
  @override
  Widget build(BuildContext context) => Center(
    child: Column(
      mainAxisSize: MainAxisSize.min,
      spacing: MoleculeTheme.of(context).gap,
      children: [
        ?icon,
        Semantics(
          header: true,
          child: DefaultTextStyle.merge(
            style: Theme.of(context).textTheme.titleMedium,
            child: title,
          ),
        ),
        ?description,
        ?action,
      ],
    ),
  );
}
