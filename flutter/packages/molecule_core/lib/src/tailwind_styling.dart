import 'styling.dart';
import 'theme.dart';

/// Generates a Tailwind `theme.extend` configuration map from a [ThemeSpec].
Map<String, Map<String, Object?>> themeToTailwind(ThemeSpec theme) {
  final t = theme.tokens;
  final c = t['colors'] as Map<String, dynamic>;
  final s = t['spacing'] as Map<String, dynamic>;
  final br = t['borderRadius'] as Map<String, dynamic>;
  final sh = t['shadows'] as Map<String, dynamic>;
  final tr = t['transitions'] as Map<String, dynamic>;
  final z = t['zIndex'] as Map<String, dynamic>;
  final ty = t['typography'] as Map<String, dynamic>;
  final ff = ty['fontFamily'] as Map<String, dynamic>;
  final fs = ty['fontSize'] as Map<String, dynamic>;
  final fw = ty['fontWeight'] as Map<String, dynamic>;
  final lh = ty['lineHeight'] as Map<String, dynamic>;

  return {
    'colors': {
      'background': {
        'DEFAULT': c['background'],
        'secondary': c['backgroundSecondary'],
        'tertiary': c['backgroundTertiary'],
      },
      'surface': {'DEFAULT': c['surface'], 'secondary': c['surfaceSecondary']},
      'foreground': {
        'DEFAULT': c['text'],
        'secondary': c['textSecondary'],
        'tertiary': c['textTertiary'],
        'inverse': c['textInverse'],
      },
      'primary': {
        'DEFAULT': c['primary'],
        'light': c['primaryLight'],
        'dark': c['primaryDark'],
      },
      'secondary': {
        'DEFAULT': c['secondary'],
        'light': c['secondaryLight'],
        'dark': c['secondaryDark'],
      },
      'success': {'DEFAULT': c['success'], 'light': c['successLight']},
      'warning': {'DEFAULT': c['warning'], 'light': c['warningLight']},
      'error': {'DEFAULT': c['error'], 'light': c['errorLight']},
      'info': {'DEFAULT': c['info'], 'light': c['infoLight']},
      'overlay': {'DEFAULT': c['overlay']},
      'border': {
        'DEFAULT': c['border'],
        'secondary': c['borderSecondary'],
        'focus': c['borderFocus'],
      },
    },
    'spacing': {
      'xs': s['xs'],
      'sm': s['sm'],
      'md': s['md'],
      'lg': s['lg'],
      'xl': s['xl'],
      '2xl': s['xxl'],
      '3xl': s['xxxl'],
    },
    'borderRadius': {
      'none': br['none'],
      'sm': br['sm'],
      'DEFAULT': br['md'],
      'md': br['md'],
      'lg': br['lg'],
      'xl': br['xl'],
      'full': br['full'],
    },
    'boxShadow': {
      'none': sh['none'],
      'sm': sh['sm'],
      'DEFAULT': sh['md'],
      'md': sh['md'],
      'lg': sh['lg'],
      'xl': sh['xl'],
    },
    'transitionDuration': {
      'fast': (tr['fast'] as String).split(' ').first,
      'DEFAULT': (tr['normal'] as String).split(' ').first,
      'slow': (tr['slow'] as String).split(' ').first,
    },
    'zIndex': {
      'hide': '${z['hide']}',
      'base': '${z['base']}',
      'dropdown': '${z['dropdown']}',
      'sticky': '${z['sticky']}',
      'fixed': '${z['fixed']}',
      'modal': '${z['modal']}',
      'popover': '${z['popover']}',
      'tooltip': '${z['tooltip']}',
      'toast': '${z['toast']}',
    },
    'fontFamily': {
      'sans': ff['sans'],
      'serif': ff['serif'],
      'mono': ff['mono'],
    },
    'fontSize': {
      'xs': fs['xs'],
      'sm': fs['sm'],
      'base': fs['base'],
      'lg': fs['lg'],
      'xl': fs['xl'],
      '2xl': fs['2xl'],
      '3xl': fs['3xl'],
      '4xl': fs['4xl'],
      '5xl': fs['5xl'],
    },
    'fontWeight': {
      'light': '${fw['light']}',
      'normal': '${fw['normal']}',
      'medium': '${fw['medium']}',
      'semibold': '${fw['semibold']}',
      'bold': '${fw['bold']}',
    },
    'lineHeight': {
      'tight': '${lh['tight']}',
      'normal': '${lh['normal']}',
      'relaxed': '${lh['relaxed']}',
    },
  };
}

