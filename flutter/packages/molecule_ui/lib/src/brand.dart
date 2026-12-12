import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class AuthBrandHeaderChip extends StatelessWidget {
  const AuthBrandHeaderChip(
    this.icon, {
    super.key,
    this.gradient,
    this.square = false,
  });
  final Widget icon;
  final Gradient? gradient;
  final bool square;
  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final tokens = MoleculeTheme.of(context);
    return ExcludeSemantics(
      child: Container(
        width: tokens.largeGap * 2,
        height: tokens.largeGap * 2,
        alignment: Alignment.center,
        decoration: BoxDecoration(
          gradient: gradient,
          color: gradient == null ? theme.colorScheme.primary : null,
          shape: square ? BoxShape.rectangle : BoxShape.circle,
          borderRadius: square ? BorderRadius.circular(tokens.radius) : null,
          boxShadow: [
            BoxShadow(
              color: tokens.tone(context, 'shadow'),
              blurRadius: tokens.smallGap,
            ),
          ],
        ),
        child: IconTheme(
          data: IconThemeData(
            size: theme.textTheme.headlineLarge?.fontSize,
            color: theme.colorScheme.onPrimary,
          ),
          child: icon,
        ),
      ),
    );
  }
}

class AuthBrandHeaderWordmark extends StatelessWidget {
  const AuthBrandHeaderWordmark(this.child, {super.key, this.color});
  final Widget child;
  final Color? color;
  @override
  Widget build(BuildContext context) => Semantics(
    header: true,
    child: DefaultTextStyle.merge(
      style: Theme.of(context).textTheme.displaySmall?.copyWith(color: color),
      textAlign: TextAlign.center,
      child: child,
    ),
  );
}

class AuthBrandHeaderTagline extends StatelessWidget {
  const AuthBrandHeaderTagline(this.child, {super.key});
  final Widget child;
  @override
  Widget build(BuildContext context) => DefaultTextStyle.merge(
    style: Theme.of(context).textTheme.bodyMedium
        ?.copyWith(color: Theme.of(context).colorScheme.onSurfaceVariant),
    textAlign: TextAlign.center,
    child: child,
  );
}

class AuthBrandHeader extends StatelessWidget {
  const AuthBrandHeader({
    super.key,
    this.appName = '',
    this.tagline = '',
    this.icon,
    this.gradient,
    this.square = false,
    this.wordmarkColor,
    this.child,
  });
  final String appName, tagline;
  final Widget? icon, child;
  final Gradient? gradient;
  final Color? wordmarkColor;
  final bool square;
  @override
  Widget build(BuildContext context) => Column(
    mainAxisSize: MainAxisSize.min,
    spacing: MoleculeTheme.of(context).smallGap,
    children: [
      if (child != null)
        child!
      else ...[
        if (icon != null)
          AuthBrandHeaderChip(icon!, gradient: gradient, square: square),
        AuthBrandHeaderWordmark(
          Text(
            t(
              'authBrandHeader.appName',
              values: {'appName': appName},
              defaultValue: '{{appName}}',
            ),
          ),
          color: wordmarkColor,
        ),
        AuthBrandHeaderTagline(
          Text(
            t(
              'authBrandHeader.tagline',
              values: {'tagline': tagline},
              defaultValue: '{{tagline}}',
            ),
          ),
        ),
      ],
    ],
  );
}
