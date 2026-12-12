import 'bond.dart';
import 'i18n.dart';

/// HTML attribute name used by automation and E2E selectors.
const molIdAttr = 'data-mol-id';

/// Generates a semantic automation ID `{component}-{context}[-{qualifier}]`.
String molId(String component, String context, [String? qualifier]) =>
    qualifier == null || qualifier.isEmpty
    ? '$component-$context'
    : '$component-$context-$qualifier';

/// Builds the single-entry attribute map for an automation ID.
Map<String, String> molIdProps(String id) => {molIdAttr: id};

/// Exact CSS attribute selector for an automation ID.
String molSelector(String id) => '[$molIdAttr="$id"]';

/// Prefix CSS attribute selector for a group of automation IDs.
String molSelectorPrefix(String prefix) => '[$molIdAttr^="$prefix"]';

/// Identifies the active UI styling library.
class UiProvider {
  const UiProvider({required this.name});
  final String name;
}

const uiProviderBond = Bond<UiProvider>('ui');

void setUiProvider(UiProvider provider) => bond(uiProviderBond, provider);
UiProvider? getUiProvider() => get(uiProviderBond);
bool hasUiProvider() => isBonded(uiProviderBond);

/// Styling-agnostic token and resolver map bonded by a UI styling provider.
class UiStyleMap {
  UiStyleMap({
    Map<String, String> tokens = const {},
    Map<String, String Function([Map<String, Object?>?])> resolvers = const {},
    this.echo = false,
    String prefix = '',
  }) : _tokens = Map.unmodifiable(tokens),
       _resolvers = Map.unmodifiable(resolvers),
       _prefix = prefix;

  final Map<String, String> _tokens;
  final Map<String, String Function([Map<String, Object?>?])> _resolvers;
  final bool echo;
  final String _prefix;

  String cn(Iterable<Object?> values) {
    final parts = <String>[];
    void visit(Object? value) {
      if (value == null || value == false) return;
      if (value is String) {
        final trimmed = value.trim();
        if (trimmed.isNotEmpty) parts.add(trimmed);
      } else if (value is Iterable) {
        for (final item in value) {
          visit(item);
        }
      } else if (value is Map) {
        for (final entry in value.entries) {
          if (entry.value == true) {
            final key = entry.key.toString().trim();
            if (key.isNotEmpty) parts.add(key);
          }
        }
      }
    }

    for (final value in values) {
      visit(value);
    }
    return parts.join(' ');
  }

  String token(String name) {
    if (_tokens.containsKey(name)) return _tokens[name]!;
    if (echo) return '$_prefix$name';
    return '';
  }

  String resolve(String name, [Map<String, Object?>? options]) {
    final fn = _resolvers[name];
    if (fn != null) return fn(options);
    if (echo) {
      if (options == null || options.isEmpty) return '$_prefix$name()';
      final keys = options.keys.where((k) => options[k] != null).toList()
        ..sort();
      final body = keys.map((k) => '$k=${_formatEcho(options[k])}').join(',');
      return '$_prefix$name($body)';
    }
    return '';
  }

  UiStyleMap when(Map<String, Object?> condition) {
    final keys = condition.keys.where((k) => condition[k] != null).toList()
      ..sort();
    final label = keys.map((k) => '$k=${_formatEcho(condition[k])}').join(',');
    final nextPrefix = label.isEmpty ? _prefix : '${_prefix}when($label):';
    return UiStyleMap(
      tokens: echo ? const {} : _tokens,
      resolvers: echo ? const {} : _resolvers,
      echo: echo,
      prefix: nextPrefix,
    );
  }

  UiStyleMap extend({
    Map<String, String> tokens = const {},
    Map<String, String Function([Map<String, Object?>?])> resolvers = const {},
  }) => UiStyleMap(
    tokens: {..._tokens, ...tokens},
    resolvers: {..._resolvers, ...resolvers},
    echo: echo,
    prefix: _prefix,
  );
}