String? _conflictGroup(String utility) {
  if (RegExp(r'^p-(.+)$').hasMatch(utility)) return 'p';
  if (RegExp(r'^px-(.+)$').hasMatch(utility)) return 'px';
  if (RegExp(r'^py-(.+)$').hasMatch(utility)) return 'py';
  if (RegExp(r'^pt-(.+)$').hasMatch(utility)) return 'pt';
  if (RegExp(r'^pr-(.+)$').hasMatch(utility)) return 'pr';
  if (RegExp(r'^pb-(.+)$').hasMatch(utility)) return 'pb';
  if (RegExp(r'^pl-(.+)$').hasMatch(utility)) return 'pl';
  if (RegExp(r'^m-(.+)$').hasMatch(utility)) return 'm';
  if (RegExp(r'^mx-(.+)$').hasMatch(utility)) return 'mx';
  if (RegExp(r'^my-(.+)$').hasMatch(utility)) return 'my';
  if (RegExp(r'^mt-(.+)$').hasMatch(utility)) return 'mt';
  if (RegExp(r'^mr-(.+)$').hasMatch(utility)) return 'mr';
  if (RegExp(r'^mb-(.+)$').hasMatch(utility)) return 'mb';
  if (RegExp(r'^ml-(.+)$').hasMatch(utility)) return 'ml';
  if (RegExp(r'^w-(.+)$').hasMatch(utility)) return 'w';
  if (RegExp(r'^h-(.+)$').hasMatch(utility)) return 'h';
  if (RegExp(r'^bg-(.+)$').hasMatch(utility)) return 'bg';
  if (RegExp(r'^rounded(?:-(?:none|sm|md|lg|xl|2xl|3xl|full))?$')
      .hasMatch(utility)) {
    return 'rounded';
  }
  if (RegExp(r'^shadow(?:-(?:none|sm|md|lg|xl|2xl|inner))?$')
      .hasMatch(utility)) {
    return 'shadow';
  }
  if (RegExp(r'^text-(?:xs|sm|base|lg|[2-9]?xl)$').hasMatch(utility)) {
    return 'text-size';
  }
  if (RegExp(r'^text-(?:left|center|right|justify|start|end)$')
      .hasMatch(utility)) {
    return 'text-align';
  }
  if (utility.startsWith('text-')) return 'text-color';
  if (RegExp(
    r'^font-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black)$',
  ).hasMatch(utility)) {
    return 'font-weight';
  }
  if (const {
    'block',
    'inline',
    'inline-block',
    'flex',
    'inline-flex',
    'grid',
    'inline-grid',
    'hidden',
  }.contains(utility)) {
    return 'display';
  }
  return null;
}

/// Resolves conflicting Tailwind utility classes, letting later tokens win.
String tailwindClassMerger(String classes) {
  final tokens = classes
      .split(RegExp(r'\s+'))
      .where((token) => token.isNotEmpty)
      .toList();
  final kept = <String>[];
  final seen = <String, int>{};

  for (final token in tokens) {
    final parsed = splitVariants(token);
    final group = _conflictGroup(parsed.utility);
    final key = group == null ? null : '${parsed.variants.join(':')}|$group';
    if (key != null && seen.containsKey(key)) {
      kept[seen[key]!] = '';
    }
    if (key != null) seen[key] = kept.length;
    kept.add(token);
  }
  return kept.where((e) => e.isNotEmpty).join(' ');
}

/// Registers [tailwindClassMerger] on a [Styling] instance.
Styling<T> registerTailwindClassMerger<T>(Styling<T> styling) {
  styling.classMerger = tailwindClassMerger;
  return styling;
}

/// Applies Tailwind `dark`/`light` class markers onto a mutable class set.
void tailwindModeMarker(Set<String> classes, String mode) {
  if (mode == 'dark') {
    classes
      ..remove('light')
      ..add('dark');
  } else {
    classes
      ..remove('dark')
      ..add('light');
  }
}

final Styling<Set<String>> tailwindStyling = Styling<Set<String>>(
  classMerger: tailwindClassMerger,
  modeMarker: tailwindModeMarker,
);

String responsive(Iterable<Object?> classes) => tailwindStyling.cn(classes);

String showAt(String breakpoint) => 'hidden $breakpoint:block';

