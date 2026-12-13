import 'dart:convert';

import 'package:flutter/widgets.dart';

import 'showcase_specs.dart';

typedef ShowcaseProps = Map<String, Object?>;

class ComponentShowcase {
  const ComponentShowcase({
    required this.name,
    required this.propMatrix,
    this.defaultProps = const {},
    this.children,
    this.frameworks = const [],
  }) : assert(children == null || children == false || children is String);
  factory ComponentShowcase.fromJson(ShowcaseProps data) => ComponentShowcase(
    name: data['name'] as String,
    propMatrix: Map.unmodifiable(
      (data['propMatrix'] as Map).map(
        (key, value) =>
            MapEntry(key as String, List<Object?>.unmodifiable(value as List)),
      ),
    ),
    defaultProps: Map.unmodifiable(
      (data['defaultProps'] as Map?)?.cast<String, Object?>() ?? const {},
    ),
    children: data['children'],
    frameworks: List<String>.unmodifiable(
      data['frameworks'] as List? ?? const [],
    ),
  );
  final String name;
  final Map<String, List<Object?>> propMatrix;
  final ShowcaseProps defaultProps;
  final Object? children;
  final List<String> frameworks;
  bool supports(String framework) =>
      frameworks.isEmpty || frameworks.contains(framework);
  Iterable<ShowcaseProps> get variants =>
      generateCombinations(propMatrix)
          .map((props) => {...defaultProps, ...props});
}

final showcaseComponents = List<ComponentShowcase>.unmodifiable(
  (jsonDecode(showcaseSpecs) as List).map(
    (data) => ComponentShowcase.fromJson(data as ShowcaseProps),
  ),
);

List<ShowcaseProps> generateCombinations(Map<String, List<Object?>> matrix) {
  var result = <ShowcaseProps>[{}];
  for (final entry in matrix.entries) {
    result = [
      for (final props in result)
        for (final value in entry.value) {...props, entry.key: value},
    ];
  }
  return result;
}

/// Render one catalog section at a time for deterministic visual checks.
class ShowcaseSection extends StatelessWidget {
  const ShowcaseSection(this.spec, {required this.builder, super.key});
  final ComponentShowcase spec;
  final Widget Function(BuildContext, ShowcaseProps, Object? children) builder;
  @override
  Widget build(BuildContext context) => Wrap(
    children: [
      for (final (index, props) in spec.variants.indexed)
        Semantics(
          container: true,
          label: '${spec.name} ${index + 1}',
          child: builder(context, props, spec.children),
        ),
    ],
  );
}