String _formatEcho(Object? value) {
  if (value == null) return 'null';
  if (value is List) return '[${value.map(_formatEcho).join(',')}]';
  if (value is Map) {
    final keys = value.keys.where((k) => value[k] != null).toList()
      ..sort((a, b) => a.toString().compareTo(b.toString()));
    return keys.map((k) => '$k=${_formatEcho(value[k])}').join(',');
  }
  return value.toString();
}

const uiClassMapBond = Bond<UiStyleMap>('ui-classmap');

void setClassMap(UiStyleMap classMap) => bond(uiClassMapBond, classMap);

UiStyleMap getClassMap() {
  final map = get(uiClassMapBond);
  if (map == null) {
    throw StateError(
      t(
        'ui.error.noClassMap',
        defaultValue: 'No UIClassMap has been set. Call setClassMap() at app startup with a styling library implementation.',
      ),
    );
  }
  return map;
}

bool hasClassMap() => isBonded(uiClassMapBond);

UiStyleMap extendClassMap(
  UiStyleMap base, {
  Map<String, String> tokens = const {},
  Map<String, String Function([Map<String, Object?>?])> resolvers = const {},
  Map<String, String> Function(UiStyleMap base)? tokenOverrides,
  Map<String, String Function([Map<String, Object?>?])> Function(
    UiStyleMap base,
  )?
  resolverOverrides,
}) => base.extend(
  tokens: {...tokens, ...?tokenOverrides?.call(base)},
  resolvers: {...resolvers, ...?resolverOverrides?.call(base)},
);

UiStyleMap createEchoClassMap({
  Map<String, String> tokens = const {},
  Map<String, String Function([Map<String, Object?>?])> resolvers = const {},
}) => UiStyleMap(tokens: tokens, resolvers: resolvers, echo: true);

/// Typing-indicator dot-pulse motion constants shared across web and native renderers.
class DotPulseMotion {
  const DotPulseMotion({
    required this.peakAt,
    required this.restAt,
    required this.stagger,
    required this.dimOpacity,
    required this.dimScale,
  });
  final double peakAt;
  final double restAt;
  final double stagger;
  final double dimOpacity;
  final double dimScale;
}

const defaultTypingPulse = DotPulseMotion(
  peakAt: 0.4,
  restAt: 0.8,
  stagger: 1 / 6,
  dimOpacity: 0.3,
  dimScale: 0.8,
);

/// Paint mode for [moleculeSpinnerMarkSvg].
enum MoleculeSpinnerPaint { gradient, mono }

/// Motion timings for [moleculeSpinnerMarkSvg].
class MoleculeSpinnerTimings {
  const MoleculeSpinnerTimings({
    this.dur = '2.5s',
    this.spin = '5s',
    this.flow = '3s',
  });
  final String dur;
  final String spin;
  final String flow;
}

/// Gradient-mode colors for [moleculeSpinnerMarkSvg].
class MoleculeSpinnerColors {
  const MoleculeSpinnerColors({
    this.blue = 'var(--mol-spin-blue, #4f86f0)',
    this.light = 'var(--mol-spin-blue-light, #6e9bf5)',
    this.peach = 'var(--mol-spin-peach, #e0975a)',
  });
  final String blue;
  final String light;
  final String peach;
}

String _escapeSvgAttr(String value) => value
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');

const _spinnerEase = '0.42 0 0.58 1';
const _spinnerLin = '0 0 1 1';

