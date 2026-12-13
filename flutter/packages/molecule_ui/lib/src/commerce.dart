import 'dart:async';

import 'package:flutter/services.dart';
import 'package:intl/intl.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

enum AmountType {
  income,
  expense,
  transfer,
  other;

  String get label => t(
    'amountInput.type.$name',
    defaultValue: name[0].toUpperCase() + name.substring(1),
  );
}

enum AmountSize { medium, large, extraLarge }

class AmountInput extends StatefulWidget {
  const AmountInput({
    super.key,
    required this.amount,
    required this.onAmountChange,
    this.type,
    this.onTypeChange,
    this.typeOptions = const [AmountType.income, AmountType.expense],
    this.typeLabels = const {},
    this.currencySymbol = r'$',
    this.ariaLabel,
    this.size = AmountSize.large,
  });
  final num? amount;
  final ValueChanged<num?> onAmountChange;
  final AmountType? type;
  final ValueChanged<AmountType>? onTypeChange;
  final List<AmountType> typeOptions;
  final Map<AmountType, String> typeLabels;
  final String currencySymbol;
  final String? ariaLabel;
  final AmountSize size;
  @override
  State<AmountInput> createState() => _AmountInputState();
}

class _AmountInputState extends State<AmountInput> {
  late final _controller = TextEditingController(
    text: widget.amount?.toString(),
  );
  String _clean(String raw) => raw.replaceAll(RegExp('[^0-9.-]'), '');
  @override
  void didUpdateWidget(AmountInput oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.amount != widget.amount &&
        num.tryParse(_clean(_controller.text)) != widget.amount)
      _controller.text = widget.amount?.toString() ?? '';
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final styles = Theme.of(context).textTheme;
    return Column(
      mainAxisSize: MainAxisSize.min,
      spacing: MoleculeTheme.of(context).gap,
      children: [
        if (widget.onTypeChange != null)
          Wrap(
            spacing: MoleculeTheme.of(context).smallGap,
            children: [
              for (final type in widget.typeOptions)
                ChoiceChip(
                  label: Text(widget.typeLabels[type] ?? type.label),
                  selected: widget.type == type,
                  onSelected: (_) => widget.onTypeChange!(type),
                ),
            ],
          ),
        TextField(
          controller: _controller,
          style: switch (widget.size) {
            AmountSize.medium => styles.headlineSmall,
            AmountSize.large => styles.displaySmall,
            AmountSize.extraLarge => styles.displayMedium,
          },
          decoration: InputDecoration(
            prefixText: widget.currencySymbol,
            labelText:
                widget.ariaLabel ??
                t('amountInput.ariaLabel', defaultValue: 'Amount'),
          ),
          keyboardType: const TextInputType.numberWithOptions(
            decimal: true,
            signed: true,
          ),
          onChanged: (input) {
            final raw = _clean(input);
            if (raw.isEmpty || raw == '-') {
              widget.onAmountChange(null);
              return;
            }
            final n = num.tryParse(raw);
            if (n != null && n.isFinite) widget.onAmountChange(n);
          },
        ),
      ],
    );
  }
}

class PriceRangeSlider extends StatelessWidget {
  const PriceRangeSlider({
    super.key,
    required this.min,
    required this.max,
    required this.value,
    required this.onChanged,
    this.step = 1,
    this.formatValue,
    this.label,
  }) : assert(min < max && step > 0);
  final double min, max, step;
  final RangeValues value;
  final ValueChanged<RangeValues> onChanged;
  final String Function(double)? formatValue;
  final Widget? label;
  @override
  Widget build(BuildContext context) {
    String fmt(double v) =>
        formatValue?.call(v) ??
        (r'$' +
            NumberFormat.decimalPattern(numberLocale(translations.locale))
                .format(v));
    final low = t('priceRangeSlider.aria.minimum', defaultValue: 'Minimum'),
        high = t('priceRangeSlider.aria.maximum', defaultValue: 'Maximum');
    double snap(double v) =>
        (min + ((v - min) / step).round() * step).clamp(min, max);
    Widget control(String name, double v, ValueChanged<double> update) =>
        Semantics(
          label: name,
          child: Slider(
            min: min,
            max: max,
            value: v,
            semanticFormatterCallback: fmt,
            label: fmt(v),
            divisions: ((max - min) / step).ceil(),
            onChanged: (next) => update(snap(next)),
          ),
        );
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        ?label,
        Wrap(
          spacing: MoleculeTheme.of(context).gap,
          children: [Text(fmt(value.start)), Text(fmt(value.end))],
        ),
        control(
          low,
          value.start,
          (next) =>
              onChanged(RangeValues(next.clamp(min, value.end), value.end)),
        ),
        control(
          high,
          value.end,
          (next) =>
              onChanged(RangeValues(value.start, next.clamp(value.start, max))),
        ),
      ],
    );
  }
}