String hideAt(String breakpoint) => 'block $breakpoint:hidden';

String darkClasses(Iterable<String> classes) =>
    classes.map((c) => 'dark:$c').join(' ');

String hoverClasses(Iterable<String> classes) =>
    classes.map((c) => 'hover:$c').join(' ');

String focusClasses(Iterable<String> classes) =>
    classes.map((c) => 'focus:$c').join(' ');

String activeClasses(Iterable<String> classes) =>
    classes.map((c) => 'active:$c').join(' ');

String disabledClasses(Iterable<String> classes) =>
    classes.map((c) => 'disabled:$c').join(' ');

String groupHoverClasses(Iterable<String> classes) =>
    classes.map((c) => 'group-hover:$c').join(' ');

final buttonClasses = tailwindStyling.cva(
  'inline-flex items-center justify-center rounded-md font-medium transition-colors focus:outline-none focus:ring-2 focus:ring-offset-2 disabled:opacity-50 disabled:pointer-events-none',
  variants: const {
    'variant': {
      'primary':
          'bg-primary text-white hover:bg-primary-dark focus:ring-primary',
      'secondary': 'bg-secondary text-white hover:bg-secondary-dark focus:ring-secondary',
      'outline': 'border border-border bg-transparent hover:bg-surface-secondary focus:ring-primary',
      'ghost': 'bg-transparent hover:bg-surface-secondary focus:ring-primary',
      'danger': 'bg-error text-white hover:bg-error/90 focus:ring-error',
    },
    'size': {
      'sm': 'h-8 px-3 text-sm',
      'md': 'h-10 px-4 text-base',
      'lg': 'h-12 px-6 text-lg',
    },
  },
  defaultVariants: const {'variant': 'primary', 'size': 'md'},
);

final inputClasses = tailwindStyling.cva(
  'w-full rounded-md border bg-background transition-colors focus:outline-none focus:ring-2 focus:ring-offset-0 disabled:opacity-50 disabled:cursor-not-allowed',
  variants: const {
    'variant': {
      'default': 'border-border focus:border-primary focus:ring-primary/20',
      'error': 'border-error focus:border-error focus:ring-error/20',
      'success': 'border-success focus:border-success focus:ring-success/20',
    },
    'size': {
      'sm': 'h-8 px-2 text-sm',
      'md': 'h-10 px-3 text-base',
      'lg': 'h-12 px-4 text-lg',
    },
  },
  defaultVariants: const {'variant': 'default', 'size': 'md'},
);

final cardClasses = tailwindStyling.cva(
  'rounded-lg border bg-surface',
  variants: const {
    'variant': {
      'default': 'border-border shadow-sm',
      'elevated': 'border-transparent shadow-lg',
      'outline': 'border-border shadow-none',
    },
    'padding': {'none': 'p-0', 'sm': 'p-3', 'md': 'p-4', 'lg': 'p-6'},
  },
  defaultVariants: const {'variant': 'default', 'padding': 'md'},
);

final badgeClasses = tailwindStyling.cva(
  'inline-flex items-center rounded-full font-medium',
  variants: const {
    'variant': {
      'default': 'bg-surface-secondary text-foreground',
      'primary': 'bg-primary/10 text-primary',
      'secondary': 'bg-secondary/10 text-secondary',
      'success': 'bg-success/10 text-success',
      'warning': 'bg-warning/10 text-warning',
      'error': 'bg-error/10 text-error',
    },
    'size': {
      'sm': 'px-2 py-0.5 text-xs',
      'md': 'px-2.5 py-0.5 text-sm',
      'lg': 'px-3 py-1 text-base',
    },
  },
  defaultVariants: const {'variant': 'default', 'size': 'md'},
);

/// A Tailwind v4 font size and its unitless line-height ratio.
class WebFontSize {
  const WebFontSize({required this.size, required this.lineHeight});
  final String size;
  final String lineHeight;
}

