import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

import 'pickers.dart';

class ColorSwatchOption {
  const ColorSwatchOption(this.value, this.color, {this.label});
  final String value;
  final Color color;
  final String? label;
}

class ColorSwatchPicker extends StatelessWidget {
  const ColorSwatchPicker({
    super.key,
    required this.swatches,
    required this.value,
    required this.onChange,
    this.size,
    this.gap,
    this.preview,
    this.accessibleName,
  });
  final List<ColorSwatchOption> swatches;
  final String value;
  final ValueChanged<String> onChange;
  final double? size, gap;
  final Widget? preview;
  final String? accessibleName;
  @override
  Widget build(BuildContext context) {
    final theme = MoleculeTheme.of(context);
    return Column(
      mainAxisSize: MainAxisSize.min,
      spacing: theme.smallGap,
      children: [
        Semantics(
          container: true,
          label: accessibleName,
          explicitChildNodes: true,
          child: Wrap(
            spacing: gap ?? theme.smallGap,
            runSpacing: gap ?? theme.smallGap,
            children: [
              for (final s in swatches)
                Semantics(
                  key: ValueKey(s.value),
                  checked: value == s.value,
                  inMutuallyExclusiveGroup: true,
                  label: s.label ?? s.value,
                  onTap: () => onChange(s.value),
                  excludeSemantics: true,
                  child: IconButton(
                    onPressed: () => onChange(s.value),
                    icon: CircleAvatar(
                      radius: (size ?? theme.largeGap) / 2,
                      backgroundColor: s.color,
                      child: value == s.value
                          ? Icon(Icons.check, size: size ?? theme.largeGap)
                          : null,
                    ),
                  ),
                ),
            ],
          ),
        ),
        ?preview,
      ],
    );
  }
}

class ColorPicker extends StatefulWidget {
  const ColorPicker({super.key, required this.value, required this.onChange});
  final String value;
  final ValueChanged<String> onChange;
  @override
  State<ColorPicker> createState() => _ColorState();
}

class _ColorState extends State<ColorPicker> {
  late final _hex = TextEditingController(
    text: rgbToHex(hexToRgb(widget.value)),
  );
  final _focus = FocusNode();
  final _channels = <String, TextEditingController>{};
  bool _dirty = false;
  double? _hue;
  @override
  void initState() {
    super.initState();
    _focus.addListener(_blur);
  }

  void _blur() {
    if (!_focus.hasFocus) _commit();
  }

  void _commit() {
    if (!_dirty) return;
    _dirty = false;
    final valid = isValidHex(_hex.text);
    final value = rgbToHex(hexToRgb(valid ? _hex.text : widget.value));
    _hex.text = value;
    if (valid) {
      _hue = null;
      widget.onChange(value);
    }
  }

  @override
  void didUpdateWidget(ColorPicker old) {
    super.didUpdateWidget(old);
    final rgb = hexToRgb(widget.value);
    for (final entry in {'r': rgb.r, 'g': rgb.g, 'b': rgb.b}.entries) {
      final c = _channels[entry.key];
      if (c != null && c.text != entry.value.toString()) {
        final text = entry.value.toString();
        c.value = TextEditingValue(
          text: text,
          selection: TextSelection.collapsed(offset: text.length),
        );
      }
    }
    if (!_dirty && old.value != widget.value)
      _hex.text = rgbToHex(hexToRgb(widget.value));
  }

  @override
  void dispose() {
    _focus.removeListener(_blur);
    _focus.dispose();
    _hex.dispose();
    for (final channel in _channels.values) {
      channel.dispose();
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: translations,
    builder: (context, _) {
      final theme = MoleculeTheme.of(context);
      final rgb = hexToRgb(widget.value);
      var hsv = rgbToHsv(rgb);
      if (hsv.saturation == 0 && _hue != null) hsv = hsv.withHue(_hue!);
      void emit(HSVColor next) {
        setState(() => _hue = next.hue);
        widget.onChange(rgbToHex(hsvToRgb(next)));
      }

      Widget slider(
        String key,
        String fallback,
        double value,
        double max,
        HSVColor Function(double) change,
      ) {
        final label = t('colorPicker.$key', defaultValue: fallback);
        return Row(
          children: [
            Expanded(child: Text(label)),
            Expanded(
              flex: 2,
              child: Semantics(
                label: label,
                child: Slider(
                  value: value.clamp(0, max),
                  max: max,
                  divisions: max.round(),
                  onChanged: (v) => emit(change(v)),
                ),
              ),
            ),
          ],
        );
      }

      Widget channel(
        String key,
        String fallback,
        int value,
        Rgb Function(int) change,
      ) => Expanded(
        child: TextFormField(
          key: ValueKey(key),
          controller: _channels.putIfAbsent(
            key,
            () => TextEditingController(text: '$value'),
          ),
          keyboardType: TextInputType.number,
          decoration: InputDecoration(
            labelText: t('colorPicker.$key', defaultValue: fallback),
          ),
          onChanged: (s) {
            final n = int.tryParse(s);
            if (n != null) widget.onChange(rgbToHex(change(n)));
          },
        ),
      );
      return Semantics(
        container: true,
        label: t('colorPicker.group', defaultValue: 'Color picker'),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          spacing: theme.smallGap,
          children: [
            Row(
              spacing: theme.gap,
              children: [
                CircleAvatar(backgroundColor: rgbColor(rgb)),
                Expanded(
                  child: TextField(
                    controller: _hex,
                    focusNode: _focus,
                    maxLength: 7,
                    decoration: InputDecoration(
                      labelText: t(
                        'colorPicker.hex',
                        defaultValue: 'HEX color',
                      ),
                    ),
                    onChanged: (_) => _dirty = true,
                    onSubmitted: (_) => _commit(),
                  ),
                ),
              ],
            ),
            slider('hue', 'Hue', hsv.hue, 360, hsv.withHue),
            slider(
              'saturation',
              'Saturation',
              hsv.saturation * 100,
              100,
              (v) => hsv.withSaturation(v / 100),
            ),
            slider(
              'value',
              'Value',
              hsv.value * 100,
              100,
              (v) => hsv.withValue(v / 100),
            ),
            Row(
              spacing: theme.smallGap,
              children: [
                channel('r', 'Red', rgb.r, (r) => (r: r, g: rgb.g, b: rgb.b)),
                channel('g', 'Green', rgb.g, (g) => (r: rgb.r, g: g, b: rgb.b)),
                channel('b', 'Blue', rgb.b, (b) => (r: rgb.r, g: rgb.g, b: b)),
              ],
            ),
          ],
        ),
      );
    },
  );
}
