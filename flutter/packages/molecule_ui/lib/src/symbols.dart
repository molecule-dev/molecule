import 'package:flutter_svg/flutter_svg.dart';
import 'package:material_ui/material_ui.dart';
import 'package:molecule_core/molecule_core.dart';

class MoleculeIcon extends StatelessWidget {
  const MoleculeIcon(this.name, {super.key, this.size, this.label, this.color});
  final String name;
  final double? size;
  final String? label;
  final Color? color;
  @override
  Widget build(BuildContext context) {
    final theme = IconTheme.of(context);
    final side = size ?? theme.size ?? MoleculeTheme.of(context).largeGap;
    return SvgPicture.string(
      getIcon(name).markup(),
      width: side,
      height: side,
      theme: SvgTheme(
        currentColor:
            color ?? theme.color ?? Theme.of(context).colorScheme.onSurface,
      ),
      semanticsLabel: label,
      excludeFromSemantics: label == null,
    );
  }
}

class CountryFlag extends StatelessWidget {
  const CountryFlag(this.code, {super.key, this.height, this.label});
  final String code;
  final double? height;
  final String? label;
  @override
  Widget build(BuildContext context) {
    final entry = getCountryFlag(code);
    final h = height ?? MoleculeTheme.of(context).gap;
    if (entry == null) return Text(code.toUpperCase(), semanticsLabel: label);
    return SvgPicture.string(
      entry.svg,
      width: h * entry.aspectRatio,
      height: h,
      semanticsLabel: label,
      excludeFromSemantics: label == null,
    );
  }
}