const Map<String, WebFontSize> webFontSizes = {
  'xs': WebFontSize(size: '0.75rem', lineHeight: '1.3333333333333333'),
  'sm': WebFontSize(size: '0.875rem', lineHeight: '1.4285714285714286'),
  'base': WebFontSize(size: '1rem', lineHeight: '1.5'),
  'lg': WebFontSize(size: '1.125rem', lineHeight: '1.5555555555555556'),
  'xl': WebFontSize(size: '1.25rem', lineHeight: '1.4'),
  '2xl': WebFontSize(size: '1.5rem', lineHeight: '1.3333333333333333'),
  '3xl': WebFontSize(size: '1.875rem', lineHeight: '1.2'),
  '4xl': WebFontSize(size: '2.25rem', lineHeight: '1.1111111111111112'),
  '5xl': WebFontSize(size: '3rem', lineHeight: '1'),
  '6xl': WebFontSize(size: '3.75rem', lineHeight: '1'),
  '7xl': WebFontSize(size: '4.5rem', lineHeight: '1'),
  '8xl': WebFontSize(size: '6rem', lineHeight: '1'),
  '9xl': WebFontSize(size: '8rem', lineHeight: '1'),
};

const List<String> fontSizeVariants = ['', 'sm:', 'md:', 'lg:', 'xl:', '2xl:'];

const Map<String, int> nativeBreakpoints = {
  'sm': 640,
  'md': 768,
  'lg': 1024,
  'xl': 1280,
  '2xl': 1536,
};

String? lineHeightClass(String name) {
  final size = webFontSizes[name];
  return size == null ? null : 'leading-[${size.lineHeight}]';
}

class ParsedUtilityClass {
  const ParsedUtilityClass({
    required this.variants,
    required this.utility,
    required this.important,
  });
  final List<String> variants;
  final String utility;
  final bool important;
}

/// Splits a utility class into variants, utility, and `!` marker without splitting inside `[]` or `()`.
ParsedUtilityClass splitVariants(String cls) {
  final parts = <String>[];
  var depth = 0;
  var start = 0;
  for (var i = 0; i < cls.length; i++) {
    final ch = cls[i];
    if (ch == '[' || ch == '(') {
      depth++;
    } else if (ch == ']' || ch == ')') {
      depth--;
    } else if (ch == ':' && depth == 0) {
      parts.add(cls.substring(start, i));
      start = i + 1;
    }
  }
  final utility = cls.substring(start);
  final important = utility.startsWith('!');
  return ParsedUtilityClass(
    variants: parts,
    utility: important ? utility.substring(1) : utility,
    important: important,
  );
}

String joinClass(List<String> variants, String utility, bool important) =>
    [...variants, important ? '!$utility' : utility].join(':');

final _descendantPattern = RegExp(
  r'^\[&_([a-z][a-z0-9]*(?::(?:first|last)-child)?)\]$',
);
final _dataAttributePattern = RegExp(
  r'^data-\[([a-z][a-z0-9-]*)(?:=([^\]]*))?\]$',
);
final _borderWidthPattern = RegExp(
  r'^border(?:-[trblxyse])?(?:-\d+|-\[[\d.]+(?:px|rem|em)\])?$',
);
final _borderStylePattern = RegExp(
  r'^border-(?:solid|dashed|dotted|double|hidden|none)$',
);

class DescendantRule {
  const DescendantRule({required this.tag, required this.cls});
  final String tag;
  final String cls;
}

DescendantRule? descendantRule(String cls) {
  final parsed = splitVariants(cls);
  final at = parsed.variants.indexWhere(_descendantPattern.hasMatch);
  if (at == -1) return null;
  final tag = _descendantPattern.firstMatch(parsed.variants[at])?[1];
  if (tag == null) return null;
  final rest = [
    ...parsed.variants.sublist(0, at),
    ...parsed.variants.sublist(at + 1),
  ];
  return DescendantRule(
    tag: tag,
    cls: joinClass(rest, parsed.utility, parsed.important || tag.contains(':')),
  );
}

class StateAttributeRequirement {
  const StateAttributeRequirement({required this.name, this.value});
  final String name;
  final String? value;
}

class StateRule {
  const StateRule({required this.attributes, required this.cls});
  final List<StateAttributeRequirement> attributes;
  final String cls;
}

StateRule? stateRule(String cls) {
  final parsed = splitVariants(cls);
  final attributes = <StateAttributeRequirement>[];
  final rest = <String>[];
  for (final variant in parsed.variants) {
    final match = _dataAttributePattern.firstMatch(variant);
    if (match != null && match[1] != null) {
      attributes.add(
        StateAttributeRequirement(name: match[1]!, value: match[2]),
      );
    } else {
      rest.add(variant);
    }
  }
  if (attributes.isEmpty) return null;
  return StateRule(
    attributes: attributes,
    cls: joinClass(rest, parsed.utility, true),
  );
}