class RatingForm extends StatefulWidget {
  const RatingForm({
    super.key,
    required this.onSubmit,
    this.max = 5,
    this.defaultRating = 0,
    this.requireComment = false,
    this.title,
    this.commentPlaceholder,
    this.submitLabel,
  }) : assert(max > 0 && defaultRating >= 0 && defaultRating <= max);
  final FutureOr<void> Function(int, String) onSubmit;
  final int max, defaultRating;
  final bool requireComment;
  final Widget? title, submitLabel;
  final String? commentPlaceholder;
  @override
  State<RatingForm> createState() => _RatingFormState();
}

class _RatingFormState extends State<RatingForm> {
  late int rating = widget.defaultRating;
  int hover = 0;
  bool busy = false, failed = false, missing = false;
  final comment = TextEditingController();
  final nodes = <int, FocusNode>{};
  @override
  void didUpdateWidget(RatingForm oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (rating > widget.max) rating = widget.max;
  }

  @override
  void dispose() {
    for (final node in nodes.values) {
      node.dispose();
    }
    comment.dispose();
    super.dispose();
  }

  Future<void> submit() async {
    if (rating == 0 || busy) return;
    if (widget.requireComment && comment.text.trim().isEmpty) {
      setState(() => missing = true);
      return;
    }
    setState(() {
      busy = true;
      failed = false;
      missing = false;
    });
    try {
      await widget.onSubmit(rating, comment.text);
    } catch (_) {
      if (mounted) setState(() => failed = true);
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  void choose(int n) {
    setState(() => rating = n);
    nodes[n]?.requestFocus();
  }

  @override
  Widget build(BuildContext context) {
    final active = rating == 0 ? 1 : rating;
    void move(int delta) => choose((active - 1 + delta) % widget.max + 1);
    return Column(
      mainAxisSize: MainAxisSize.min,
      spacing: MoleculeTheme.of(context).gap,
      children: [
        ?widget.title,
        Semantics(
          container: true,
          label: t('rating.label', defaultValue: 'Rating'),
          explicitChildNodes: true,
          child: CallbackShortcuts(
            bindings: {
              const SingleActivator(LogicalKeyboardKey.arrowRight): () =>
                  move(1),
              const SingleActivator(LogicalKeyboardKey.arrowDown): () =>
                  move(1),
              const SingleActivator(LogicalKeyboardKey.arrowLeft): () =>
                  move(-1),
              const SingleActivator(LogicalKeyboardKey.arrowUp): () => move(-1),
              const SingleActivator(LogicalKeyboardKey.home): () => choose(1),
              const SingleActivator(LogicalKeyboardKey.end): () =>
                  choose(widget.max),
            },
            child: Wrap(
              children: [
                for (int n = 1; n <= widget.max; n++)
                  MouseRegion(
                    onEnter: (_) => setState(() => hover = n),
                    onExit: (_) => setState(() => hover = 0),
                    child: Semantics(
                      checked: n == rating,
                      inMutuallyExclusiveGroup: true,
                      child: IconButton(
                        focusNode: nodes.putIfAbsent(n, () => FocusNode())
                          ..skipTraversal = n != active,
                        tooltip: t(
                          'rating.star',
                          values: {'n': n, 'max': widget.max},
                          defaultValue: '{{n}} of {{max}}',
                        ),
                        onPressed: busy ? null : () => choose(n),
                        icon: Icon(
                          n <= (hover > 0 ? hover : rating)
                              ? Icons.star
                              : Icons.star_border,
                        ),
                      ),
                    ),
                  ),
              ],
            ),
          ),
        ),
        TextField(
          controller: comment,
          minLines: 2,
          maxLines: null,
          readOnly: busy,
          decoration: InputDecoration(
            labelText: t('rating.comment', defaultValue: 'Comment'),
            hintText:
                widget.commentPlaceholder ??
                t(
                  'rating.commentPlaceholder',
                  defaultValue: 'Share your thoughts (optional)',
                ),
            errorText: missing
                ? t('rating.required', defaultValue: 'Enter a comment.')
                : null,
          ),
        ),
        if (failed)
          Semantics(
            liveRegion: true,
            child: Text(
              t('rating.failed', defaultValue: 'Could not submit review.'),
            ),
          ),
        FilledButton(
          onPressed: busy || rating == 0 ? null : submit,
          child: busy
              ? Text(t('rating.submitting', defaultValue: 'Submitting…'))
              : widget.submitLabel ??
                    Text(t('rating.submit', defaultValue: 'Submit review')),
        ),
      ],
    );
  }
}