const _spinnerBonds = [
  (
    x1: '16.494',
    x2: '8.563',
    y1: '16',
    y2: '16',
    values: '1;0;0;1;1',
    keyTimes: '0;0.033;0.167;0.217;1',
    keySplines: '$_spinnerEase;$_spinnerLin;$_spinnerEase;$_spinnerLin',
  ),
  (
    x1: '20.959',
    x2: '24.924',
    y1: '18.579',
    y2: '25.446',
    values: '1;1;0;0;1;1',
    keyTimes: '0;0.333;0.367;0.500;0.550;1',
    keySplines:
        '$_spinnerLin;$_spinnerEase;$_spinnerLin;$_spinnerEase;$_spinnerLin',
  ),
  (
    x1: '20.959',
    x2: '24.924',
    y1: '13.422',
    y2: '6.555',
    values: '1;1;0;0;1;1',
    keyTimes: '0;0.667;0.700;0.833;0.883;1',
    keySplines:
        '$_spinnerLin;$_spinnerEase;$_spinnerLin;$_spinnerEase;$_spinnerLin',
  ),
];

const _spinnerAtoms = [
  (
    cx: '19.47',
    cy: '16',
    cxValues: '19.47;19.47;5.587;5.587',
    cyValues: null,
    keyTimes: '0;0.033;0.167;1',
    keySplines: '$_spinnerLin;$_spinnerEase;$_spinnerLin',
    glintOpacity: '0;0;1;0;0',
    glintKeyTimes: '0;0.033;0.1;0.167;1',
    glintSplines: '$_spinnerLin;$_spinnerEase;$_spinnerEase;$_spinnerLin',
  ),
  (
    cx: '5.587',
    cy: '16',
    cxValues: '5.587;5.587;19.47;19.47;26.412;26.412',
    cyValues: '16;16;16;16;28.023;28.023',
    keyTimes: '0;0.033;0.167;0.367;0.500;1',
    keySplines:
        '$_spinnerLin;$_spinnerEase;$_spinnerLin;$_spinnerEase;$_spinnerLin',
    glintOpacity: '0;0;1;0;0;1;0;0',
    glintKeyTimes: '0;0.033;0.1;0.167;0.367;0.434;0.5;1',
    glintSplines:
        '$_spinnerLin;$_spinnerEase;$_spinnerEase;$_spinnerLin;$_spinnerEase;$_spinnerEase;$_spinnerLin',
  ),
  (
    cx: '26.412',
    cy: '28.023',
    cxValues: '26.412;26.412;19.47;19.47;26.412;26.412',
    cyValues: '28.023;28.023;16;16;3.977;3.977',
    keyTimes: '0;0.367;0.500;0.700;0.833;1',
    keySplines:
        '$_spinnerLin;$_spinnerEase;$_spinnerLin;$_spinnerEase;$_spinnerLin',
    glintOpacity: '0;0;1;0;0;1;0;0',
    glintKeyTimes: '0;0.367;0.434;0.5;0.7;0.767;0.833;1',
    glintSplines:
        '$_spinnerLin;$_spinnerEase;$_spinnerEase;$_spinnerLin;$_spinnerEase;$_spinnerEase;$_spinnerLin',
  ),
  (
    cx: '26.412',
    cy: '3.977',
    cxValues: '26.412;26.412;19.47;19.47',
    cyValues: '3.977;3.977;16;16',
    keyTimes: '0;0.700;0.833;1',
    keySplines: '$_spinnerLin;$_spinnerEase;$_spinnerLin',
    glintOpacity: '0;0;1;0;0',
    glintKeyTimes: '0;0.7;0.767;0.833;1',
    glintSplines: '$_spinnerLin;$_spinnerEase;$_spinnerEase;$_spinnerLin',
  ),
];