bool _isDeviceOnlyUnsupportedVariant(String variant) =>
    RegExp(r'^(?:peer|group)(?:-|$)').hasMatch(variant) ||
    RegExp(
      r'^(?:before|after|file|marker|selection|first-letter|first-line|backdrop)$',
    ).hasMatch(variant) ||
    (variant.startsWith('[') && !_descendantPattern.hasMatch(variant));

/// Rewrites a web Tailwind class string for native device styling.
String forDevice(String classes) {
  final out = <String>[];
  var hasBorderWidth = false;
  var hasBorderColor = false;
  for (final cls in classes.split(RegExp(r'\s+'))) {
    if (cls.isEmpty) continue;
    final parsed = splitVariants(cls);
    if (parsed.variants.any(_isDeviceOnlyUnsupportedVariant)) continue;
    final u = parsed.utility;
    if (u == 'group' ||
        u == 'peer' ||
        u == 'font-inherit' ||
        u == 'transform-3d') {
      continue;
    }
    if (u.startsWith('divide-')) continue;
    if (RegExp(r'^(?:fade|zoom)-(?:in|out)-').hasMatch(u) ||
        RegExp(r'^slide-(?:in|out)-').hasMatch(u)) {
      continue;
    }
    final space = RegExp(r'^(-?)space-([xy])-(.+)$').firstMatch(u);
    if (space != null) {
      if (space[1]!.isNotEmpty || space[3] == 'reverse') continue;
      out.add(
        joinClass(
          parsed.variants,
          'gap-${space[2]}-${space[3]}',
          parsed.important,
        ),
      );
      continue;
    }
    if (u.startsWith('border')) {
      if (_borderWidthPattern.hasMatch(u)) {
        if (parsed.variants.isEmpty && !u.endsWith('-0')) hasBorderWidth = true;
      } else if (parsed.variants.isEmpty && !_borderStylePattern.hasMatch(u)) {
        hasBorderColor = true;
      }
    }
    out.add(cls);
  }
  if (hasBorderWidth && !hasBorderColor) out.add('border-foreground');
  return out.join(' ');
}

class NativeGridClasses {
  const NativeGridClasses({
    required this.columns,
    required this.rows,
    required this.columnGap,
    required this.rowGap,
    required this.alignItems,
  });
  final Map<String, Object> columns;
  final Map<String, Object> rows;
  final Map<String, double> columnGap;
  final Map<String, double> rowGap;
  final Map<String, String> alignItems;
}

class NativeClassSplit {
  const NativeClassSplit({
    required this.view,
    required this.text,
    required this.display,
    required this.lines,
    required this.weight,
    required this.lineHeight,
    this.verticalAlign,
    required this.descendants,
    required this.grid,
    required this.span,
    required this.sizedWidth,
    required this.sizedHeight,
  });
  final String view;
  final String text;
  final String? display;
  final int? lines;
  final int? weight;
  final Map<String, double> lineHeight;
  final String? verticalAlign;
  final Map<String, String> descendants;
  final NativeGridClasses? grid;
  final Map<String, Object> span;
  final bool sizedWidth;
  final bool sizedHeight;
}

final _fontSizePattern = RegExp(r'^text-(?:xs|sm|base|lg|[2-9]?xl)$');
final _arbitraryFontSizePattern = RegExp(r'^text-\[[\d.]+(?:px|rem|em)\]$');
final _fontWeightPattern = RegExp(
  r'^font-(?:thin|extralight|light|normal|medium|semibold|bold|extrabold|black|\[\d+\])$',
);
final _directionPattern = RegExp(r'^flex-(?:row|col)(?:-reverse)?$');
final _positionPattern = RegExp(r'^(?:static|relative|absolute|fixed|sticky)$');
final _itemsPattern = RegExp(r'^items-(start|end|center|stretch|baseline)$');

