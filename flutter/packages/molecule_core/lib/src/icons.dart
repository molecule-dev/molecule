import 'dart:convert';

import 'bond.dart';
import 'i18n.dart';
import 'icon_tokens.dart';

typedef IconSet = Map<String, MoleculeIconData>;
const iconSetBond = Bond<IconSet>('icon-set');
void setIconSet(IconSet icons) => bond(iconSetBond, icons);
bool hasIconSet() => isBonded(iconSetBond);
IconSet getIconSet() =>
    get(iconSetBond) ??
    (throw StateError(
      t(
        'icons.error.noProvider',
        defaultValue: 'No icon set bonded. Call setIconSet() first.',
      ),
    ));
MoleculeIconData getIcon(String name) =>
    getIconSet()[name] ??
    (throw StateError(
      t(
        'icons.error.notFound',
        values: {'name': name},
        defaultValue: 'Icon "{{name}}" not found in the current icon set.',
      ),
    ));
String getIconDataUrl(String name, {String color = '#6b7280'}) =>
    'url("data:image/svg+xml,${Uri.encodeComponent(getIcon(name).markup(color))}")';

String _attr(String key, Object? value) => value == null
    ? ''
    : ' $key="${const HtmlEscape().convert(value.toString())}"';

class IconPath {
  const IconPath(
    this.d, {
    this.fill,
    this.fillRule,
    this.clipRule,
    this.opacity,
  });
  final String d;
  final String? fill, fillRule, clipRule;
  final num? opacity;
  String get markup =>
      '<path${_attr('d', d)}${_attr('fill', fill)}${_attr('fill-rule', fillRule)}${_attr('clip-rule', clipRule)}${_attr('opacity', opacity)}/>';
}

class MoleculeIconData {
  const MoleculeIconData(
    this.paths, {
    this.viewBox = '0 0 20 20',
    this.fill,
    this.stroke,
    this.strokeWidth,
    this.strokeLinecap,
    this.strokeLinejoin,
    this.svg,
  });
  final List<IconPath> paths;
  final String viewBox;
  final String? fill, stroke, strokeLinecap, strokeLinejoin, svg;
  final num? strokeWidth;
  factory MoleculeIconData.fromJson(Map<String, dynamic> data) =>
      MoleculeIconData(
        List.unmodifiable([
          for (final p in data['paths'])
            IconPath(
              p['d'],
              fill: p['fill'],
              fillRule: p['fillRule'],
              clipRule: p['clipRule'],
              opacity: p['opacity'],
            ),
        ]),
        viewBox: data['viewBox'] ?? '0 0 20 20',
        fill: data['fill'],
        stroke: data['stroke'],
        strokeWidth: data['strokeWidth'],
        strokeLinecap: data['strokeLinecap'],
        strokeLinejoin: data['strokeLinejoin'],
        svg: data['svg'],
      );

  /// Only trusted, application-owned icon sets may supply raw SVG groups.
  String markup([String color = 'currentColor']) {
    final outline = stroke != null || fill == 'none';
    final attrs = outline
        ? '${_attr('fill', 'none')}${_attr('stroke', color)}${_attr('stroke-width', strokeWidth)}${_attr('stroke-linecap', strokeLinecap)}${_attr('stroke-linejoin', strokeLinejoin)}'
        : _attr('fill', color);
    return '<svg xmlns="http://www.w3.org/2000/svg"${_attr('viewBox', viewBox)}$attrs>${svg ?? paths.map((p) => p.markup).join()}</svg>';
  }
}

final IconSet moleculeIcons = Map.unmodifiable(
  (jsonDecode(iconTokens) as Map<String, dynamic>).map(
    (name, v) => MapEntry(name, MoleculeIconData.fromJson(v)),
  ),
);
