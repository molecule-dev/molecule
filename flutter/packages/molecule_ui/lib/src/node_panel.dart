import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class NodeEditorPanel extends StatelessWidget {
  const NodeEditorPanel({
    super.key,
    required this.title,
    required this.child,
    this.footer,
    this.onClose,
    this.closeAriaLabel,
    this.width,
  });
  final Widget title, child;
  final Widget? footer;
  final VoidCallback? onClose;
  final String? closeAriaLabel;
  final double? width;
  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final tokens = MoleculeTheme.of(context);
      return SizedBox(
        width: width ?? tokens.formWidth,
        child: Material(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              ListTile(
                title: Semantics(header: true, child: title),
                trailing: onClose == null
                    ? null
                    : IconButton(
                        onPressed: onClose,
                        tooltip:
                            closeAriaLabel ??
                            t(
                              'nodeEditorPanel.close',
                              defaultValue: 'Close panel',
                            ),
                        icon: const Icon(Icons.close),
                      ),
              ),
              Expanded(
                child: SingleChildScrollView(
                  padding: EdgeInsets.all(tokens.gap),
                  child: child,
                ),
              ),
              if (footer != null)
                Padding(padding: EdgeInsets.all(tokens.gap), child: footer),
            ],
          ),
        ),
      );
    },
  );
}

class NodeEditorSection extends StatelessWidget {
  const NodeEditorSection({
    super.key,
    required this.label,
    required this.child,
    this.trailing,
    this.gap,
  });
  final Widget label, child;
  final Widget? trailing;
  final double? gap;
  @override
  Widget build(BuildContext context) => Column(
    mainAxisSize: MainAxisSize.min,
    spacing: gap ?? MoleculeTheme.of(context).smallGap,
    children: [
      Row(
        children: [
          Expanded(
            child: DefaultTextStyle.merge(
              style: Theme.of(context).textTheme.labelLarge,
              child: label,
            ),
          ),
          ?trailing,
        ],
      ),
      child,
    ],
  );
}

class NodeEditorRadioGroup<T extends Object> extends StatelessWidget {
  const NodeEditorRadioGroup({
    super.key,
    required this.options,
    required this.value,
    required this.onChanged,
  });
  final Map<T, Widget> options;
  final T value;
  final ValueChanged<T> onChanged;
  @override
  Widget build(BuildContext context) => RadioGroup<T>(
    groupValue: value,
    onChanged: (v) {
      if (v != null) onChanged(v);
    },
    child: Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        for (final option in options.entries)
          RadioListTile<T>(
            value: option.key,
            title: option.value,
            selected: option.key == value,
          ),
      ],
    ),
  );
}

class NodeEditorSlider extends StatelessWidget {
  const NodeEditorSlider({
    super.key,
    required this.label,
    required this.value,
    required this.onChanged,
    this.min = 0,
    this.max = 1,
    this.step = .1,
    this.valueDisplay,
  }) : assert(max > min),
       assert(step > 0),
       assert(value >= min && value <= max);
  final String label;
  final double value, min, max, step;
  final String? valueDisplay;
  final ValueChanged<double> onChanged;
  @override
  Widget build(BuildContext context) => NodeEditorSection(
    label: Text(label),
    trailing: Text(valueDisplay ?? value.toString()),
    child: Semantics(
      label: label,
      child: Slider(
        value: value,
        min: min,
        max: max,
        divisions: ((max - min) / step).round().clamp(1, 1 << 30),
        semanticFormatterCallback: (v) =>
            v == value && valueDisplay != null ? valueDisplay! : v.toString(),
        onChanged: (v) => onChanged(
          (min + ((v - min) / step).round() * step).clamp(min, max),
        ),
      ),
    ),
  );
}

class NodeEditorToggle extends StatelessWidget {
  const NodeEditorToggle({
    super.key,
    required this.title,
    required this.checked,
    required this.onChanged,
    this.subtitle,
    this.icon,
    this.ariaLabel,
  });
  final Widget title;
  final Widget? subtitle, icon;
  final String? ariaLabel;
  final bool checked;
  final ValueChanged<bool> onChanged;
  @override
  Widget build(BuildContext context) => SwitchListTile.adaptive(
    title: ariaLabel == null
        ? title
        : Semantics(label: ariaLabel, excludeSemantics: true, child: title),
    subtitle: subtitle,
    secondary: icon,
    value: checked,
    onChanged: onChanged,
  );
}
