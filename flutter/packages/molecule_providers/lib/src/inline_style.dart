const _unitless = <String>{
  'animationIterationCount',
  'aspectRatio',
  'borderImageOutset',
  'borderImageSlice',
  'borderImageWidth',
  'boxFlex',
  'boxFlexGroup',
  'boxOrdinalGroup',
  'columnCount',
  'columns',
  'flex',
  'flexGrow',
  'flexPositive',
  'flexShrink',
  'flexNegative',
  'flexOrder',
  'gridArea',
  'gridRow',
  'gridRowEnd',
  'gridRowSpan',
  'gridRowStart',
  'gridColumn',
  'gridColumnEnd',
  'gridColumnSpan',
  'gridColumnStart',
  'fontWeight',
  'lineClamp',
  'lineHeight',
  'opacity',
  'order',
  'orphans',
  'scale',
  'tabSize',
  'widows',
  'zIndex',
  'zoom',
  'fillOpacity',
  'floodOpacity',
  'stopOpacity',
  'strokeDasharray',
  'strokeDashoffset',
  'strokeMiterlimit',
  'strokeOpacity',
  'strokeWidth',
  'MozAnimationIterationCount',
  'MozBoxFlex',
  'MozBoxFlexGroup',
  'MozLineClamp',
  'msAnimationIterationCount',
  'msFlex',
  'msZoom',
  'msFlexGrow',
  'msFlexNegative',
  'msFlexOrder',
  'msFlexPositive',
  'msFlexShrink',
  'msGridColumn',
  'msGridColumnSpan',
  'msGridRow',
  'msGridRowSpan',
  'WebkitAnimationIterationCount',
  'WebkitBoxFlex',
  'WebKitBoxFlexGroup',
  'WebkitBoxOrdinalGroup',
  'WebkitColumnCount',
  'WebkitColumns',
  'WebkitFlex',
  'WebkitFlexGrow',
  'WebkitFlexPositive',
  'WebkitFlexShrink',
  'WebkitLineClamp',
};
String toCssPropertyName(String name) => name.startsWith('--')
    ? name
    : name
          .replaceAllMapped(RegExp('[A-Z]'), (m) => '-${m[0]!.toLowerCase()}')
          .replaceFirst(RegExp('^ms-'), '-ms-');
Map<String, String?> coverImageStyle(String? url) {
  final escaped = url?.replaceAllMapped(
    RegExp(r'["\\\n\r\f]'),
    (m) => '\\${m[0]!.codeUnitAt(0).toRadixString(16)} ',
  );
  return {
    'backgroundImage': escaped == null || escaped.isEmpty
        ? null
        : 'url("$escaped")',
    'backgroundSize': 'cover',
    'backgroundPosition': 'center',
  };
}

Iterable<(String, String)> _declarations(Map<String, Object?> style) sync* {
  for (final entry in style.entries) {
    final name = entry.key, value = entry.value;
    if (name == 'coverImage') {
      yield* _declarations(coverImageStyle(value is String ? value : null));
      continue;
    }
    if (value == null || value is bool || value == '') continue;
    final needsPx =
        value is num &&
        value != 0 &&
        !name.startsWith('--') &&
        !_unitless.contains(name);
    final text =
        value is double && value.isFinite && value.truncateToDouble() == value
        ? value.toInt().toString()
        : value.toString().trim();
    yield (toCssPropertyName(name), needsPx ? '${text}px' : text);
  }
}

Map<String, String>? toStyleProps(Map<String, Object?>? style) => style == null
    ? null
    : {for (final (name, text) in _declarations(style)) name: text};
String? reactStyleText(Map<String, Object?>? style, {bool spaced = false}) {
  if (style == null) return null;
  final space = spaced ? ' ' : '';
  final result = _declarations(style)
      .map((e) => '${e.$1}:$space${e.$2}')
      .join(';$space');
  return result.isEmpty ? null : result;
}

abstract interface class CssProperties {
  (String, String) read(String name);
  void write(String name, String value, String priority);
}

class InlineStyleBinding {
  InlineStyleBinding(this.css, Map<String, Object?>? style) {
    update(style);
  }
  final CssProperties css;
  Map<String, ({String text, (String, String) actual})> _applied = {};
  void update(Map<String, Object?>? style) {
    final parts = _declarations(style ?? const {})
        .where((e) => e.$2.isNotEmpty)
        .toList();
    final names = parts.map((e) => e.$1).toSet();
    final external = {
      for (final e in _applied.entries)
        if (css.read(e.key) != e.value.actual) e.key,
    };
    for (final name in _applied.keys) {
      if (!names.contains(name) && !external.contains(name))
        css.write(name, '', '');
    }
    final retained = <String, ({String text, (String, String) actual})>{};
    final written = <String, String>{};
    for (final (name, text) in parts) {
      final previous = _applied[name];
      if (previous != null &&
          previous.text == text &&
          external.contains(name)) {
        retained[name] = previous;
        continue;
      }
      final important = RegExp(
        r'\s*!\s*important$',
        caseSensitive: false,
      ).firstMatch(text);
      final value = text.substring(0, important?.start);
      final priority = important == null ? '' : 'important';
      final before = css.read(name);
      css.write(name, value, priority);
      final after = css.read(name);
      if (after != before ||
          after == (value, priority) ||
          after == previous?.actual)
        written[name] = text;
    }
    for (final e in written.entries) {
      final actual = css.read(e.key);
      if (actual.$1.isNotEmpty)
        retained[e.key] = (text: e.value, actual: actual);
    }
    _applied = retained;
  }

  void destroy() => update(null);
}