const _breakpoints = ['', 'sm', 'md', 'lg', 'xl', '2xl'];
const _weights = {
  'thin': 100,
  'extralight': 200,
  'light': 300,
  'normal': 400,
  'medium': 500,
  'semibold': 600,
  'bold': 700,
  'extrabold': 800,
  'black': 900,
};
const _leadingRatios = {
  'none': 1.0,
  'tight': 1.25,
  'snug': 1.375,
  'normal': 1.5,
  'relaxed': 1.625,
  'loose': 2.0,
};
const _displayMap = {
  'block': 'block',
  'inline': 'inline',
  'inline-block': 'inline-block',
  'flex': 'flex',
  'inline-flex': 'inline-flex',
  'grid': 'grid',
  'inline-grid': 'inline-grid',
  'contents': 'contents',
  'hidden': 'none',
};
const _blockified = {
  'inline': 'block',
  'inline-block': 'block',
  'inline-flex': 'flex',
  'inline-grid': 'grid',
};
const Map<String, String?> _flowOnly = {
  'block': null,
  'inline': null,
  'inline-block': null,
  'flow-root': null,
  'contents': null,
  'inline-flex': 'flex',
  'grid': null,
  'inline-grid': null,
};

String? _breakpointOf(List<String> variants) {
  if (variants.isEmpty) return '';
  if (variants.length == 1 && _breakpoints.contains(variants.first)) {
    return variants.first;
  }
  return null;
}

List<String>? _textProperties(String u) {
  if (_fontSizePattern.hasMatch(u)) return const ['font-size', 'line-height'];
  if (_arbitraryFontSizePattern.hasMatch(u)) return const ['font-size'];
  if (RegExp(r'^text-(?:left|center|right|justify|start|end)$').hasMatch(u)) {
    return const ['text-align'];
  }
  if (RegExp(r'^text-(?:ellipsis|clip)$').hasMatch(u)) {
    return const ['text-overflow'];
  }
  if (RegExp(r'^text-(?:wrap|nowrap|balance|pretty)$').hasMatch(u)) {
    return const ['text-wrap'];
  }
  if (u.startsWith('text-')) return const ['color'];
  if (_fontWeightPattern.hasMatch(u)) return const ['font-weight'];
  if (u.startsWith('font-')) return const ['font-family'];
  if (u.startsWith('leading-')) return const ['line-height'];
  if (u.startsWith('tracking-')) return const ['letter-spacing'];
  if (u.startsWith('indent-')) return const ['text-indent'];
  if (u.startsWith('whitespace-')) return const ['white-space'];
  if (u.startsWith('underline-offset-')) return const ['text-underline-offset'];
  if (RegExp(r'^decoration-(?:solid|double|dotted|dashed|wavy)$').hasMatch(u)) {
    return const ['text-decoration-style'];
  }
  if (RegExp(r'^decoration-(?:\d+|auto|from-font)$').hasMatch(u)) {
    return const ['text-decoration-thickness'];
  }
  if (u.startsWith('decoration-')) return const ['text-decoration-color'];
  if (u == 'italic' || u == 'not-italic') return const ['font-style'];
  if (RegExp(r'^(?:uppercase|lowercase|capitalize|normal-case)$').hasMatch(u)) {
    return const ['text-transform'];
  }
  if (RegExp(r'^(?:underline|overline|line-through|no-underline)$')
      .hasMatch(u)) {
    return const ['text-decoration-line'];
  }
  if (RegExp(r'^break-(?:normal|words|all|keep)$').hasMatch(u)) {
    return const ['word-break'];
  }
  if (u == 'antialiased' || u == 'subpixel-antialiased') {
    return const ['font-smoothing'];
  }
  return null;
}

({String? axis, double px})? _gapOf(String utility) {
  final m = RegExp(r'^gap-(?:([xy])-)?(.+)$').firstMatch(utility);
  if (m == null) return null;
  final axis = m[1];
  final value = m[2]!;
  if (value == 'px') return (axis: axis, px: 1);
  if (RegExp(r'^\d+(?:\.\d+)?$').hasMatch(value)) {
    return (axis: axis, px: double.parse(value) * 4);
  }
  final arb = RegExp(r'^\[(\d+(?:\.\d+)?)(px|rem)\]$').firstMatch(value);
  if (arb != null) {
    return (axis: axis, px: double.parse(arb[1]!) * (arb[2] == 'rem' ? 16 : 1));
  }
  return null;
}

