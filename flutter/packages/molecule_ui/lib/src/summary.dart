import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum Scale { small, medium, large }

enum ControlSize { xs, sm, md, lg, xl }

enum Tone { primary, secondary, success, warning, error, info }

class ProgressBar extends StatelessWidget {
  const ProgressBar({
    super.key,
    this.value,
    this.max = 100,
    this.label,
    this.valueLabel,
    this.accessibleName,
    this.description,
    this.size = Scale.medium,
    this.color = Tone.primary,
    this.showValue = false,
    this.indeterminate = false,
  });
  final double? value;
  final double max;
  final String? label, valueLabel, accessibleName, description;
  final Scale size;
  final Tone color;
  final bool showValue;
  final bool indeterminate;

  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final i18n = I18nScope.maybeOf(context) ?? translations;
    final isIndeterminate = indeterminate || value == null;
    final double? normalized = isIndeterminate
        ? null
        : (max <= 0 ? 0.0 : (value! / max).clamp(0.0, 1.0));
    final String? trailingValue =
        valueLabel ??
        (showValue && normalized != null
            ? '${(normalized * 100).round()}%'
            : null);
    return ListenableBuilder(
      listenable: i18n,
      builder: (context, _) => Column(
        mainAxisSize: MainAxisSize.min,
        spacing: theme.smallGap,
        children: [
          if (label != null || trailingValue != null)
            Row(
              children: [
                Expanded(child: Text(label ?? '')),
                if (trailingValue != null) Text(trailingValue),
              ],
            ),
          Semantics(
            hint: description,
            child: LinearProgressIndicator(
              semanticsLabel:
                  accessibleName ??
                  label ??
                  i18n.translate('progressBar.label', defaultValue: 'Progress'),
              value: normalized,
              color: theme.tone(context, color.name),
              minHeight: theme.trackHeight(size.name),
            ),
          ),
        ],
      ),
    );
  }
}

typedef Progress = ProgressBar;

class ProgressCard extends StatelessWidget {
  const ProgressCard({
    super.key,
    required this.title,
    required this.value,
    this.max = 100,
    this.description,
    this.icon,
    this.valueLabel,
    this.color = Tone.primary,
    this.child,
  });
  final String title;
  final String? description, valueLabel;
  final Widget? icon, child;
  final double value, max;
  final Tone color;
  @override
  Widget build(BuildContext context) => Card(
    child: Padding(
      padding: EdgeInsets.all(MoleculeTheme.of(context).gap),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        spacing: MoleculeTheme.of(context).smallGap,
        children: [
          ListTile(
            leading: icon,
            title: Semantics(header: true, child: Text(title)),
            subtitle: description == null ? null : Text(description!),
            trailing: valueLabel == null ? null : Text(valueLabel!),
          ),
          ProgressBar(
            value: value,
            max: max,
            accessibleName: title,
            description: description,
            color: color,
          ),
          if (child != null) child!,
        ],
      ),
    ),
  );
}

class RatingDisplay extends StatelessWidget {
  const RatingDisplay({
    super.key,
    required this.value,
    this.max = 5,
    this.reviewCount,
    this.onReviewsClick,
    this.size = Scale.medium,
    this.onChange,
    this.ariaLabel,
  });
  final double value;
  final int max;
  final int? reviewCount;
  final VoidCallback? onReviewsClick;
  final Scale size;
  final ValueChanged<int>? onChange;
  final String? ariaLabel;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    final side = theme.ratingSize(size.name);
    final colors = Theme.of(context).colorScheme;
    Widget star(int i) => ExcludeSemantics(
      child: Stack(
        children: [
          Icon(Icons.star, size: side, color: colors.outlineVariant),
          ClipRect(
            child: Align(
              alignment: AlignmentDirectional.centerStart,
              widthFactor: (value - i).clamp(0, 1),
              child: Icon(Icons.star, size: side, color: colors.primary),
            ),
          ),
        ],
      ),
    );
    return ListenableBuilder(
      listenable: translations,
      builder: (context, _) => Semantics(
        container: true,
        label:
            ariaLabel ??
            t(
              'ratingDisplay.aria.rating',
              values: {
                'value': value % 1 == 0 ? value.toInt() : value,
                'max': max,
              },
              defaultValue: 'Rating: {{value}} of {{max}}',
            ),
        child: Wrap(
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            for (var i = 0; i < max; i++)
              if (onChange == null)
                star(i)
              else
                Semantics(
                  selected: i + 1 <= value.round(),
                  child: IconButton(
                    tooltip: t(
                      'ratingDisplay.aria.rate',
                      values: {'value': i + 1, 'max': max},
                      defaultValue: 'Rate {{value}} of {{max}}',
                    ),
                    onPressed: () => onChange!(i + 1),
                    icon: star(i),
                  ),
                ),
            if (reviewCount != null)
              if (onReviewsClick != null)
                TextButton(
                  onPressed: onReviewsClick,
                  child: Text('($reviewCount)'),
                )
              else
                Text('($reviewCount)'),
          ],
        ),
      ),
    );
  }
}

class BreadcrumbItem {
  const BreadcrumbItem(this.label, {this.to, this.icon});
  final Widget label;
  final String? to;
  final Widget? icon;
}

class Breadcrumb extends StatelessWidget {
  const Breadcrumb({
    super.key,
    required this.items,
    this.onNavigate,
    this.separator,
  });
  final List<BreadcrumbItem> items;
  final ValueChanged<String>? onNavigate;
  final Widget? separator;
  @override
  Widget build(BuildContext context) {
    Widget itemAt(int i) {
      final item = items[i];
      final content = Row(
        mainAxisSize: MainAxisSize.min,
        children: [if (item.icon != null) item.icon!, item.label],
      );
      final to = item.to;
      if (i == items.length - 1 || to == null || to.isEmpty)
        return Semantics(selected: i == items.length - 1, child: content);
      return TextButton(
        onPressed: () => onNavigate == null
            ? Navigator.of(context).pushNamed(to)
            : onNavigate!(to),
        child: content,
      );
    }

    return ListenableBuilder(
      listenable: translations,
      builder: (context, _) => Semantics(
        container: true,
        label: t('breadcrumb.aria.breadcrumb', defaultValue: 'Breadcrumb'),
        child: Wrap(
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            for (int i = 0; i < items.length; i++) ...[
              if (i > 0)
                ExcludeSemantics(
                  child: separator ?? const Icon(Icons.chevron_right),
                ),
              itemAt(i),
            ],
          ],
        ),
      ),
    );
  }
}

class CtaCard extends StatelessWidget {
  const CtaCard({
    super.key,
    required this.title,
    this.eyebrow,
    this.description,
    this.action,
    this.media,
    this.direction = Axis.vertical,
  });
  final Widget title;
  final Widget? eyebrow, description, action, media;
  final Axis direction;
  @override
  Widget build(BuildContext context) {
    final tokens = MoleculeTheme.of(context);
    final body = Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: tokens.smallGap,
      children: [
        if (eyebrow != null) eyebrow!,
        Semantics(
          header: true,
          child: DefaultTextStyle.merge(
            style: Theme.of(context).textTheme.titleLarge,
            child: title,
          ),
        ),
        if (description != null) description!,
        if (action != null) action!,
      ],
    );
    return Card(
      child: Padding(
        padding: EdgeInsets.all(tokens.largeGap),
        child: Flex(
          direction: direction,
          mainAxisSize: MainAxisSize.min,
          spacing: tokens.gap,
          children: [
            if (media != null) media!,
            if (direction == Axis.horizontal) Expanded(child: body) else body,
          ],
        ),
      ),
    );
  }
}