/// Renders the canonical SMIL-animated Molecule spinner mark SVG string.
String moleculeSpinnerMarkSvg({
  MoleculeSpinnerTimings timings = const MoleculeSpinnerTimings(),
  MoleculeSpinnerPaint paint = MoleculeSpinnerPaint.gradient,
  MoleculeSpinnerColors colors = const MoleculeSpinnerColors(),
  String gradientId = 'mol-spinner-gradient',
  num? size,
  String? className,
  String? style,
  String? ariaLabel,
}) {
  final gradient = paint == MoleculeSpinnerPaint.gradient;
  final sizeAttrs = size != null ? ' width="$size" height="$size"' : '';
  final classAttrs = className != null && className.isNotEmpty
      ? ' class="$className"'
      : '';
  final styleAttr = style != null && style.isNotEmpty ? ' style="$style"' : '';
  final a11yAttrs = ariaLabel != null && ariaLabel.isNotEmpty
      ? ' role="status" aria-label="${_escapeSvgAttr(ariaLabel)}"'
      : ' aria-hidden="true"';

  final defs = gradient
      ? '<defs>'
            '<linearGradient id="$gradientId" gradientUnits="userSpaceOnUse" x1="0" y1="16" x2="32" y2="16" spreadMethod="repeat">'
            '<stop offset="0" stop-color="${colors.blue}"/>'
            '<stop offset="0.5" stop-color="${colors.light}"/>'
            '<stop offset="1" stop-color="${colors.blue}"/>'
            '<animateTransform attributeName="gradientTransform" type="translate" values="0 0; 32 0" dur="${timings.flow}" repeatCount="indefinite"/>'
            '</linearGradient>'
            '${List.generate(_spinnerAtoms.length, (i) => '<linearGradient id="$gradientId-a$i" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${colors.light}"/><stop offset="1" stop-color="${colors.blue}"/></linearGradient><linearGradient id="$gradientId-g$i" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${colors.peach}"/><stop offset="0.55" stop-color="${colors.peach}" stop-opacity="0"/></linearGradient>').join()}'
            '</defs>'
      : '';

  final groupStroke = gradient ? 'url(#$gradientId)' : 'currentColor';
  final bonds = _spinnerBonds
      .map(
        (b) =>
            '<line x1="${b.x1}" x2="${b.x2}" y1="${b.y1}" y2="${b.y2}">'
            '<animate attributeName="opacity" dur="${timings.dur}" repeatCount="indefinite" values="${b.values}" keyTimes="${b.keyTimes}" calcMode="spline" keySplines="${b.keySplines}"/>'
            '</line>',
      )
      .join();

  final atoms = List.generate(_spinnerAtoms.length, (i) {
    final atom = _spinnerAtoms[i];
    final swap =
        '<animate attributeName="cx" dur="${timings.dur}" repeatCount="indefinite" values="${atom.cxValues}" keyTimes="${atom.keyTimes}" calcMode="spline" keySplines="${atom.keySplines}"/>'
        '${atom.cyValues != null ? '<animate attributeName="cy" dur="${timings.dur}" repeatCount="indefinite" values="${atom.cyValues}" keyTimes="${atom.keyTimes}" calcMode="spline" keySplines="${atom.keySplines}"/>' : ''}';
    if (!gradient) {
      return '<circle cx="${atom.cx}" cy="${atom.cy}" r="2.976">$swap</circle>';
    }
    return '<circle cx="${atom.cx}" cy="${atom.cy}" r="2.976" stroke="url(#$gradientId-a$i)">$swap</circle>'
        '<circle cx="${atom.cx}" cy="${atom.cy}" r="2.976" stroke="url(#$gradientId-g$i)">$swap'
        '<animate attributeName="opacity" dur="${timings.dur}" repeatCount="indefinite" values="${atom.glintOpacity}" keyTimes="${atom.glintKeyTimes}" calcMode="spline" keySplines="${atom.glintSplines}"/>'
        '</circle>';
  }).join();

  return '<svg xmlns="http://www.w3.org/2000/svg"$sizeAttrs$classAttrs$styleAttr viewBox="0 0 32 32"$a11yAttrs focusable="false">'
      '$defs'
      '<g><animateTransform attributeName="transform" type="rotate" from="0 16 16" to="360 16 16" dur="${timings.spin}" repeatCount="indefinite"/>'
      '<g transform="matrix(.86229 0 0 .86229 -.78879 2.2034)" stroke="$groupStroke" stroke-linecap="round" stroke-linejoin="round" stroke-miterlimit="10" stroke-width="2.4737" fill="none">'
      '$bonds$atoms'
      '</g></g></svg>';
}