Map<String, double> _lineHeightOf(List<String> text) {
  final metrics = <String, List<String>>{'': []};
  for (final cls in text) {
    final parsed = splitVariants(cls);
    final at = _breakpointOf(parsed.variants);
    if (at == null) continue;
    final u = parsed.utility;
    if (_fontSizePattern.hasMatch(u) ||
        _arbitraryFontSizePattern.hasMatch(u) ||
        u.startsWith('leading-')) {
      (metrics[at] ??= []).add(u);
    }
  }
  var size = 16.0;
  var sizeLeading = 1.5;
  double? leadingPx;
  double? leadingRatio;
  final heights = <String, double>{};
  for (final at in _breakpoints) {
    final utilities = metrics[at];
    if (utilities == null) continue;
    for (final u in utilities) {
      if (_fontSizePattern.hasMatch(u)) {
        final named = webFontSizes[u.substring('text-'.length)]!;
        size = double.parse(named.size.replaceFirst('rem', '')) * 16;
        sizeLeading = double.parse(named.lineHeight);
        continue;
      }
      final arb = RegExp(r'^text-\[(\d+(?:\.\d+)?)(px|rem|em)\]$')
          .firstMatch(u);
      if (arb != null) {
        size = double.parse(arb[1]!) * (arb[2] == 'px' ? 1 : 16);
        continue;
      }
      final value = u.substring('leading-'.length);
      final namedRatio = _leadingRatios[value];
      final bracketRatio = RegExp(r'^\[(\d+(?:\.\d+)?)\]$')
          .firstMatch(value)?[1];
      if (namedRatio != null || bracketRatio != null) {
        leadingPx = null;
        leadingRatio = namedRatio ?? double.parse(bracketRatio!);
      } else if (RegExp(r'^\d+(?:\.\d+)?$').hasMatch(value)) {
        leadingRatio = null;
        leadingPx = double.parse(value) * 4;
      } else {
        final pxMatch = RegExp(r'^\[(\d+(?:\.\d+)?)px\]$').firstMatch(value);
        if (pxMatch != null) {
          leadingRatio = null;
          leadingPx = double.parse(pxMatch[1]!);
        }
      }
    }
    heights[at] = leadingPx ?? (size * (leadingRatio ?? sizeLeading));
  }
  return heights;
}

String _withState(String className, Map<String, String?> data) {
  if (!className.contains('data-[')) return className;
  final out = <String>[];
  for (final cls in className.split(RegExp(r'\s+'))) {
    if (cls.isEmpty) continue;
    final rule = stateRule(cls);
    if (rule == null) {
      out.add(cls);
      continue;
    }
    final matches = rule.attributes.every((req) {
      if (req.value == null)
        return data.containsKey(req.name) && data[req.name] != null;
      return data[req.name] == req.value;
    });
    if (matches) out.add(rule.cls);
  }
  return out.join(' ');
}

