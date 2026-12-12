import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'feedback.dart' show Avatar;

enum StatusKind {
  success,
  warning,
  error,
  info,
  neutral;

  Color resolve(BuildContext context) => this == neutral
      ? Theme.of(context).colorScheme.secondary
      : MoleculeTheme.of(context).tone(context, name);
}

class StatusBadge extends StatelessWidget {
  const StatusBadge(
    this.label, {
    super.key,
    this.icon,
    this.kind = StatusKind.neutral,
    this.uppercase = false,
  });
  final String label;
  final Widget? icon;
  final StatusKind kind;
  final bool uppercase;
  @override
  Widget build(BuildContext context) => Chip(
    avatar: icon,
    shape: uppercase ? const StadiumBorder() : null,
    label: Text(uppercase ? label.toUpperCase() : label),
    side: BorderSide(color: kind.resolve(context)),
  );
}

class StatusPill extends StatelessWidget {
  const StatusPill(
    this.label, {
    super.key,
    this.kind = StatusKind.neutral,
    this.dot = true,
  });
  final String label;
  final StatusKind kind;
  final bool dot;
  @override
  Widget build(BuildContext context) => Chip(
    shape: const StadiumBorder(),
    avatar: dot ? NotificationDot(variant: kind) : null,
    label: Text(label),
  );
}

class NotificationDot extends StatelessWidget {
  const NotificationDot({
    super.key,
    this.visible = true,
    this.variant = StatusKind.error,
    this.size,
    this.corner = false,
  });
  final bool visible, corner;
  final StatusKind variant;
  final double? size;
  @override
  Widget build(BuildContext context) {
    if (!visible) return const SizedBox.shrink();
    final tokens = MoleculeTheme.of(context);
    final dot = ExcludeSemantics(
      child: SizedBox.square(
        dimension: size ?? tokens.smallGap,
        child: DecoratedBox(
          decoration: BoxDecoration(
            shape: BoxShape.circle,
            color: variant.resolve(context),
          ),
        ),
      ),
    );
    return corner
        ? PositionedDirectional(
            top: tokens.dotOffset,
            end: tokens.dotOffset,
            child: dot,
          )
        : dot;
  }
}

class NotificationBadge extends StatelessWidget {
  const NotificationBadge({
    super.key,
    required this.count,
    this.hideOnZero = true,
    this.max = 99,
    this.variant = StatusKind.error,
  });
  final int count, max;
  final bool hideOnZero;
  final StatusKind variant;
  @override
  Widget build(BuildContext context) {
    if (hideOnZero && count <= 0) return const SizedBox.shrink();
    final background = variant.resolve(context);
    final palette = Theme.of(context).colorScheme;
    final foreground =
        ThemeData.estimateBrightnessForColor(background) == palette.brightness
        ? palette.onSurface
        : palette.surface;
    return Semantics(
      label: count.toString(),
      excludeSemantics: true,
      child: Badge(
        backgroundColor: background,
        textColor: foreground,
        label: Text(count > max ? '$max+' : count.toString()),
      ),
    );
  }
}

class NotificationWrapper extends StatelessWidget {
  const NotificationWrapper({
    super.key,
    required this.count,
    required this.child,
    this.hideOnZero = true,
    this.variant = StatusKind.error,
    this.placement = Alignment.topRight,
  });
  final int count;
  final bool hideOnZero;
  final StatusKind variant;
  final Alignment placement;
  final Widget child;
  @override
  Widget build(BuildContext context) {
    final offset = MoleculeTheme.of(context).badgeOffset;
    return Stack(
      clipBehavior: Clip.none,
      children: [
        child,
        Positioned(
          top: placement.y < 0 ? -offset : null,
          bottom: placement.y >= 0 ? -offset : null,
          left: placement.x < 0 ? -offset : null,
          right: placement.x >= 0 ? -offset : null,
          child: NotificationBadge(
            count: count,
            hideOnZero: hideOnZero,
            variant: variant,
          ),
        ),
      ],
    );
  }
}

enum AvatarSize {
  extraSmall,
  small,
  medium,
  large;

  double side(MoleculeTheme theme) => switch (this) {
    extraSmall => theme.largeGap,
    small => theme.gap * 2,
    medium => theme.largeGap + theme.gap,
    large => theme.largeGap * 2,
  };
}

class AvatarPerson {
  const AvatarPerson(this.name, {this.image, this.alt});
  final String name;
  final ImageProvider? image;
  final String? alt;
  Widget build(BuildContext context, AvatarSize size) => Semantics(
    image: true,
    label: alt ?? name,
    excludeSemantics: true,
    child: SizedBox.square(
      dimension: size.side(MoleculeTheme.of(context)),
      child: FittedBox(
        child: Avatar(name: name, image: image),
      ),
    ),
  );
}

class AvatarStack extends StatelessWidget {
  const AvatarStack({
    super.key,
    required this.people,
    this.max = 4,
    this.size = AvatarSize.small,
  }) : assert(max >= 0);
  final List<AvatarPerson> people;
  final int max;
  final AvatarSize size;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final side = size.side(theme);
    final stride = side - theme.smallGap;
    final shown = people.take(max).toList();
    final extra = people.length - shown.length;
    if (people.isEmpty) return const SizedBox.shrink();
    return ListenableBuilder(
      listenable: translations,
      builder: (context, _) => SizedBox(
        height: side,
        width: side + stride * (shown.length - (extra > 0 ? 0 : 1)),
        child: Stack(
          children: [
            for (final (i, person) in shown.indexed)
              PositionedDirectional(
                start: i * stride,
                child: person.build(context, size),
              ),
            if (extra > 0)
              PositionedDirectional(
                start: shown.length * stride,
                child: Semantics(
                  excludeSemantics: true,
                  label: t(
                    'avatarStack.more',
                    values: {'count': extra},
                    defaultValue: '+{{count}} more',
                  ),
                  child: CircleAvatar(
                    radius: side / 2,
                    child: FittedBox(
                      child: Text(
                        '${t("avatarStack.overflowPrefix", defaultValue: "+")}$extra',
                      ),
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}

class UserChip extends StatelessWidget {
  const UserChip({
    super.key,
    required this.person,
    this.href,
    this.onNavigate,
    this.nameLinkBuilder,
    this.onTap,
    this.subtitle,
    this.trailing,
    this.size = AvatarSize.small,
  });
  final AvatarPerson person;
  final String? href;
  final ValueChanged<String>? onNavigate;
  final Widget Function(BuildContext, String, Widget, VoidCallback)?
  nameLinkBuilder;
  final VoidCallback? onTap;
  final Widget? subtitle, trailing;
  final AvatarSize size;
  @override
  Widget build(BuildContext context) {
    final avatar = person.build(context, size);
    final target = href;
    void navigate() {
      if (target == null) return;
      if (onNavigate != null) {
        onNavigate!(target);
      } else {
        Navigator.of(context).pushNamed(target);
      }
    }

    return ListTile(
      onTap: onTap,
      leading: target == null ? avatar : ExcludeSemantics(child: avatar),
      title: target == null
          ? Text(person.name)
          : Semantics(
              link: true,
              child:
                  nameLinkBuilder?.call(
                    context,
                    target,
                    Text(person.name),
                    navigate,
                  ) ??
                  TextButton(onPressed: navigate, child: Text(person.name)),
            ),
      subtitle: subtitle,
      trailing: trailing,
    );
  }
}