/// Splits a device class string into view, text, grid, descendant, and line-height data.
NativeClassSplit splitForNative(
  String className, {
  String inheritedText = '',
  Map<String, String?> data = const {},
}) {
  final resolved = _withState(className, data);
  final view = <String>[];
  final own = <String>[];
  final ownKeys = <String>{};
  String? display;
  var outOfFlow = false;
  String? verticalAlign;
  int? lines;
  final flexAt = <List<String>>[];
  var direction = false;
  final descendants = <String, List<String>>{};
  final columns = <String, Object>{};
  final rows = <String, Object>{};
  final columnGap = <String, double>{};
  final rowGap = <String, double>{};
  final alignItems = <String, String>{};
  final span = <String, Object>{};
  var sizedWidth = false;
  var sizedHeight = false;

  List<String> propKeys(List<String> variants, List<String> props) =>
      props.map((p) => [...variants, p].join(':')).toList();

  for (final cls in resolved.split(RegExp(r'\s+'))) {
    if (cls.isEmpty) continue;
    final desc = descendantRule(cls);
    if (desc != null) {
      (descendants[desc.tag] ??= []).add(desc.cls);
      continue;
    }
    final parsed = splitVariants(cls);
    final variants = parsed.variants;
    final u = parsed.utility;
    if (u == 'align-middle') {
      if (variants.isEmpty) verticalAlign = 'middle';
      continue;
    }
    if (RegExp(r'^(?:w|size)-').hasMatch(u)) sizedWidth = true;
    if (RegExp(r'^(?:h|size)-').hasMatch(u)) sizedHeight = true;

    final at = _breakpointOf(variants);
    if (at != null) {
      final cols = RegExp(r'^grid-cols-(?:(\d+)|(none)|\[(.+)\])$')
          .firstMatch(u);
      if (cols != null) {
        columns[at] = cols[1] != null
            ? int.parse(cols[1]!)
            : cols[2] != null
            ? 1
            : (cols[3] ?? '').replaceAll('_', ' ');
        continue;
      }
      final gRows = RegExp(r'^grid-rows-(?:(\d+)|(none)|\[(.+)\])$')
          .firstMatch(u);
      if (gRows != null) {
        rows[at] = gRows[1] != null
            ? int.parse(gRows[1]!)
            : gRows[2] != null
            ? 0
            : (gRows[3] ?? '').replaceAll('_', ' ');
        continue;
      }
      final sp = RegExp(r'^col-span-(\d+|full)$').firstMatch(u);
      if (sp != null) {
        span[at] = sp[1] == 'full' ? 'full' : int.parse(sp[1]!);
        continue;
      }
      final gap = _gapOf(u);
      if (gap != null) {
        if (gap.axis != 'y') columnGap[at] = gap.px;
        if (gap.axis != 'x') rowGap[at] = gap.px;
      }
      final items = _itemsPattern.firstMatch(u)?[1];
      if (items != null) alignItems[at] = items;
    }

    if (variants.isEmpty &&
        (u == 'truncate' || RegExp(r'^line-clamp-\d+$').hasMatch(u))) {
      lines = u == 'truncate'
          ? 1
          : int.parse(u.substring('line-clamp-'.length));
      continue;
    }
    if (variants.isEmpty && u == 'line-clamp-none') {
      lines = null;
      continue;
    }

    final props = _textProperties(u);
    if (props != null) {
      own.add(cls);
      ownKeys.addAll(propKeys(variants, props));
      continue;
    }

    if (variants.isEmpty && _displayMap.containsKey(u))
      display = _displayMap[u];
    if (variants.isEmpty && _positionPattern.hasMatch(u)) {
      outOfFlow = u == 'absolute' || u == 'fixed';
    }
    if (u == 'flex' || u == 'inline-flex') flexAt.add(variants);
    if (_directionPattern.hasMatch(u)) direction = true;
    if (_flowOnly.containsKey(u)) {
      final mapped = _flowOnly[u];
      if (mapped != null)
        view.add(joinClass(variants, mapped, parsed.important));
    } else {
      view.add(cls);
    }
  }

  final inherited = <String>[];
  for (final cls in inheritedText.split(RegExp(r'\s+'))) {
    if (cls.isEmpty) continue;
    final parsed = splitVariants(cls);
    final props = _textProperties(parsed.utility) ?? const <String>[];
    final overridden = propKeys(
      parsed.variants,
      props,
    ).map(ownKeys.contains).toList();
    if (overridden.every((v) => v)) continue;
    if (!overridden.any((v) => v)) {
      inherited.add(cls);
      continue;
    }
    final fontSizeSet = ownKeys.contains(
      [...parsed.variants, 'font-size'].join(':'),
    );
    final leading = _fontSizePattern.hasMatch(parsed.utility) && fontSizeSet
        ? lineHeightClass(parsed.utility.substring('text-'.length))
        : null;
    inherited.add(
      leading != null
          ? joinClass(parsed.variants, leading, parsed.important)
          : cls,
    );
  }

  if (!direction) {
    for (final variants in flexAt) {
      view.add([...variants, 'flex-row'].join(':'));
    }
  }
  if (outOfFlow) {
    display = display == null ? 'block' : (_blockified[display] ?? display);
  }

  final text = [...inherited, ...own];
  int? weight;
  for (final cls in text) {
    final parsed = splitVariants(cls);
    if (parsed.variants.isEmpty &&
        _fontWeightPattern.hasMatch(parsed.utility)) {
      final name = parsed.utility.substring('font-'.length);
      weight =
          _weights[name] ?? int.tryParse(name.substring(1, name.length - 1));
    }
  }

  return NativeClassSplit(
    view: view.join(' '),
    text: text.join(' '),
    display: display,
    lines: lines,
    weight: weight,
    lineHeight: _lineHeightOf(text),
    verticalAlign: verticalAlign,
    descendants: {
      for (final entry in descendants.entries) entry.key: entry.value.join(' '),
    },
    grid: display == 'grid' || display == 'inline-grid'
        ? NativeGridClasses(
            columns: columns,
            rows: rows,
            columnGap: columnGap,
            rowGap: rowGap,
            alignItems: alignItems,
          )
        : null,
    span: span,
    sizedWidth: sizedWidth,
    sizedHeight: sizedHeight,
  );
}
